import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { SESSION_ID_ENV } from "./session-identity.mjs";
import {
  formatCallRecord,
  noteLine,
  noteToolCallLogged,
  noteToolCallSeen,
  snapshotLogAccounting
} from "./job-log-accounting.mjs";

import {
  claimJob,
  getJob,
  heartbeatJob,
  resolveJobLogFile,
  updateJob,
  upsertJob
} from "./state.mjs";

export { SESSION_ID_ENV };

// Per-job retention ceilings: 512 KiB of log, 192 KiB of result JSON, 64 KiB rendered text.
export const MAX_JOB_LOG_BYTES = 512 * 1024;
export const MAX_JOB_RESULT_BYTES = 192 * 1024;
export const MAX_JOB_RENDERED_BYTES = 64 * 1024;
const LOG_TRUNCATION_MARKER = "\n[log truncated at 524288 bytes]\n";

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd(),
      toolCall: value.toolCall && typeof value.toolCall === "object" ? value.toolCall : null
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null,
    toolCall: null
  };
}

// Returns true only when the whole line reached the log.
export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return false;
  }
  return appendBoundedLog(logFile, `[${nowIso()}] ${normalized}\n`);
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return false;
  }
  // The body is model text. A body line that starts with "[" is indented, so nothing in it can pass
  // as a log line of its own (a timestamped "Final output" header or a call record).
  const safeBody = String(body).trimEnd().replace(/^\[/gm, "  [");
  return appendBoundedLog(logFile, `\n[${nowIso()}] ${title}\n${safeBody}\n`);
}

function safeLogPath(logFile) {
  const resolved = path.resolve(logFile);
  const jobsDir = path.dirname(resolved);
  const jobsRoot = path.dirname(jobsDir);
  const stateDir = path.dirname(jobsRoot);
  if (!/^[a-f0-9]{64}$/.test(path.basename(jobsDir)) || path.basename(jobsRoot) !== "jobs" || path.basename(resolved) !== path.basename(logFile)) {
    throw new Error("Job log path is outside the private jobs directory.");
  }
  const stateStat = fs.lstatSync(stateDir);
  const jobsRootStat = fs.lstatSync(jobsRoot);
  const jobsStat = fs.lstatSync(jobsDir);
  if (!stateStat.isDirectory() || stateStat.isSymbolicLink() || (stateStat.mode & 0o077) !== 0 ||
      !jobsRootStat.isDirectory() || jobsRootStat.isSymbolicLink() || (jobsRootStat.mode & 0o077) !== 0 ||
      !jobsStat.isDirectory() || jobsStat.isSymbolicLink() || (jobsStat.mode & 0o077) !== 0) {
    throw new Error("Job log directories must be regular directories.");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.log$/.test(path.basename(resolved))) {
    throw new Error("Job log filename is invalid.");
  }
  return resolved;
}

function acquireLogLock(logFile) {
  const lockFile = `${logFile}.lock`;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeFileSync(fd, String(process.pid));
      return () => {
        fs.closeSync(fd);
        fs.rmSync(lockFile, { force: true });
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = fs.lstatSync(lockFile);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Job log lock is not a regular file.");
      } catch (statError) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
      }
      let ownerPid = 0;
      try { ownerPid = Number(fs.readFileSync(lockFile, "utf8")); } catch {}
      let alive = false;
      if (Number.isSafeInteger(ownerPid) && ownerPid > 0) {
        try { process.kill(ownerPid, 0); alive = true; } catch (killError) { alive = killError?.code === "EPERM"; }
      }
      if (!alive) {
        fs.rmSync(lockFile, { force: true });
        continue;
      }
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
  throw new Error("Timed out waiting to append to the job log.");
}

// Appends under the log lock and counts the attempt, whole or dropped, for the job's log accounting.
function appendBoundedLog(logFile, value) {
  let written;
  try {
    written = appendBoundedLogUncounted(logFile, value);
  } catch (error) {
    noteLine(logFile, false);
    throw error;
  }
  noteLine(logFile, written);
  return written;
}

function appendBoundedLogUncounted(logFile, value) {
  const resolved = safeLogPath(logFile);
  const release = acquireLogLock(resolved);
  try {
    let before = null;
    try { before = fs.lstatSync(resolved); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)) {
      throw new Error("Job log path is not a private regular file.");
    }
    const fd = fs.openSync(resolved, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || (before && (opened.dev !== before.dev || opened.ino !== before.ino))) {
        throw new Error("Opened job log does not match the validated file.");
      }
      if (opened.size >= MAX_JOB_LOG_BYTES) return false;
      const input = Buffer.from(value, "utf8");
      const available = MAX_JOB_LOG_BYTES - opened.size;
      let output = input;
      const cut = input.length > available;
      if (cut) {
        const marker = Buffer.from(LOG_TRUNCATION_MARKER, "utf8");
        const bodyBytes = Math.max(0, available - marker.length);
        output = Buffer.concat([input.subarray(0, bodyBytes), marker.subarray(0, available - bodyBytes)]);
      }
      let offset = 0;
      while (offset < output.length) offset += fs.writeSync(fd, output, offset, output.length - offset);
      return !cut;
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    release();
  }
}

