/**
 * @typedef {Error & { data?: unknown, rpcCode?: number, requestNotSent?: boolean }} ProtocolError
 * @typedef {import("./app-server-protocol").AppServerMethod} AppServerMethod
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").AppServerNotificationHandler} AppServerNotificationHandler
 * @typedef {import("./app-server-protocol").ClientInfo} ClientInfo
 * @typedef {import("./app-server-protocol").CodexAppServerClientOptions} CodexAppServerClientOptions
 * @typedef {import("./app-server-protocol").InitializeCapabilities} InitializeCapabilities
 */
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { performance } from "node:perf_hooks";
import { spawn } from "node:child_process";
import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { ensureBrokerSession, loadBrokerSession } from "./broker-lifecycle.mjs";
import { terminateProcessTree } from "./process.mjs";

const PLUGIN_MANIFEST_URL = new URL("../../.claude-plugin/plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

export const BROKER_ENDPOINT_ENV = "CODEX_COMPANION_APP_SERVER_ENDPOINT";
export const BROKER_BUSY_RPC_CODE = -32001;

/** @type {ClientInfo} */
const DEFAULT_CLIENT_INFO = {
  title: "Codex Plugin",
  name: "Claude Code",
  version: PLUGIN_MANIFEST.version ?? "0.0.0"
};

/** @type {InitializeCapabilities} */
const DEFAULT_CAPABILITIES = {
  experimentalApi: false,
  requestAttestation: false,
  optOutNotificationMethods: [
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta"
  ]
};

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function createProtocolError(message, data) {
  const error = /** @type {ProtocolError} */ (new Error(message));
  error.data = data;
  if (data?.code !== undefined) {
    error.rpcCode = data.code;
  }
  return error;
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}

class AppServerClientBase {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.closed = false;
    this.exitError = null;
    /** @type {AppServerNotificationHandler | null} */
    this.notificationHandler = null;
    this.lineBuffer = "";
    this.lineBufferBytes = 0;
    this.maxLineBytes = Number.isSafeInteger(options.maxLineBytes) && options.maxLineBytes > 0
      ? options.maxLineBytes : Number.MAX_SAFE_INTEGER;
    this.transport = "unknown";
    /** @type {string | null} */
    this.brokerEpoch = null;

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * @template {AppServerMethod} M
   * @param {M} method
   * @param {import("./app-server-protocol").AppServerRequestParams<M>} params
   * @returns {Promise<import("./app-server-protocol").AppServerResponse<M>>}
   */
  request(method, params) {
    if (this.closed) {
      const error = /** @type {ProtocolError} */ (new Error("codex app-server client is closed."));
      error.requestNotSent = true;
      throw error;
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this.sendMessage({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params = {}) {
    if (this.closed) {
      return;
    }
    this.sendMessage({ method, params });
  }

  handleChunk(chunk) {
    let remaining = chunk;
    while (remaining.length > 0) {
      const newlineIndex = remaining.indexOf("\n");
      const fragment = newlineIndex === -1 ? remaining : remaining.slice(0, newlineIndex);
      const fragmentBytes = Buffer.byteLength(fragment, "utf8");
      if (this.lineBufferBytes + fragmentBytes > this.maxLineBytes) {
        this.handleExit(createProtocolError("Codex app-server JSONL line exceeded the configured byte limit."));
        this.lineBuffer = "";
        this.lineBufferBytes = 0;
        return;
      }
      this.lineBuffer += fragment;
      this.lineBufferBytes += fragmentBytes;
      if (newlineIndex === -1) return;
      const line = this.lineBuffer;
      this.lineBuffer = "";
      this.lineBufferBytes = 0;
      this.handleLine(line);
      remaining = remaining.slice(newlineIndex + 1);
    }
  }

  handleLine(line) {
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(createProtocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(createProtocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method && this.notificationHandler) {
      this.notificationHandler(/** @type {AppServerNotification} */ (message));
    }
  }

  handleServerRequest(message) {
    this.sendMessage({
      id: message.id,
      error: buildJsonRpcError(-32601, `Unsupported server request: ${message.method}`)
    });
  }

  handleExit(error) {
    if (this.exitResolved) {
      return;
    }

    this.exitResolved = true;
    this.exitError = error ?? null;

    for (const pending of this.pending.values()) {
      pending.reject(this.exitError ?? new Error("codex app-server connection closed."));
    }
    this.pending.clear();
    this.resolveExit(undefined);
  }

  sendMessage(_message) {
    throw new Error("sendMessage must be implemented by subclasses.");
  }
}

class SpawnedCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "direct";
  }

  async initialize() {
    this.proc = spawn("codex", ["app-server"], {
      cwd: this.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32" ? (process.env.SHELL || true) : false,
      detached: this.options.boundedOwnedProcess === true && process.platform !== "win32",
      windowsHide: true
    });
    this.processClosed = false;
    this.processClosePromise = new Promise((resolve) => {
      this.proc.once("close", () => {
        this.processClosed = true;
        resolve();
      });
    });
    /** @type {Promise<void> | null} */
    this.closePromise = null;

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.proc.on("error", (error) => {
      this.handleExit(error);
    });

    this.proc.on("exit", (code, signal) => {
      const stderr = this.stderr.trim();
      const detail =
        code === 0
          ? null
          : createProtocolError(
              `codex app-server exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).${stderr ? `\n${stderr}` : ""}`
            );
      this.handleExit(detail);
    });

    this.proc.stdout.on("data", (chunk) => this.handleChunk(chunk));

    try {
      await withTimeout(this.request("initialize", {
        clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
        capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
      }), this.options.initializeTimeoutMs ?? 10_000, "Timed out waiting for Codex app-server initialization.");
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
    this.notify("initialized", {});
  }

  async close() {
    if (this.options.boundedOwnedProcess === true) {
      this.closePromise ??= this.closeOwnedProcess();
      await this.closePromise;
      return;
    }

    if (this.closed) {
      await this.exitPromise;
      return;
    }

    this.closed = true;

    if (this.proc && !this.proc.killed) {
      this.proc.stdin.end();
      setTimeout(() => {
        if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
          // On Windows with shell: true, the direct child is cmd.exe.
          // Use terminateProcessTree to kill the entire tree including
          // the grandchild node process.
          if (process.platform === "win32") {
            try {
              terminateProcessTree(this.proc.pid);
            } catch {
              // Best-effort cleanup inside an unref'd timer — swallow errors
              // to avoid crashing the host process during shutdown.
            }
          } else {
            this.proc.kill("SIGTERM");
          }
        }
      }, 50).unref?.();
    }

    await this.exitPromise;
  }

  async closeOwnedProcess() {
    this.closed = true;
    const proc = this.proc;
    if (!proc) return;

    try { proc.stdin.end(); } catch {}
    if (await this.waitForOwnedProcessGone(150)) return;

    this.signalOwnedProcess("SIGTERM");
    if (await this.waitForOwnedProcessGone(250)) return;

    this.signalOwnedProcess("SIGKILL");
    if (!await this.waitForOwnedProcessGone(1000)) {
      throw new Error("Timed out disposing the exact native Codex app-server process tree.");
    }
  }

  async waitForOwnedProcessGone(timeoutMs) {
    const pid = this.proc?.pid;
    if (!Number.isInteger(pid)) return true;
    if (process.platform === "win32") return this.waitForProcessClose(timeoutMs);

    const deadline = performance.now() + timeoutMs;
    while (this.ownedProcessGroupExists(pid)) {
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.min(25, remainingMs)));
    }
    return true;
  }

  ownedProcessGroupExists(pid) {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      if (error?.code === "ESRCH") return false;
      return true;
    }
  }

  async waitForProcessClose(timeoutMs) {
    if (this.processClosed) return true;
    let timer;
    return Promise.race([
      this.processClosePromise.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })
    ]).finally(() => clearTimeout(timer));
  }

  signalOwnedProcess(signal) {
    const pid = this.proc?.pid;
    if (!Number.isInteger(pid)) return;
    if (process.platform === "win32") {
      if (this.processClosed) return;
      try { terminateProcessTree(pid, { timeoutMs: 750 }); } catch {}
      if (this.proc.exitCode === null && this.proc.signalCode === null) {
        try { this.proc.kill(signal); } catch {}
      }
      return;
    }
    try {
      if (this.options.boundedOwnedProcess === true) {
        process.kill(-pid, signal);
      } else if (!this.processClosed) {
        this.proc.kill(signal);
      }
    } catch (error) {
      if (error?.code === "ESRCH") return;
      try { this.proc.kill(signal); } catch {}
    }
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const stdin = this.proc?.stdin;
    if (!stdin) {
      const error = /** @type {ProtocolError} */ (new Error("codex app-server stdin is not available."));
      error.requestNotSent = true;
      throw error;
    }
    if (stdin.destroyed || stdin.writableEnded) {
      const error = /** @type {ProtocolError} */ (new Error("codex app-server stdin is closed."));
      error.requestNotSent = true;
      throw error;
    }
    stdin.write(line);
  }
}

class BrokerCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "broker";
    this.endpoint = options.brokerEndpoint;
  }

  async initialize() {
    let handshakeTimer;
    const handshake = (async () => {
      await new Promise((resolve, reject) => {
        const target = parseBrokerEndpoint(this.endpoint);
        this.socket = net.createConnection({ path: target.path });
        this.socket.setEncoding("utf8");
        this.socket.on("connect", resolve);
        this.socket.on("data", (chunk) => {
          this.handleChunk(chunk);
        });
        this.socket.on("error", (error) => {
          if (!this.exitResolved) {
            reject(error);
          }
          this.handleExit(error);
        });
        this.socket.on("close", () => {
          this.handleExit(this.exitError);
        });
      });

      const initialized = await this.request("initialize", {
        clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
        capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
      });
      const brokerEpoch = /** @type {{ brokerEpoch?: string }} */ (initialized).brokerEpoch;
      if (this.options.expectedBrokerEpoch && brokerEpoch !== this.options.expectedBrokerEpoch) {
        throw new Error("Codex app-server broker epoch changed during connection.");
      }
      this.brokerEpoch = brokerEpoch ?? null;
      this.notify("initialized", {});
    })();
    const timeout = new Promise((_, reject) => {
      handshakeTimer = setTimeout(() => reject(new Error("Timed out waiting for Codex broker initialization.")), this.options.initializeTimeoutMs ?? 2500);
    });

    try {
      await Promise.race([handshake, timeout]);
    } catch (error) {
      this.closed = true;
      this.handleExit(error);
      this.socket?.destroy();
      throw error;
    } finally {
      clearTimeout(handshakeTimer);
    }
  }

  async close() {
    if (this.closed) {
      await this.exitPromise;
      return;
    }

    this.closed = true;
    if (this.socket) {
      this.socket.end();
    }
    await this.exitPromise;
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const socket = this.socket;
    if (!socket) {
      const error = /** @type {ProtocolError} */ (new Error("codex app-server broker connection is not connected."));
      error.requestNotSent = true;
      throw error;
    }
    if (socket.destroyed || socket.writableEnded) {
      const error = /** @type {ProtocolError} */ (new Error("codex app-server broker connection is closed."));
      error.requestNotSent = true;
      throw error;
    }
    socket.write(line);
  }
}

