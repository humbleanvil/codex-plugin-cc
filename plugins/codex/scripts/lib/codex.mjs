/**
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").ReviewTarget} ReviewTarget
 * @typedef {import("./app-server-protocol").ThreadItem} ThreadItem
 * @typedef {import("./app-server-protocol").ThreadResumeParams} ThreadResumeParams
 * @typedef {import("./app-server-protocol").ThreadStartParams} ThreadStartParams
 * @typedef {import("./app-server-protocol").Turn} Turn
 * @typedef {import("./app-server-protocol").UserInput} UserInput
 * @typedef {Error & { executionOutcomeUnknown?: boolean }} DurableExecutionError
 * @typedef {((update: string | { message?: string, phase: string | null, threadId?: string | null, turnId?: string | null, durableIdentity?: boolean, nativeTerminalStatus?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 * @typedef {{
 *   threadId: string,
 *   rootThreadId: string,
 *   threadIds: Set<string>,
 *   threadTurnIds: Map<string, string>,
 *   threadLabels: Map<string, string>,
 *   turnId: string | null,
 *   bufferedNotifications: AppServerNotification[],
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   rejectCompletion: (error: unknown) => void,
 *   finalTurn: Turn | null,
 *   completed: boolean,
 *   finalAnswerSeen: boolean,
 *   finalAnswer: string | null,
 *   pendingCollaborations: Set<string>,
 *   activeSubagentTurns: Set<string>,
 *   completionTimer: ReturnType<typeof setTimeout> | null,
 *   lastAgentMessage: string,
 *   reviewText: string,
 *   reasoningSummary: string[],
 *   usage: unknown,
 *   error: unknown,
 *   messages: Array<{ lifecycle: string, phase: string | null, text: string }>,
 *   fileChanges: ThreadItem[],
 *   commandExecutions: ThreadItem[],
 *   onProgress: ProgressReporter | null
 *   durable?: boolean
 * }} TurnCaptureState
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";
import { BROKER_BUSY_RPC_CODE, BROKER_ENDPOINT_ENV, CodexAppServerClient } from "./app-server.mjs";
import { loadBrokerSession } from "./broker-lifecycle.mjs";
import { toolCallOf } from "./job-log-accounting.mjs";
import { binaryAvailable } from "./process.mjs";

const SERVICE_NAME = "claude_code_codex_plugin";
const MANUAL_TASK_THREAD_PREFIX = "Codex Companion Manual Task";
const DELEGATED_TASK_THREAD_PREFIX = "Codex Companion Delegated Task";
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";
const EXTERNAL_AGENT_IMPORT_COMPLETED = "externalAgentConfig/import/completed";
const EXTERNAL_AGENT_IMPORT_TIMEOUT_MS = 2 * 60 * 1000;
const NATIVE_TERMINAL_READ_TIMEOUT_MS = 5_000;
const NATIVE_TERMINAL_RESULT_MAX_BYTES = 64 * 1024;
const NATIVE_TERMINAL_READ_MAX_LINE_BYTES = 8 * 1024 * 1024;

function requestWithTimeout(client, method, params, timeoutMs) {
  let timer;
  return Promise.race([
    client.request(method, params),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out reading native ${method} state.`)), timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}

function cleanCodexStderr(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

/** @returns {ThreadStartParams} */
function buildThreadParams(cwd, options = {}) {
  return {
    cwd,
    model: options.model ?? null,
    ...(typeof options.developerInstructions === "string" ? { developerInstructions: options.developerInstructions } : {}),
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only",
    serviceName: SERVICE_NAME,
    ephemeral: options.ephemeral ?? true,
    ...(options.config ? { config: options.config } : {})
  };
}

/** @returns {ThreadResumeParams} */
function buildResumeParams(threadId, cwd, options = {}) {
  return {
    threadId,
    cwd,
    model: options.model ?? null,
    ...(typeof options.developerInstructions === "string" ? { developerInstructions: options.developerInstructions } : {}),
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only"
  };
}

/** @returns {UserInput[]} */
function buildTurnInput(prompt) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

function shorten(text, limit = 72) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

function buildTaskThreadName(prompt, prefix) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${prefix}: ${excerpt}` : prefix;
}

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
}

function extractTurnId(message) {
  if (message?.params?.turnId) {
    return message.params.turnId;
  }
  if (message?.params?.turn?.id) {
    return message.params.turn.id;
  }
  return null;
}

function collectTouchedFiles(fileChanges) {
  const paths = new Set();
  for (const fileChange of fileChanges) {
    for (const change of fileChange.changes ?? []) {
      if (change.path) {
        paths.add(change.path);
      }
    }
  }
  return [...paths];
}

function normalizeReasoningText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function extractReasoningSections(value) {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    const normalized = normalizeReasoningText(value);
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractReasoningSections(entry));
  }

  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return extractReasoningSections(value.text);
    }
    if ("summary" in value) {
      return extractReasoningSections(value.summary);
    }
    if ("content" in value) {
      return extractReasoningSections(value.content);
    }
    if ("parts" in value) {
      return extractReasoningSections(value.parts);
    }
  }

  return [];
}

function mergeReasoningSections(existingSections, nextSections) {
  const merged = [];
  for (const section of [...existingSections, ...nextSections]) {
    const normalized = normalizeReasoningText(section);
    if (!normalized || merged.includes(normalized)) {
      continue;
    }
    merged.push(normalized);
  }
  return merged;
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 * @param {string | null | undefined} [phase]
 */
function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

// Tells the job log about a tool call so it can record the call in full and count it. The log counts an
// item once, whichever of its started or completed notifications arrives first.
function emitToolCall(onProgress, item, threadId, turnId) {
  const toolCall = toolCallOf(item, { threadId, turnId });
  if (onProgress && toolCall) {
    onProgress({ message: "", toolCall });
  }
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }

  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.rootThreadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? threadId;
}

function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }

  state.threadIds.add(threadId);
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

function describeStartedItem(state, item) {
  switch (item.type) {
    case "enteredReviewMode":
      return { message: `Reviewer started: ${item.review}`, phase: "reviewing" };
    case "commandExecution":
      return {
        message: `Running command: ${shorten(item.command, 96)}`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    case "fileChange":
      return { message: `Applying ${item.changes.length} file change(s).`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Calling ${item.server}/${item.tool}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Running tool: ${item.tool}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Starting subagent ${subagents.join(", ")} via collaboration tool: ${item.tool}.`
          : `Starting collaboration tool: ${item.tool}.`;
      return { message: summary, phase: "investigating" };
    }
    case "webSearch":
      return { message: `Searching: ${shorten(item.query, 96)}`, phase: "investigating" };
    default:
      return null;
  }
}