function boundedText(value, byteLimit, marker = "\n[output truncated]\n") {
  const text = String(value ?? "");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= byteLimit) return { value: text, truncated: false };
  const markerBytes = Buffer.from(marker, "utf8");
  const previewBytes = Math.max(0, byteLimit - markerBytes.length);
  return { value: Buffer.concat([bytes.subarray(0, previewBytes), markerBytes.subarray(0, byteLimit - previewBytes)]).toString("utf8"), truncated: true };
}

function boundedPrefix(value, byteLimit) {
  const text = String(value ?? "");
  if (Buffer.byteLength(text, "utf8") <= byteLimit) return { value: text, truncated: false };
  let valuePrefix = "";
  let bytes = 0;
  for (const point of text) {
    const pointBytes = Buffer.byteLength(point, "utf8");
    if (bytes + pointBytes > byteLimit) break;
    valuePrefix += point;
    bytes += pointBytes;
  }
  return { value: valuePrefix, truncated: true };
}

function shrinkJsonStrings(value, maxStringBytes, key = null) {
  if (typeof value === "string") return key === "rawOutput"
    ? boundedPrefix(value, maxStringBytes).value
    : boundedText(value, maxStringBytes).value;
  if (Array.isArray(value)) return value.map((item) => shrinkJsonStrings(item, maxStringBytes));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([itemKey, item]) =>
      [itemKey, shrinkJsonStrings(item, maxStringBytes, itemKey)]));
  }
  return value;
}

function compactPayloadFallback(value, byteLimit) {
  const truncated = { outputTruncated: true };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of ["jobId", "status", "terminalStatus", "threadId", "turnId"]) {
      const field = value[key];
      if (typeof field !== "string" && typeof field !== "number" && typeof field !== "boolean") continue;
      truncated[key] = field;
    }
  }
  const size = () => Buffer.byteLength(JSON.stringify(truncated));
  for (const key of ["rawOutput", "summary"]) {
    const field = value && typeof value === "object" && !Array.isArray(value) ? value[key] : null;
    if (typeof field !== "string") continue;
    let preview = key === "rawOutput"
      ? boundedPrefix(field, 2 * 1024).value
      : boundedText(field, 512, "").value;
    truncated[key] = preview;
    while (size() > byteLimit && preview.length > 0) {
      preview = key === "rawOutput"
        ? Array.from(preview).slice(0, Math.floor(Array.from(preview).length / 2)).join("")
        : preview.slice(0, Math.floor(preview.length / 2));
      truncated[key] = preview;
    }
    if (size() > byteLimit) delete truncated[key];
  }
  if (size() <= byteLimit) return truncated;

  for (const key of ["turnId", "threadId", "terminalStatus", "status", "jobId"]) {
    if (size() <= byteLimit) break;
    if (typeof truncated[key] !== "string") continue;
    let identity = truncated[key];
    while (size() > byteLimit && identity.length > 0) {
      identity = identity.slice(0, Math.floor(identity.length / 2));
      truncated[key] = identity;
    }
  }
  if (size() <= byteLimit) return truncated;
  return { outputTruncated: true };
}

function boundedPayload(value, byteLimit) {
  if (value == null) return { value: null, truncated: false };
  let encoded;
  try { encoded = JSON.stringify(value); } catch { return { value: compactPayloadFallback(null, byteLimit), truncated: true }; }
  if (typeof encoded !== "string") return { value: compactPayloadFallback(null, byteLimit), truncated: true };
  if (Buffer.byteLength(encoded ?? "null") <= byteLimit) return { value, truncated: false };
  let maxStringBytes = Math.floor(byteLimit / 2);
  let bounded = shrinkJsonStrings(JSON.parse(encoded), maxStringBytes);
  while (Buffer.byteLength(JSON.stringify(bounded)) > byteLimit && maxStringBytes > 64) {
    maxStringBytes = Math.floor(maxStringBytes / 2);
    bounded = shrinkJsonStrings(bounded, maxStringBytes);
  }
  if (bounded && typeof bounded === "object" && !Array.isArray(bounded)) {
    bounded.outputTruncated = true;
    if (Buffer.byteLength(JSON.stringify(bounded)) > byteLimit) bounded = compactPayloadFallback(value, byteLimit);
  } else {
    bounded = compactPayloadFallback(value, byteLimit);
  }
  if (Buffer.byteLength(JSON.stringify(bounded)) > byteLimit) throw new Error("Truncated job result could not be bounded to its storage limit.");
  return { value: bounded, truncated: true };
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  const resolved = safeLogPath(logFile);
  try {
    const fd = fs.openSync(resolved, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    fs.closeSync(fd);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Job log path is not a private regular file.");
  }
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId, { ownerContext }) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      lastTurnId = normalized.turnId;
      patch.turnId = normalized.turnId;
      changed = true;
    }

    if (!changed) {
      return;
    }

    updateJob(workspaceRoot, jobId, patch, ownerContext);
  };
}