export class CodexAppServerClient {
  static async connect(cwd, options = {}) {
    let brokerEndpoint = null;
    let brokerSession = null;
    if (!options.disableBroker) {
      if (options.workspaceBoundBroker) {
        brokerSession = loadBrokerSession(cwd);
        brokerEndpoint = brokerSession?.endpoint ?? null;
        if (!brokerSession && options.requireExistingBroker) {
          throw new Error("The exact worktree Codex broker is unavailable.");
        }
      } else {
        brokerEndpoint = options.brokerEndpoint ?? options.env?.[BROKER_ENDPOINT_ENV] ?? process.env[BROKER_ENDPOINT_ENV] ?? null;
      }
      if (!brokerEndpoint && options.reuseExistingBroker && !options.workspaceBoundBroker) {
        brokerSession = loadBrokerSession(cwd);
        brokerEndpoint = brokerSession?.endpoint ?? null;
      }
      if (!brokerEndpoint && !options.reuseExistingBroker) {
        brokerSession = await ensureBrokerSession(cwd, { env: options.env });
        brokerEndpoint = brokerSession?.endpoint ?? null;
        if (!brokerSession) {
          throw new Error("Could not establish the worktree's shared Codex broker; refusing an uncoordinated app-server connection.");
        }
      }
      if (!brokerEndpoint && options.workspaceBoundBroker && options.requireExistingBroker) {
        throw new Error("The exact worktree Codex broker is unavailable.");
      }
      if (brokerEndpoint && !brokerSession) {
        const candidate = loadBrokerSession(cwd);
        if (candidate?.endpoint === brokerEndpoint) {
          brokerSession = candidate;
        }
      }
    }
    const client = brokerEndpoint
      ? new BrokerCodexAppServerClient(cwd, {
          ...options,
          brokerEndpoint,
          expectedBrokerEpoch: options.expectedBrokerEpoch ?? brokerSession?.epoch
        })
      : new SpawnedCodexAppServerClient(cwd, options);
    await client.initialize();
    return client;
  }
}