function describeCompletedItem(state, item) {
  switch (item.type) {
    case "commandExecution": {
      const exitCode = item.exitCode ?? "?";
      const statusLabel = item.status === "completed" ? "completed" : item.status;
      return {
        message: `Command ${statusLabel}: ${shorten(item.command, 96)} (exit ${exitCode})`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    }
    case "fileChange":
      return { message: `File changes ${item.status}.`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Tool ${item.server}/${item.tool} ${item.status}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Tool ${item.tool} ${item.status}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Subagent ${subagents.join(", ")} ${item.status}.`
          : `Collaboration tool ${item.tool} ${item.status}.`;
      return { message: summary, phase: "investigating" };
    }
    case "exitedReviewMode":
      return { message: "Reviewer finished.", phase: "finalizing" };
    default:
      return null;
  }
}

/** @returns {TurnCaptureState} */
function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  return {
    threadId,
    rootThreadId: threadId,
    threadIds: new Set([threadId]),
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    turnId: null,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    rejectCompletion,
    finalTurn: null,
    completed: false,
    finalAnswerSeen: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
    lastAgentMessage: "",
    finalAnswer: null,
    reviewText: "",
    reasoningSummary: [],
    error: null,
    messages: [],
    fileChanges: [],
    commandExecutions: [],
    usage: null,
    onProgress: options.onProgress ?? null
  };
}

function clearCompletionTimer(state) {
  if (state.completionTimer) {
    clearTimeout(state.completionTimer);
    state.completionTimer = null;
  }
}

function completeTurn(state, turn = null, options = {}) {
  if (state.completed) {
    return;
  }

  clearCompletionTimer(state);
  state.completed = true;

  if (turn) {
    state.finalTurn = turn;
    if (!state.turnId) {
      state.turnId = turn.id;
    }
    if (turn.id === state.turnId && state.finalAnswer === null && turn.itemsView === "full" && Array.isArray(turn.items)) {
      const finalItem = [...turn.items].reverse()
        .find((item) => item?.type === "agentMessage" && item.phase === "final_answer" && typeof item.text === "string");
      if (finalItem) {
        state.finalAnswer = finalItem.text;
        state.finalAnswerSeen = true;
      }
    }
  } else if (!state.finalTurn) {
    state.finalTurn = {
      id: state.turnId ?? "inferred-turn",
      status: "completed"
    };
  }

  if (state.durable) {
    emitProgress(state.onProgress, `Native turn terminal: ${state.finalTurn?.status ?? "unknown"}.`, "finalizing", {
      threadId: state.threadId,
      turnId: state.finalTurn?.id ?? state.turnId,
      nativeTerminalStatus: state.finalTurn?.status ?? null
    });
  }

  if (options.inferred) {
    emitProgress(state.onProgress, "Turn completion inferred after the main thread finished and subagent work drained.", "finalizing");
  }

  state.resolveCompletion(state);
}

function scheduleInferredCompletion(state) {
  if (state.durable || state.completed || state.finalTurn || !state.finalAnswerSeen) {
    return;
  }

  if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
    return;
  }

  clearCompletionTimer(state);
  state.completionTimer = setTimeout(() => {
    state.completionTimer = null;
    if (state.completed || state.finalTurn || !state.finalAnswerSeen) {
      return;
    }
    if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
      return;
    }
    completeTurn(state, null, { inferred: true });
  }, 250);
  state.completionTimer.unref?.();
}

function belongsToTurn(state, message) {
  const messageThreadId = extractThreadId(message);
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  const trackedTurnId = state.threadTurnIds.get(messageThreadId) ?? null;
  const messageTurnId = extractTurnId(message);
  return trackedTurnId === null || messageTurnId === null || messageTurnId === trackedTurnId;
}

function recordItem(state, item, lifecycle, threadId = null, turnId = null) {
  if (item.type === "collabAgentToolCall") {
    if (!threadId || threadId === state.threadId) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else if (lifecycle === "completed") {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
  }

  if (item.type === "agentMessage") {
    state.messages.push({
      lifecycle,
      phase: item.phase ?? null,
      text: item.text ?? ""
    });
    if (!threadId || threadId === state.threadId) {
      if (lifecycle === "completed" && item.phase === "final_answer" && typeof item.text === "string") {
        state.finalAnswerSeen = true;
        if (threadId === state.threadId && typeof state.turnId === "string" && turnId === state.turnId) {
          state.finalAnswer = item.text;
        }
        scheduleInferredCompletion(state);
      }
      if (item.text) state.lastAgentMessage = item.text;
    }
    if (item.text) {
      if (lifecycle === "completed") {
        const sourceLabel = labelForThread(state, threadId);
        emitLogEvent(state.onProgress, {
          message: sourceLabel ? `Subagent ${sourceLabel}: ${shorten(item.text, 96)}` : `Assistant message captured: ${shorten(item.text, 96)}`,
          stderrMessage: null,
          phase: item.phase === "final_answer" ? "finalizing" : null,
          logTitle: sourceLabel ? `Subagent ${sourceLabel} message` : "Assistant message",
          logBody: item.text
        });
      }
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    if (lifecycle === "completed" && item.review) {
      emitLogEvent(state.onProgress, {
        message: "Review output captured.",
        stderrMessage: null,
        phase: "finalizing",
        logTitle: "Review output",
        logBody: item.review
      });
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    const nextSections = extractReasoningSections(item.summary);
    state.reasoningSummary = mergeReasoningSections(state.reasoningSummary, nextSections);
    if (nextSections.length > 0) {
      const sourceLabel = labelForThread(state, threadId);
      emitLogEvent(state.onProgress, {
        message: sourceLabel
          ? `Subagent ${sourceLabel} reasoning: ${shorten(nextSections[0], 96)}`
          : `Reasoning summary captured: ${shorten(nextSections[0], 96)}`,
        stderrMessage: null,
        logTitle: sourceLabel ? `Subagent ${sourceLabel} reasoning summary` : "Reasoning summary",
        logBody: nextSections.map((section) => `- ${section}`).join("\n")
      });
    }
    return;
  }

  if (item.type === "fileChange" && lifecycle === "completed") {
    state.fileChanges.push(item);
    return;
  }

  if (item.type === "commandExecution" && lifecycle === "completed") {
    state.commandExecutions.push(item);
  }
}

function applyTurnNotification(state, message) {
  switch (message.method) {
    case "thread/started":
      registerThread(state, message.params.thread.id, {
        threadName: message.params.thread.name,
        name: message.params.thread.name,
        agentNickname: message.params.thread.agentNickname,
        agentRole: message.params.thread.agentRole
      });
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, {
        threadName: message.params.threadName ?? null
      });
      break;
    case "turn/started":
      registerThread(state, message.params.threadId);
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.add(message.params.threadId);
      }
      emitProgress(
        state.onProgress,
        `Turn started (${message.params.turn.id}).`,
        "starting",
        (message.params.threadId ?? null) === state.threadId
          ? {
              threadId: message.params.threadId ?? null,
              turnId: message.params.turn.id ?? null
            }
          : {}
      );
      break;
    case "thread/tokenUsage/updated":
      if (message.params.threadId === state.threadId && message.params.turnId === state.turnId) {
        state.usage = message.params.tokenUsage ?? null;
      }
      break;
    case "item/started":
      recordItem(state, message.params.item, "started", message.params.threadId ?? null, message.params.turnId ?? null);
      emitToolCall(state.onProgress, message.params.item, message.params.threadId ?? null, message.params.turnId ?? null);
      {
        const update = describeStartedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "item/completed":
      recordItem(state, message.params.item, "completed", message.params.threadId ?? null, message.params.turnId ?? null);
      emitToolCall(state.onProgress, message.params.item, message.params.threadId ?? null, message.params.turnId ?? null);
      {
        const update = describeCompletedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "error":
      state.error = message.params.error;
      emitProgress(state.onProgress, `Codex error: ${message.params.error.message}`, "failed");
      break;
    case "turn/completed":
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.delete(message.params.threadId);
        scheduleInferredCompletion(state);
        break;
      }
      if (state.durable && !["completed", "interrupted", "failed"].includes(message.params.turn?.status)) {
        const error = /** @type {DurableExecutionError} */ (new Error("Codex reported a non-terminal status in turn/completed."));
        error.executionOutcomeUnknown = true;
        state.rejectCompletion(error);
        break;
      }
      emitProgress(
        state.onProgress,
        `Turn ${message.params.turn.status === "completed" ? "completed" : message.params.turn.status}.`,
        "finalizing"
      );
      completeTurn(state, message.params.turn);
      break;
    default:
      break;
  }
}

async function captureTurn(client, threadId, startRequest, options = {}) {
  const state = createTurnCaptureState(threadId, options);
  state.durable = Boolean(options.durable);
  let activeClient = client;
  let directClient = null;
  let previousHandler = activeClient.notificationHandler;

  const handleNotification = (message) => {
    if (!state.turnId) {
      state.bufferedNotifications.push(message);
      return;
    }

    if (message.method === "thread/started" || message.method === "thread/name/updated") {
      applyTurnNotification(state, message);
      return;
    }

    if (!belongsToTurn(state, message)) {
        if (previousHandler) {
          previousHandler(message);
        }
        return;
    }

    applyTurnNotification(state, message);
  };
  activeClient.setNotificationHandler(handleNotification);
  const dispatch = () => {
    try {
      options.beforeTurnStart?.({ threadId });
    } catch (error) {
      throw Object.assign(error, { requestNotSent: true });
    }
    return startRequest(activeClient);
  };

  try {
    let response;
    try {
      response = await dispatch();
    } catch (error) {
      if (options.allowDirectRetry !== false && activeClient.transport === "broker" && error?.rpcCode === BROKER_BUSY_RPC_CODE) {
        await activeClient.close().catch(() => {});
        directClient = await CodexAppServerClient.connect(client.cwd, { disableBroker: true });
        activeClient = directClient;
        previousHandler = activeClient.notificationHandler;
        activeClient.setNotificationHandler(handleNotification);
        response = await dispatch();
      } else {
        throw error;
      }
    }
    options.onResponse?.(response, state);
    state.turnId = response.turn?.id ?? null;
    if (options.durable && (!state.turnId || !["inProgress", "completed", "interrupted", "failed"].includes(response.turn?.status))) {
      const error = /** @type {DurableExecutionError} */ (new Error("Codex did not return an exact turn identity and status for the durable request."));
      /** @type {DurableExecutionError} */ (error).executionOutcomeUnknown = true;
      throw error;
    }
    if (state.turnId) {
      state.threadTurnIds.set(state.threadId, state.turnId);
      emitProgress(options.onProgress, `Turn accepted (${state.turnId}).`, "running", {
        threadId,
        turnId: state.turnId
      });
    }
    for (const message of state.bufferedNotifications) {
      if (belongsToTurn(state, message)) {
        applyTurnNotification(state, message);
      } else {
        if (previousHandler) {
          previousHandler(message);
        }
      }
    }
    state.bufferedNotifications.length = 0;

    if (response.turn?.status && response.turn.status !== "inProgress") {
      completeTurn(state, response.turn);
    }

    if (!options.durable) {
      return await state.completion;
    }

    const exited = activeClient.exitPromise.then(() => {
      if (state.completed) {
        return state;
      }
      const error = /** @type {DurableExecutionError} */ (
        activeClient.exitError ?? new Error("Codex app-server exited before the durable turn reached a terminal status.")
      );
      error.executionOutcomeUnknown = true;
      throw error;
    });
    return await Promise.race([state.completion, exited]);
  } catch (error) {
    if (options.durable && !error?.rpcCode && !error?.requestNotSent && !error?.executionOutcomeUnknown) {
      /** @type {DurableExecutionError} */ (error).executionOutcomeUnknown = true;
    }
    throw error;
  } finally {
    clearCompletionTimer(state);
    activeClient.setNotificationHandler(previousHandler ?? null);
    await directClient?.close().catch(() => {});
  }
}

async function withAppServer(cwd, fn, options = {}) {
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, {
      workspaceBoundBroker: options.durable === true || options.requireBroker === true
    });
    if (options.requireBroker && (client.transport !== "broker" || typeof client.brokerEpoch !== "string")) {
      throw new Error("This durable Codex task requires an authenticated shared broker connection.");
    }
    const result = await fn(client);
    await client.close();
    return result;
  } catch (error) {
    const shouldRetryDirect =
      (client?.transport === "broker" && error?.rpcCode === BROKER_BUSY_RPC_CODE && !options.requireBroker);

    if (client) {
      await client.close().catch(() => {});
      client = null;
    }

    if (!shouldRetryDirect) {
      throw error;
    }

    const directClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
    try {
      return await fn(directClient);
    } finally {
      await directClient.close();
    }
  }
}

async function withDirectAppServer(cwd, fn, options = {}) {
  const client = await CodexAppServerClient.connect(cwd, { ...options, disableBroker: true });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function resolveCodexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

function sourceContentSha256(sourcePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
}

function importedThreadIdForSource(sourcePath) {
  const ledgerPath = path.join(resolveCodexHome(), "external_agent_session_imports.json");
  if (!fs.existsSync(ledgerPath)) {
    return null;
  }
  const ledger = readJsonFile(ledgerPath);
  const canonicalSource = fs.realpathSync(sourcePath);
  const contentSha256 = sourceContentSha256(canonicalSource);
  const records = Array.isArray(ledger?.records) ? ledger.records : [];
  const match = records
    .filter(
      (record) =>
        record?.source_path === canonicalSource &&
        record?.content_sha256 === contentSha256 &&
        typeof record?.imported_thread_id === "string"
    )
    .at(-1);
  return match?.imported_thread_id ?? null;
}

function externalAgentSessionMigration(sourcePath, cwd) {
  return {
    migrationItems: [
      {
        itemType: "SESSIONS",
        description: `Transfer Claude session ${path.basename(sourcePath)}`,
        cwd: null,
        details: {
          plugins: [],
          sessions: [{ path: sourcePath, cwd, title: null }],
          mcpServers: [],
          hooks: [],
          subagents: [],
          commands: []
        }
      }
    ]
  };
}

async function requestExternalAgentSessionImport(client, params) {
  const previousHandler = client.notificationHandler;
  let timeout = null;
  let resolveCompleted;
  let rejectCompleted;
  const completed = new Promise((resolve, reject) => {
    resolveCompleted = resolve;
    rejectCompleted = reject;
  });
  void completed.catch(() => {});

  client.setNotificationHandler((message) => {
    if (message.method === EXTERNAL_AGENT_IMPORT_COMPLETED) {
      resolveCompleted();
      return;
    }
    previousHandler?.(message);
  });
  timeout = setTimeout(() => {
    rejectCompleted(new Error("Timed out waiting for Codex to finish importing the Claude session."));
  }, EXTERNAL_AGENT_IMPORT_TIMEOUT_MS);

  try {
    await client.request("externalAgentConfig/import", params);
    await completed;
  } finally {
    clearTimeout(timeout);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

async function startThread(client, cwd, options = {}) {
  const response = await client.request("thread/start", buildThreadParams(cwd, options));
  const threadId = response.thread.id;
  if (options.threadName) {
    try {
      await client.request("thread/name/set", { threadId, name: options.threadName });
    } catch (err) {
      // Only suppress "unknown variant/method" errors from older CLI versions
      // that don't support thread/name/set. Rethrow auth, network, or server errors.
      const msg = String(err?.message ?? err ?? "");
      if (!msg.includes("unknown variant") && !msg.includes("unknown method")) {
        throw err;
      }
    }
  }
  return response;
}

// Switches off what Codex adds itself. Configured MCP servers are disabled by
// name once a probe thread has listed what is left.
const ISOLATED_CONFIG = Object.freeze({
  "features.apps": false,
  "features.plugins": false,
  "features.browser_use": false,
  "features.browser_use_external": false,
  "features.computer_use": false,
  "features.in_app_browser": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.image_generation": false,
  "agents.enabled": false,
  web_search: "disabled"
});

async function listThreadMcpServers(client, threadId) {
  const servers = [];
  let cursor = null;
  do {
    const page = await client.request("mcpServerStatus/list", { threadId, cursor, limit: 100, detail: "toolsAndAuthOnly" });
    servers.push(...page.data);
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return servers;
}

async function startIsolatedThread(client, cwd, options) {
  const probe = await startThread(client, cwd, { ...options, config: ISOLATED_CONFIG, ephemeral: true, threadName: null });
  const config = { ...ISOLATED_CONFIG };
  for (const server of await listThreadMcpServers(client, probe.thread.id)) {
    config[`mcp_servers.${server.name}.enabled`] = false;
  }
  const response = await startThread(client, cwd, { ...options, config });
  const mcpServers = (await listThreadMcpServers(client, response.thread.id))
    .map(({ name, runtimeStatus }) => ({ name, runtimeStatus }));
  const enabled = mcpServers.filter((server) => server.runtimeStatus !== "disabled");
  if (enabled.length > 0) {
    throw new Error(`Isolated launch refused before any turn: these MCP servers are not disabled: ${enabled.map((server) => server.name).join(", ")}.`);
  }
  return { response, isolation: { mcpServers, webSearch: "disabled-by-config" } };
}

async function resumeThread(client, threadId, cwd, options = {}) {
  return client.request("thread/resume", buildResumeParams(threadId, cwd, options));
}

function verifyDurableThread(response, expectedThreadId, expectedWorkspace, sandbox) {
  const thread = response?.thread;
  const fail = (message) => {
    const error = /** @type {DurableExecutionError} */ (new Error(message));
    error.executionOutcomeUnknown = true;
    throw error;
  };
  if (!thread?.id || (expectedThreadId && thread.id !== expectedThreadId)) {
    fail("Codex did not resume the exact requested native thread.");
  }

  const expectedRoot = fs.realpathSync(expectedWorkspace);
  const reportedCwd = response.cwd ?? thread.cwd;
  let actualRoot;
  try {
    actualRoot = fs.realpathSync(reportedCwd);
  } catch {
    fail("Codex did not report a valid native thread workspace.");
  }
  let threadRoot = actualRoot;
  if (thread.cwd) {
    try {
      threadRoot = fs.realpathSync(thread.cwd);
    } catch {
      fail("Codex did not report a valid native thread workspace.");
    }
  }
  if (actualRoot !== expectedRoot || threadRoot !== expectedRoot) {
    fail("The native thread workspace does not match the admitted workspace.");
  }

  const policy = response.sandbox;
  if (sandbox === "read-only" && policy?.type !== "readOnly") {
    fail("The resumed native thread is not using the requested read-only permission profile.");
  }
  if (policy?.networkAccess === true) {
    fail("The resumed native thread has network access outside the admitted permission profile.");
  }
  if (sandbox === "workspace-write") {
    const writableRoots = (policy?.type === "workspaceWrite" ? policy.writableRoots : [])
      .map((root) => {
        try {
          return fs.realpathSync(root);
        } catch {
          return null;
        }
      });
    if (policy?.type !== "workspaceWrite" || writableRoots.some((root) => {
      if (!root) return true;
      const relative = path.relative(expectedRoot, root);
      return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    })) {
      fail("The resumed native thread grants workspace writes outside the admitted workspace.");
    }
  }
  if (sandbox !== "read-only" && sandbox !== "workspace-write") {
    fail("Durable Codex tasks require the read-only or workspace-write permission profile.");
  }
  return thread.id;
}

function buildResultStatus(turnState) {
  return turnState.finalTurn?.status === "completed" ? 0 : 1;
}

const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

function normalizeProviderId(value) {
  const providerId = typeof value === "string" ? value.trim() : "";
  return providerId || null;
}

function formatProviderLabel(providerId, providerConfig = null) {
  const configuredName = typeof providerConfig?.name === "string" ? providerConfig.name.trim() : "";
  if (configuredName) {
    return configuredName;
  }
  if (!providerId) {
    return "The active provider";
  }
  return BUILTIN_PROVIDER_LABELS.get(providerId) ?? providerId;
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "unknown",
    authMethod: null,
    verified: null,
    requiresOpenaiAuth: null,
    provider: null,
    ...fields
  };
}

function resolveProviderConfig(configResponse) {
  const config = configResponse?.config;
  if (!config || typeof config !== "object") {
    return {
      providerId: null,
      providerConfig: null
    };
  }

  const providerId = normalizeProviderId(config.model_provider);
  const providers =
    config.model_providers && typeof config.model_providers === "object" && !Array.isArray(config.model_providers)
      ? config.model_providers
      : null;
  const providerConfig =
    providerId && providers?.[providerId] && typeof providers[providerId] === "object" ? providers[providerId] : null;

  return {
    providerId,
    providerConfig
  };
}

function buildAppServerAuthStatus(accountResponse, configResponse) {
  const account = accountResponse?.account ?? null;
  const requiresOpenaiAuth =
    typeof accountResponse?.requiresOpenaiAuth === "boolean" ? accountResponse.requiresOpenaiAuth : null;
  const { providerId, providerConfig } = resolveProviderConfig(configResponse);
  const providerLabel = formatProviderLabel(providerId, providerConfig);

  if (account?.type === "chatgpt") {
    const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : null;
    return buildAuthStatus({
      loggedIn: true,
      detail: email ? `ChatGPT login active for ${email}` : "ChatGPT login active",
      source: "app-server",
      authMethod: "chatgpt",
      verified: true,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (account?.type === "apiKey") {
    return buildAuthStatus({
      loggedIn: true,
      detail: "API key configured (unverified)",
      source: "app-server",
      authMethod: "apiKey",
      verified: false,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (requiresOpenaiAuth === false) {
    return buildAuthStatus({
      loggedIn: true,
      detail: `${providerLabel} is configured and does not require OpenAI authentication`,
      source: "app-server",
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  return buildAuthStatus({
    loggedIn: false,
    detail: `${providerLabel} requires OpenAI authentication`,
    source: "app-server",
    requiresOpenaiAuth,
    provider: providerId
  });
}

async function getCodexAuthStatusFromClient(client, cwd) {
  try {
    const accountResponse = await client.request("account/read", { refreshToken: false });
    const configResponse = await client.request("config/read", {
      includeLayers: false,
      cwd
    });

    return buildAppServerAuthStatus(accountResponse, configResponse);
  } catch (error) {
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "app-server"
    });
  }
}

export function getCodexAvailability(cwd) {
  const versionStatus = binaryAvailable("codex", ["--version"], { cwd });
  if (!versionStatus.available) {
    return versionStatus;
  }

  const appServerStatus = binaryAvailable("codex", ["app-server", "--help"], { cwd });
  if (!appServerStatus.available) {
    return {
      available: false,
      detail: `${versionStatus.detail}; advanced runtime unavailable: ${appServerStatus.detail}`
    };
  }

  return {
    available: true,
    detail: `${versionStatus.detail}; advanced runtime available`
  };
}

export function getSessionRuntimeStatus(env = process.env, cwd = process.cwd()) {
  const endpoint = env?.[BROKER_ENDPOINT_ENV] ?? loadBrokerSession(cwd)?.endpoint ?? null;
  if (endpoint) {
    return {
      mode: "shared",
      label: "shared session",
      detail: "This Claude session is configured to reuse one shared Codex runtime.",
      endpoint
    };
  }

  return {
    mode: "direct",
    label: "direct startup",
    detail: "No shared Codex runtime is active yet. The first review or task command will start one on demand.",
    endpoint: null
  };
}

export async function getCodexAuthStatus(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    return {
      available: false,
      loggedIn: false,
      detail: availability.detail,
      source: "availability",
      authMethod: null,
      verified: null,
      requiresOpenaiAuth: null,
      provider: null
    };
  }

  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, {
      env: options.env,
      reuseExistingBroker: true
    });
    return await getCodexAuthStatusFromClient(client, cwd);
  } catch (error) {
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "app-server"
    });
  } finally {
    if (client) {
      await client.close().catch(() => {});
    }
  }
}

export async function interruptAppServerTurn(cwd, { threadId, turnId, expectedWorkspace = null, durable = false }) {
  if (!threadId || !turnId) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: "missing threadId or turnId"
    };
  }

  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: availability.detail
    };
  }

  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, {
      reuseExistingBroker: true,
      workspaceBoundBroker: durable,
      requireExistingBroker: durable
    });
    if (durable && client.transport !== "broker") {
      throw new Error("The exact active Codex broker stream is unavailable.");
    }
    const params = { threadId, turnId };
    if (expectedWorkspace) {
      params.expectedWorkspace = fs.realpathSync(expectedWorkspace);
    }
    await client.request("turn/interrupt", params);
    return {
      attempted: true,
      interrupted: true,
      transport: client.transport,
      detail: `Interrupted ${turnId} on ${threadId}.`
    };
  } catch (error) {
    return {
      attempted: true,
      interrupted: false,
      transport: client?.transport ?? null,
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function steerAppServerTurn(cwd, { threadId, turnId, prompt, expectedWorkspace = cwd }) {
  if (!threadId || !turnId || !String(prompt ?? "").trim()) {
    throw new Error("threadId, turnId, and prompt are required to steer a Codex turn.");
  }
  const actualWorkspace = fs.realpathSync(cwd);
  const expected = fs.realpathSync(expectedWorkspace);
  if (actualWorkspace !== expected) {
    throw new Error("The requested Codex workspace does not match the active workspace.");
  }

  const client = await CodexAppServerClient.connect(cwd, {
    reuseExistingBroker: true,
    workspaceBoundBroker: true,
    requireExistingBroker: true
  });
  try {
    if (client.transport !== "broker") {
      throw new Error("The exact active Codex broker stream is unavailable.");
    }
    const params = /** @type {any} */ ({
      threadId,
      expectedTurnId: turnId,
      input: buildTurnInput(String(prompt).trim()),
      expectedWorkspace: expected
    });
    const response = await client.request("turn/steer", params);
    if (response.turnId !== turnId) {
      throw new Error("Codex accepted steering for a different turn.");
    }
    return { attempted: true, steered: true, transport: client.transport, threadId, turnId };
  } finally {
    await client.close().catch(() => {});
  }
}

export async function runAppServerReview(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  const durable = options.durable !== false;
  return withAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Starting Codex review thread.", "starting");
    const thread = await startThread(client, cwd, {
      model: options.model,
      sandbox: "read-only",
      ephemeral: true,
      threadName: options.threadName
    });
    const sourceThreadId = thread.thread.id;
    emitProgress(options.onProgress, `Thread ready (${sourceThreadId}).`, "starting", {
      threadId: sourceThreadId
    });
    const delivery = options.delivery ?? "inline";

    const turnState = await captureTurn(
      client,
      sourceThreadId,
      (activeClient) =>
        activeClient.request("review/start", {
          threadId: sourceThreadId,
          delivery,
          target: options.target
        }),
      {
        onProgress: options.onProgress,
        durable,
        allowDirectRetry: !options.requireBroker,
        beforeTurnStart: options.beforeTurnStart,
        onResponse(response, state) {
          if (response.reviewThreadId) {
            state.threadIds.add(response.reviewThreadId);
            if (delivery === "detached") {
              state.threadId = response.reviewThreadId;
            }
          }
        }
      }
    );

    return {
      status: buildResultStatus(turnState),
      terminalStatus: turnState.finalTurn?.status ?? null,
      threadId: turnState.threadId,
      sourceThreadId,
      turnId: turnState.turnId,
      reviewText: turnState.reviewText,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr)
    };
  }, { durable, requireBroker: options.requireBroker === true });
}

/**
 * Read persisted native history for one exact terminal turn.
 * The caller owns unknown-job fencing. This function never starts or resumes work.
 */
/** @param {string} cwd @param {{threadId?: string, turnId?: string, env?: NodeJS.ProcessEnv}} options */
export async function readNativeTerminalTurn(cwd, { threadId, turnId, env = process.env } = {}) {
  if (typeof threadId !== "string" || !threadId || typeof turnId !== "string" || !turnId) {
    return null;
  }

  let expectedWorkspace;
  try {
    expectedWorkspace = fs.realpathSync(cwd);
  } catch {
    return null;
  }

  try {
    return await withDirectAppServer(cwd, async (client) => {
      const response = await requestWithTimeout(
        client,
        "thread/read",
        { threadId, includeTurns: true },
        NATIVE_TERMINAL_READ_TIMEOUT_MS
      );
      const thread = response?.thread;
      if (thread?.id !== threadId || typeof thread.cwd !== "string") return null;

      let actualWorkspace;
      try {
        actualWorkspace = fs.realpathSync(thread.cwd);
      } catch {
        return null;
      }
      if (actualWorkspace !== expectedWorkspace || !Array.isArray(thread.turns)) return null;

      const matches = thread.turns.filter((turn) => turn?.id === turnId);
      if (matches.length !== 1) return null;
      const turn = matches[0];
      if (!["completed", "failed", "interrupted"].includes(turn.status)) return null;

      const itemsComplete = turn.itemsView === "full" && Array.isArray(turn.items);
      const finalItem = [...(turn.items ?? [])]
        .reverse()
        .find((item) => item?.type === "agentMessage" && item.phase === "final_answer" && typeof item.text === "string");
      const rawOutput = finalItem?.text ?? "";
      const outputBytes = Buffer.from(rawOutput, "utf8");
      const outputTruncated = outputBytes.byteLength > NATIVE_TERMINAL_RESULT_MAX_BYTES;
      let boundedOutput = rawOutput;
      if (outputTruncated) {
        boundedOutput = "";
        let bytes = 0;
        for (const point of rawOutput) {
          const pointBytes = Buffer.byteLength(point, "utf8");
          if (bytes + pointBytes > NATIVE_TERMINAL_RESULT_MAX_BYTES) break;
          boundedOutput += point;
          bytes += pointBytes;
        }
      }
      return {
        threadId,
        turnId,
        terminalStatus: turn.status,
        result: {
          threadId,
          turnId,
          terminalStatus: turn.status,
          rawOutput: boundedOutput,
          resultTruncated: outputTruncated,
          outputProven: itemsComplete && Boolean(finalItem)
        },
        evidence: {
          method: "thread/read",
          threadId,
          turnId,
          workspace: actualWorkspace,
          terminalStatus: turn.status,
          observedAt: new Date().toISOString()
        }
      };
    }, { env, initializeTimeoutMs: NATIVE_TERMINAL_READ_TIMEOUT_MS,
      boundedOwnedProcess: true,
      maxLineBytes: NATIVE_TERMINAL_READ_MAX_LINE_BYTES });
  } catch {
    return null;
  }
}

export async function importExternalAgentSession(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
  if (!options.sourcePath) {
    throw new Error("A Claude session source path is required.");
  }

  return withDirectAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Importing Claude session into Codex.", "transferring");
    try {
      await requestExternalAgentSessionImport(client, externalAgentSessionMigration(options.sourcePath, cwd));
    } catch (error) {
      if (error?.rpcCode === -32601) {
        throw new Error(
          "This Codex version does not support Claude session transfer. Update Codex with `npm install -g @openai/codex@latest`, then retry.",
          { cause: error }
        );
      }
      throw error;
    }
    const threadId = importedThreadIdForSource(options.sourcePath);
    if (!threadId) {
      const stderr = cleanCodexStderr(client.stderr);
      throw new Error(
        `Codex reported that the Claude import completed, but did not record an imported thread.${stderr ? `\n${stderr}` : " Check the Codex app-server logs for the underlying import error."}`
      );
    }
    emitProgress(options.onProgress, `Claude session imported (${threadId}).`, "completed", { threadId });
    return {
      threadId,
      stderr: cleanCodexStderr(client.stderr)
    };
  });
}

export async function runAppServerTurn(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  return withAppServer(cwd, async (client) => {
    let threadId;
    let threadSelection;
    let isolation = null;
    const durable = options.durable === true;
    const expectedWorkspace = durable ? fs.realpathSync(options.expectedWorkspace ?? cwd) : null;
    const sandbox = options.sandbox ?? "read-only";

    if (options.resumeThreadId) {
      emitProgress(options.onProgress, `Resuming thread ${options.resumeThreadId}.`, "starting");
      const response = await resumeThread(client, options.resumeThreadId, cwd, {
        model: options.model,
        developerInstructions: options.developerInstructions,
        sandbox,
        ephemeral: false
      });
      threadSelection = {
        model: response.model ?? null,
        reasoningEffort: response.reasoningEffort ?? null,
        sandbox: response.sandbox ?? null,
        provenance: "thread/resume response"
      };
      threadId = durable
        ? verifyDurableThread(response, options.resumeThreadId, expectedWorkspace, sandbox)
        : response.thread.id;
    } else {
      emitProgress(options.onProgress, "Starting Codex task thread.", "starting");
      const threadOptions = {
        model: options.model,
        developerInstructions: options.developerInstructions,
        sandbox,
        ephemeral: durable || options.persistThread ? false : true,
        threadName: options.persistThread ? options.threadName : options.threadName ?? null
      };
      let response;
      if (options.isolated) {
        ({ response, isolation } = await startIsolatedThread(client, cwd, threadOptions));
        emitProgress(options.onProgress, `Isolated thread: ${isolation.mcpServers.length} MCP server(s), all disabled.`, "starting");
      } else {
        response = await startThread(client, cwd, threadOptions);
      }
      threadSelection = {
        model: response.model ?? null,
        reasoningEffort: response.reasoningEffort ?? null,
        sandbox: response.sandbox ?? null,
        provenance: "thread/start response"
      };
      threadId = durable
        ? verifyDurableThread(response, null, expectedWorkspace, sandbox)
        : response.thread.id;
    }

    emitProgress(options.onProgress, `Thread ready (${threadId}).`, "starting", {
      threadId
    });
    if (durable) {
      options.onProgress?.({ phase: "starting", threadId, durableIdentity: true });
    }

    const prompt = options.prompt?.trim() || options.defaultPrompt || "";
    if (!prompt) {
      throw new Error("A prompt is required for this Codex run.");
    }

    const turnState = await captureTurn(
      client,
      threadId,
      (activeClient) =>
        activeClient.request("turn/start", {
          threadId,
          input: buildTurnInput(prompt),
          model: options.model ?? null,
          effort: options.effort ?? null,
          outputSchema: options.outputSchema ?? null
        }),
      {
        onProgress: options.onProgress,
        durable,
        // A direct retry would run the thread in a process that never got the
        // isolation settings.
        allowDirectRetry: !options.requireBroker && !options.isolated,
        beforeTurnStart: options.beforeTurnStart
      }
    );

    return {
      status: buildResultStatus(turnState),
      threadId,
      isolation,
      turnId: turnState.turnId,
      finalMessage: turnState.finalAnswer ?? turnState.lastAgentMessage,
      finalOutputObserved: turnState.finalAnswer !== null,
      reasoningSummary: turnState.reasoningSummary,
      usage: turnState.usage,
      nativeSelection: threadSelection,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr),
      fileChanges: turnState.fileChanges,
      touchedFiles: collectTouchedFiles(turnState.fileChanges),
      commandExecutions: turnState.commandExecutions
    };
  }, { durable: options.durable === true, requireBroker: options.requireBroker === true });
}

export async function findLatestTaskThread(cwd, { excludeThreadIds = [] } = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  return withAppServer(cwd, async (client) => {
    const response = await client.request("thread/list", {
      cwd,
      limit: 20,
      sortKey: "updated_at",
      sourceKinds: ["appServer"],
      searchTerm: MANUAL_TASK_THREAD_PREFIX
    });

    const excluded = new Set(excludeThreadIds);
    return response.data.find((thread) =>
      typeof thread.name === "string" && thread.name.startsWith(MANUAL_TASK_THREAD_PREFIX) && !excluded.has(thread.id)
    ) ?? null;
  });
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskThreadName(prompt, MANUAL_TASK_THREAD_PREFIX);
}

export function buildPersistentDelegatedTaskThreadName(prompt) {
  return buildTaskThreadName(prompt, DELEGATED_TASK_THREAD_PREFIX);
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage ?? "Codex did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  try {
    return {
      parsed: JSON.parse(rawOutput),
      parseError: null,
      rawOutput,
      ...fallback
    };
  } catch (error) {
    return {
      parsed: null,
      parseError: error.message,
      rawOutput,
      ...fallback
    };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { DEFAULT_CONTINUE_PROMPT, DELEGATED_TASK_THREAD_PREFIX, MANUAL_TASK_THREAD_PREFIX };