function writeDiagnostic(write) {
  try {
    write();
  } catch (error) {
    process.stderr.write(`[codex] Job log write failed: ${error.message}\n`);
  }
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    onEvent?.(event);
    if (event.toolCall && logFile) recordToolCall(logFile, event.toolCall);
    writeDiagnostic(() => {
      appendLogLine(logFile, event.message);
      appendLogBlock(logFile, event.logTitle, event.logBody);
    });
  };
}

// Writes the call's record line, counted as seen, then logged or dropped. A write that fails is
// reported on stderr like any other log failure and leaves the call counted as dropped.
function recordToolCall(logFile, toolCall) {
  const sequence = noteToolCallSeen(logFile, toolCall);
  if (sequence === null) return;
  let logged = false;
  writeDiagnostic(() => {
    logged = appendLogLine(logFile, formatCallRecord(sequence, toolCall)) === true;
  });
  noteToolCallLogged(logFile, logged);
}

export async function runTrackedJob(job, runner, options = {}) {
  const ownerId = options.ownerId ?? randomUUID();
  const logFile = options.logFile ?? job.logFile ?? null;
  const existing = getJob(job.workspaceRoot, job.id);
  if (!existing) {
    if (job.durable) {
      throw new Error(`Durable job ${job.id} must be admitted before it can run.`);
    }
    upsertJob(job.workspaceRoot, {
      ...job,
      status: "queued",
      phase: "queued",
      logFile
    });
  }
  const claim = claimJob(job.workspaceRoot, job.id, ownerId);
  if (!claim.claimed) {
    return {
      exitStatus: 0,
      executionCancelled: true,
      summary: job.summary,
      payload: { jobId: job.id, status: claim.job?.status ?? "cancelled" },
      rendered: ""
    };
  }
  const ownerContext = { ownerId, ownerGeneration: claim.ownerGeneration };
  const heartbeat = setInterval(() => {
    try {
      heartbeatJob(job.workspaceRoot, job.id, ownerContext);
    } catch (error) {
      writeDiagnostic(() => appendLogLine(logFile, `Worker heartbeat persistence failed: ${error.message}`));
    }
  }, 5_000);
  heartbeat.unref();

  try {
    let execution;
    try {
      const ownerMetadata = updateJob(job.workspaceRoot, job.id, {
        startedAt: claim.job?.startedAt ?? nowIso(),
        phase: "starting",
        pid: process.pid,
        logFile
      }, ownerContext);
      if (!ownerMetadata.updated) {
        throw new Error(`Job ${job.id} startup metadata was rejected because worker ownership changed.`);
      }
      execution = await runner(ownerContext);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const completedAt = nowIso();
      const outcomeUnknown = Boolean(error?.executionOutcomeUnknown);
      const cancelled = Boolean(error?.executionCancelled);
      const status = outcomeUnknown ? "unknown" : cancelled ? "cancelled" : "failed";
      updateJob(job.workspaceRoot, job.id, {
        status,
        phase: status,
        errorMessage,
        pid: null,
        completedAt,
        ownerOutcome: outcomeUnknown ? "unknown" : "terminal",
        logFile,
        logAccounting: snapshotLogAccounting(logFile)
      }, { ...ownerContext, authoritativeTerminal: !outcomeUnknown });
      throw error;
    }

    const boundedResult = boundedPayload(execution.payload, MAX_JOB_RESULT_BYTES);
    const boundedRendered = boundedText(execution.rendered, MAX_JOB_RENDERED_BYTES);
    const completionStatus =
      execution.terminalStatus === "interrupted" || execution.executionCancelled
        ? "cancelled"
        : execution.terminalStatus ?? (execution.exitStatus === 0 ? "completed" : execution.executionOutcomeUnknown ? "unknown" : "failed");
    const completedAt = nowIso();
    const result = updateJob(job.workspaceRoot, job.id, {
      status: completionStatus,
      ...(execution.threadId && { threadId: execution.threadId }),
      ...(execution.turnId && { turnId: execution.turnId }),
      pid: null,
      phase: completionStatus === "completed" ? "done" : completionStatus,
      completedAt,
      result: boundedResult.value,
      resultTruncated: boundedResult.truncated,
      rendered: boundedRendered.value,
      renderedTruncated: boundedRendered.truncated,
      summary: execution.summary,
      ownerOutcome: completionStatus === "unknown" ? "unknown" : "terminal",
      logAccounting: snapshotLogAccounting(logFile)
    }, { ...ownerContext, authoritativeTerminal: completionStatus !== "unknown" });
    if (!result.updated) {
      throw new Error(`Job ${job.id} completion was rejected because worker ownership changed.`);
    }
    writeDiagnostic(() => appendLogBlock(logFile, "Final output", boundedRendered.value));
    return execution;
  } finally {
    clearInterval(heartbeat);
  }
}
