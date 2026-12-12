import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  abandonBrokerStartup,
  beginBrokerStartup,
  clearBrokerSession as clearBrokerSessionRow,
  getBrokerSession,
  publishBrokerSession
} from "./state.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";

export const BROKER_STARTUP_LEASE_MS = 30_000;
export const BROKER_HEARTBEAT_MS = 5_000;
export const BROKER_IDLE_TIMEOUT_MS = 180_000;

export function createBrokerSessionDir(prefix = "cxc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000, expectedEpoch = null) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ready = await new Promise((resolve) => {
      const socket = connectToEndpoint(endpoint);
      socket.setEncoding("utf8");
      let buffer = "";
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(value);
      };
      socket.on("connect", () => {
        socket.write(`${JSON.stringify({ id: 1, method: "initialize", params: {} })}\n`);
      });
      socket.on("data", (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline === -1) return;
        try {
          const message = JSON.parse(buffer.slice(0, newline));
          const epoch = message.result?.brokerEpoch;
          finish(message.id === 1 && !message.error && typeof epoch === "string" && (!expectedEpoch || epoch === expectedEpoch));
        } catch {
          finish(false);
        }
      });
      socket.on("error", () => finish(false));
      socket.on("close", () => finish(false));
    });
    if (ready) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

export async function sendBrokerShutdown(endpoint, brokerEpoch) {
  return new Promise((resolve, reject) => {
    const socket = connectToEndpoint(endpoint);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      callback(value);
    };
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: { brokerEpoch } })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      let response;
      try {
        response = JSON.parse(buffer.slice(0, newline));
      } catch (error) {
        finish(reject, error);
        return;
      }
      if (response.error) {
        finish(reject, new Error(response.error.message ?? "Broker rejected shutdown."));
      } else if (response.result?.brokerEpoch !== brokerEpoch) {
        finish(reject, new Error("Broker shutdown response epoch does not match."));
      } else {
        finish(resolve, true);
      }
    });
    socket.on("error", (error) => finish(reject, error));
    socket.on("close", () => {
      if (!settled) finish(resolve, false);
    });
  });
}

export function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, epoch, ownerId, generation, idleTimeoutMs, leaseMs, env = process.env }) {
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [
    scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile, "--log-file", logFile,
    "--epoch", epoch, "--owner-id", ownerId, "--generation", String(generation),
    "--lease-ms", String(leaseMs), "--idle-timeout-ms", String(idleTimeoutMs)
  ], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", logFd, logFd]
  });
  child.unref();
  fs.closeSync(logFd);
  return child;
}

export function loadBrokerSession(cwd) {
  const session = getBrokerSession(cwd);
  return session?.state === "running" ? session : null;
}

export async function ensureBrokerSession(cwd, options = {}) {
  const ownerId = crypto.randomUUID();
  const leaseMs = options.leaseMs ?? BROKER_STARTUP_LEASE_MS;
  const claim = beginBrokerStartup(cwd, { ownerId, leaseMs });

  if (!claim.claimed) {
    const deadline = Date.now() + (options.timeoutMs ?? 2500);
    while (Date.now() < deadline) {
      const current = getBrokerSession(cwd);
      if (current?.state === "running" && current.endpoint &&
          await waitForBrokerEndpoint(current.endpoint, 150, current.epoch)) {
        return current;
      }
      if (!current || current.epoch !== claim.epoch || current.state === "failed" || current.leaseUntil <= Date.now()) {
        return ensureBrokerSession(cwd, options);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  const sessionDir = createBrokerSessionDir();
  const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
  const endpoint = endpointFactory(sessionDir, options.platform);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const scriptPath = options.scriptPath ?? fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));
  const idleTimeoutMs = options.idleTimeoutMs ?? Number(options.env?.CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS ?? BROKER_IDLE_TIMEOUT_MS);
  const child = spawnBrokerProcess({
    scriptPath, cwd, endpoint, pidFile, logFile, epoch: claim.epoch, ownerId, generation: claim.generation,
    idleTimeoutMs, leaseMs, env: options.env ?? process.env
  });

  const ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? 2000, claim.epoch);
  if (!ready) {
    abandonBrokerStartup(cwd, { ownerId, epoch: claim.epoch, generation: claim.generation });
    return null;
  }

  const candidate = {
    endpoint,
    pidFile,
    logFile,
    sessionDir,
    pid: child.pid ?? null,
    epoch: claim.epoch,
    generation: claim.generation,
    ownerId
  };
  const published = publishBrokerSession(cwd, {
    ownerId,
    epoch: claim.epoch,
    generation: claim.generation,
    session: candidate,
    leaseMs
  });
  if (!published.published) {
    await sendBrokerShutdown(endpoint, claim.epoch).catch(() => {});
    return null;
  }
  return published.session;
}

export function clearBrokerSession(cwd, session) {
  if (!session?.ownerId || !session?.epoch || !Number.isSafeInteger(session?.generation)) return false;
  return clearBrokerSessionRow(cwd, {
    ownerId: session.ownerId,
    epoch: session.epoch,
    generation: session.generation
  });
}

export function clearBrokerSessionFiles(session) {
  const target = session?.endpoint ? parseBrokerEndpoint(session.endpoint) : null;
  if (target?.kind === "unix" && fs.existsSync(target.path)) {
    try { fs.unlinkSync(target.path); } catch {}
  }
  for (const file of [session?.pidFile, session?.logFile]) {
    if (file && fs.existsSync(file)) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
  const sessionDir = session?.sessionDir ?? null;
  if (sessionDir && fs.existsSync(sessionDir)) {
    try { fs.rmdirSync(sessionDir); } catch {}
  }
}

export function teardownBrokerSession({ endpoint = null, pidFile = null, logFile = null, sessionDir = null }) {
  clearBrokerSessionFiles({ endpoint, pidFile, logFile, sessionDir });
}
