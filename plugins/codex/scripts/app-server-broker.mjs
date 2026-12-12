#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import {
  BROKER_HEARTBEAT_MS,
  clearBrokerSession,
  clearBrokerSessionFiles
} from "./lib/broker-lifecycle.mjs";
import { heartbeatBrokerSession } from "./lib/state.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);

function buildStreamTurnIds(params, result) {
  const turnIds = new Map();
  const threadId = params?.threadId ?? result?.threadId ?? null;
  const turnId = result?.turn?.id ?? null;
  if (threadId && turnId) {
    turnIds.set(threadId, turnId);
  }
  if (result?.reviewThreadId && turnId) {
    turnIds.set(result.reviewThreadId, turnId);
  }
  return turnIds;
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

function isStreamControlRequest(message, turnIds, workspaces) {
  const workspace = workspaces.get(message?.params?.threadId) ?? null;
  if (message?.params?.expectedWorkspace && workspace) {
    let expected;
    try {
      expected = fs.realpathSync(message.params.expectedWorkspace);
    } catch {
      return false;
    }
    if (expected !== workspace) {
      return false;
    }
  }
  if (message?.method === "turn/interrupt") {
    return turnIds.get(message.params?.threadId) === message.params?.turnId;
  }
  if (message?.method === "turn/steer") {
    return Boolean(message.params?.expectedWorkspace) &&
      Boolean(workspace) &&
      turnIds.get(message.params?.threadId) === message.params?.expectedTurnId;
  }
  return false;
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error("Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>]");
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "log-file", "endpoint", "epoch", "owner-id", "generation", "lease-ms", "idle-timeout-ms"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }
  if (!options.epoch) {
    throw new Error("Missing required --epoch.");
  }
  if (!options["owner-id"] || !Number.isSafeInteger(Number(options.generation))) {
    throw new Error("Missing required broker owner generation.");
  }
  const brokerEpoch = String(options.epoch);
  const ownerId = String(options["owner-id"]);
  const generation = Number(options.generation);
  const leaseMs = Math.max(5000, Number(options["lease-ms"]) || 30000);
  const idleTimeoutMs = Math.max(0, Number(options["idle-timeout-ms"] ?? 180000) || 0);

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  const logFile = options["log-file"] ? path.resolve(options["log-file"]) : null;
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let activeRequestSocket = null;
  let activeStreamSocket = null;
  let activeStreamTurnIds = null;
  let activeStreamWorkspaces = null;
  const threadWorkspaces = new Map();
  const completedBeforeResponse = new Set();
  const sockets = new Set();
  let heartbeatTimer = null;
  let idleTimer = null;
  let pendingNativeRequests = 0;
  let shuttingDown = false;

  function canShutdownWhenIdle() {
    return !shuttingDown && sockets.size === 0 && !activeRequestSocket && !activeStreamSocket && pendingNativeRequests === 0;
  }

  function scheduleIdleShutdown() {
    if (!idleTimeoutMs || !canShutdownWhenIdle()) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (canShutdownWhenIdle()) {
        void shutdown(server).finally(() => process.exit(0));
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }
  function clearSocketOwnership(socket) {
    if (activeRequestSocket === socket) {
      activeRequestSocket = null;
    }
    // Keep a disconnected stream owner fenced until its exact terminal event arrives.
  }

  function routeNotification(message) {
    const target = activeRequestSocket ?? activeStreamSocket;
    if (!target) {
      return;
    }
    send(target, message);
    if (message.method === "turn/completed" && activeStreamSocket !== target && activeRequestSocket === target) {
      const threadId = message.params?.threadId ?? "";
      const turnId = message.params?.turn?.id ?? "";
      completedBeforeResponse.add(`${threadId}\n${turnId}`);
    }
    if (message.method === "turn/completed" && activeStreamSocket === target) {
      const threadId = message.params?.threadId ?? null;
      const turnId = message.params?.turn?.id ?? null;
      const expectedTurnId = activeStreamTurnIds?.get(threadId) ?? null;
      if (threadId && expectedTurnId && turnId === expectedTurnId) {
        activeStreamSocket = null;
        activeStreamTurnIds = null;
        activeStreamWorkspaces = null;
        if (activeRequestSocket === target) {
          activeRequestSocket = null;
        }
      }
    }
  }

  async function shutdown(server, { preserveLog = false } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(idleTimer);
    clearInterval(heartbeatTimer);
    for (const socket of sockets) {
      socket.end();
    }
    await appClient.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    clearBrokerSession(cwd, { ownerId, epoch: brokerEpoch, generation });
    clearBrokerSessionFiles({ endpoint, pidFile, logFile: preserveLog ? null : logFile, sessionDir: pidFile ? path.dirname(pidFile) : null });
    if (listenTarget.kind === "unix" && fs.existsSync(listenTarget.path)) {
      fs.unlinkSync(listenTarget.path);
    }
    if (pidFile && fs.existsSync(pidFile)) {
      fs.unlinkSync(pidFile);
    }
  }

  appClient.setNotificationHandler(routeNotification);

  const server = net.createServer((socket) => {
    clearTimeout(idleTimer);
    idleTimer = null;
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", async (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");

        if (!line.trim()) {
          continue;
        }

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          send(socket, {
            id: null,
            error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
          });
          continue;
        }

        if (message.id !== undefined && message.method === "initialize") {
          send(socket, {
            id: message.id,
            result: {
              userAgent: "codex-companion-broker",
              brokerEpoch
            }
          });
          continue;
        }

        if (message.method === "initialized" && message.id === undefined) {
          continue;
        }

        if (message.id !== undefined && message.method === "broker/shutdown") {
          if (message.params?.brokerEpoch !== brokerEpoch) {
            send(socket, {
              id: message.id,
              error: buildJsonRpcError(-32002, "Broker epoch does not match.")
            });
            continue;
          }
          if (activeStreamSocket || activeRequestSocket) {
            send(socket, {
              id: message.id,
              error: buildJsonRpcError(-32004, "Broker is active and cannot be shut down yet.")
            });
            continue;
          }
          send(socket, { id: message.id, result: { brokerEpoch } });
          await shutdown(server);
          process.exit(0);
        }

        if (message.id === undefined) {
          continue;
        }

        const allowControlDuringActiveStream =
          isStreamControlRequest(message, activeStreamTurnIds ?? new Map(), activeStreamWorkspaces ?? new Map()) &&
          activeStreamSocket &&
          activeStreamSocket !== socket &&
          !activeRequestSocket &&
          pendingNativeRequests === 0;

        if (
          (pendingNativeRequests > 0 ||
            (activeRequestSocket && activeRequestSocket !== socket) ||
            (activeStreamSocket && activeStreamSocket !== socket)) &&
          !allowControlDuringActiveStream
        ) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
          });
          continue;
        }

        if (allowControlDuringActiveStream) {
          pendingNativeRequests += 1;
          try {
            const params = { ...(message.params ?? {}) };
            delete params.expectedWorkspace;
            const result = await appClient.request(message.method, params);
            send(socket, { id: message.id, result });
          } catch (error) {
            if (Number.isInteger(error?.rpcCode)) {
              send(socket, {
                id: message.id,
                error: buildJsonRpcError(error.rpcCode, error.message)
              });
            } else {
              socket.destroy();
              void shutdown(server, { preserveLog: true }).finally(() => process.exit(1));
            }
          } finally {
            pendingNativeRequests -= 1;
            scheduleIdleShutdown();
          }
          continue;
        }

        const isStreaming = STREAMING_METHODS.has(message.method);
        activeRequestSocket = socket;
        pendingNativeRequests += 1;

        try {
          const result = await appClient.request(message.method, message.params ?? {});
          send(socket, { id: message.id, result });
          if ((message.method === "thread/start" || message.method === "thread/resume") && result?.thread?.id) {
            const workspace = result.cwd ?? result.thread.cwd ?? null;
            if (workspace) {
              try {
                threadWorkspaces.set(result.thread.id, fs.realpathSync(workspace));
              } catch {
                threadWorkspaces.delete(result.thread.id);
              }
            }
          }
          if (isStreaming) {
            const turnIds = buildStreamTurnIds(message.params ?? {}, result);
            const completedEarly = [...turnIds].some(([threadId, turnId]) =>
              completedBeforeResponse.delete(`${threadId}\n${turnId}`)
            );
            activeStreamSocket = completedEarly ? null : socket;
            activeStreamTurnIds = completedEarly ? null : turnIds;
            activeStreamWorkspaces = completedEarly ? null : new Map();
            const threadId = message.params?.threadId ?? result?.threadId ?? null;
            const workspace = message.params?.cwd ?? (threadId ? threadWorkspaces.get(threadId) : null);
            if (!completedEarly && threadId && workspace) {
              try {
                activeStreamWorkspaces.set(threadId, fs.realpathSync(workspace));
              } catch {}
            }
            if (!completedEarly && result?.reviewThreadId && workspace) {
              try {
                activeStreamWorkspaces.set(result.reviewThreadId, fs.realpathSync(workspace));
              } catch {}
            }
          }
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
        } catch (error) {
          if (Number.isInteger(error?.rpcCode)) {
            send(socket, {
              id: message.id,
              error: buildJsonRpcError(error.rpcCode, error.message)
            });
          } else {
            // A transport failure may happen after the native operation dispatched.
            // Dropping the worker connection preserves that uncertainty instead of
            // presenting it as a definite JSON-RPC rejection.
            socket.destroy();
            void shutdown(server, { preserveLog: true }).finally(() => process.exit(1));
          }
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
          if (activeStreamSocket === socket && !isStreaming) {
            activeStreamSocket = null;
          }
        } finally {
          pendingNativeRequests -= 1;
          scheduleIdleShutdown();
        }
      }
    });

    socket.on("close", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
      scheduleIdleShutdown();
    });

    socket.on("error", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
      scheduleIdleShutdown();
    });
  });

  process.on("SIGTERM", async () => {
    await shutdown(server, { preserveLog: Boolean(activeStreamSocket || pendingNativeRequests) });
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await shutdown(server, { preserveLog: Boolean(activeStreamSocket || pendingNativeRequests) });
    process.exit(0);
  });

  appClient.exitPromise.then(() => {
    if (shuttingDown) return;
    const error = appClient.exitError;
    if (error) {
      process.stderr.write(`${error.message ?? String(error)}\n`);
    }
    void shutdown(server, { preserveLog: true }).finally(() => process.exit(error ? 1 : 0));
  });

  server.listen(listenTarget.path);
  server.on("listening", scheduleIdleShutdown);
  heartbeatTimer = setInterval(() => {
    try {
      const current = heartbeatBrokerSession(cwd, { ownerId, epoch: brokerEpoch, generation, leaseMs });
      if (!current) {
        void shutdown(server, { preserveLog: true }).finally(() => process.exit(1));
      }
    } catch (error) {
      process.stderr.write(`Broker heartbeat failed: ${error.message}\n`);
      void shutdown(server, { preserveLog: true }).finally(() => process.exit(1));
    }
  }, BROKER_HEARTBEAT_MS);
  heartbeatTimer.unref?.();
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
