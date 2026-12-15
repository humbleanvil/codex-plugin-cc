#!/usr/bin/env node

// Launches one final review through the sibling companion and checks what can be
// checked mechanically. It never grants credit: the reviewer's tool disclosures
// and prohibited-call statement are self-reported and still have to be read.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs } from "./lib/args.mjs";
import { inspectSessionIdentity, resolveSessionId, SESSION_ID_ENV } from "./lib/session-identity.mjs";
import { STATE_DIR_ENV } from "./lib/state-paths.mjs";
import { MAX_JOB_LOG_BYTES } from "./lib/tracked-jobs.mjs";

const COMPANION = fileURLToPath(new URL("./codex-companion.mjs", import.meta.url));
const CREDIT_ROUTE = Object.freeze({ model: "gpt-6.2-sol", effort: "high" });
const DEFAULT_TIMEOUT_MINUTES = 60;
const WAIT_SLICE_MS = 240_000;
const FINAL_OUTPUT_WAIT_MS = 60_000;
const PASSED = "MECHANICAL CHECKS PASSED";
const FAILED = "NOT CREDITED";
const NOTE =
  "This is not review credit. The model and effort are as requested, not as served. The reviewer's tool " +
  "disclosures and its statement on prohibited calls and writes are self-reported and are not checked here: " +
  "a person or agent must read the answer and compare it with the job log before recording a disposition. " +
  "The result has not been acknowledged.";

// Progress lines the companion writes for calls a final review must not make: file changes,
// MCP and dynamic tools, subagents and collaboration tools, and web searches ("Searching: ..."; the
// companion trims the line, so a search with an empty query is just "Searching:").
const PROHIBITED_LOG_LINE =
  /^\[\d{4}-\d\d-\d\dT[^\]]+\] (?:Applying \d+ file change|File changes |Calling |Running tool: |Tool |Starting subagent |Starting collaboration tool|Searching:(?:\s|$))/;

// Apple's developer-tools shim (`/usr/bin/git`) keeps a lookup cache and rewrites it when it cannot find
// a valid one. Inside the read-only review sandbox it cannot find the user cache directory, falls back to
// `/tmp/xcrun_db-*` and is denied every time. The shim reads its cache path from `xcrun_db` and skips the
// cache when `xcrun_nocache` is set (it then writes anyway), so the job gets a cache the launcher warmed
// beforehand and only has to read. Only `git` is warmed: other shims (`python3`, `make`, `clang`) keep
// their own entries and still report the denial.
const XCRUN_CACHE_ENV = "xcrun_db";
const XCRUN_NO_CACHE_ENV = "xcrun_nocache";
const XCRUN_SHIM_GIT = "/usr/bin/git";

const checks = [];

function check(name, passed, detail) {
  checks.push({ name, passed: Boolean(passed), ...(passed || detail === undefined ? {} : { detail }) });
  return Boolean(passed);
}

function git(cwd, args) {
  const result = spawnSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout.trim() : null;
}

function withoutXcrunOverrides(env) {
  const result = { ...env };
  delete result[XCRUN_CACHE_ENV];
  delete result[XCRUN_NO_CACHE_ENV];
  return result;
}

// One new per-job directory holding a warmed shim cache. It is never writable by the job: the sandbox
// only reads it. Returns { dir, file }, or { reason } (and no directory is left) when no cache was made.
function prepareShimCache() {
  if (process.platform !== "darwin") return { reason: `not macOS (${process.platform})` };
  if (!fs.existsSync(XCRUN_SHIM_GIT)) return { reason: `${XCRUN_SHIM_GIT} is missing` };
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "final-review-xcrun-"));
  } catch (error) {
    return { reason: `could not create the cache directory: ${error.message}` };
  }
  const file = path.join(dir, "xcrun_db");
  const warmed = spawnSync(XCRUN_SHIM_GIT, ["--version"], {
    env: { ...withoutXcrunOverrides(process.env), [XCRUN_CACHE_ENV]: file },
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
    timeout: 30_000
  });
  let reason = null;
  try {
    if (warmed.status !== 0) {
      const detail = (warmed.stderr ?? "").trim().split("\n")[0].slice(0, 200) || warmed.error?.message || "";
      reason = `the warm-up ended with ${warmed.status === null ? `signal ${warmed.signal ?? "unknown"}` : `status ${warmed.status}`}${detail ? `: ${detail}` : ""}`;
    } else if (!fs.lstatSync(file).isFile() || fs.statSync(file).size === 0) {
      reason = "the warm-up wrote no cache file";
    }
  } catch {
    reason = "the warm-up wrote no cache file";
  }
  if (reason) {
    fs.rmSync(dir, { recursive: true, force: true });
    return { reason };
  }
  return { dir, file };
}

// The environment every companion call, and so the job's broker, app-server and shell, starts with.
// With a cache, the two shim variables are ours: an inherited value is dropped, never passed on.
// Without one, the environment is passed on as it came.
function jobEnvironment(context) {
  const env = context.shimCache?.file ? withoutXcrunOverrides(process.env) : { ...process.env };
  if (context.shimCache?.file) env[XCRUN_CACHE_ENV] = context.shimCache.file;
  // The job is stamped from this variable alone, so set it even when only Claude's is present.
  env[SESSION_ID_ENV] = context.sessionId;
  return env;
}

function inspectSource(cwd, base) {
  return {
    head: git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]),
    base: git(cwd, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]),
    changes: git(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"])
  };
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function lstatOrNull(file) {
  try { return fs.lstatSync(file); } catch { return null; }
}

function parseOptions(argv) {
  const valueOptions = ["cwd", "base", "head", "prompt-file", "record", "model", "effort", "timeout-minutes"];
  const { options, positionals } = parseArgs(argv, { valueOptions });
  if (positionals.length > 0) throw new Error(`Unexpected argument: ${positionals[0]}`);
  for (const name of ["cwd", "base", "head", "prompt-file", "record"]) {
    if (!options[name]) throw new Error(`Missing required --${name}.`);
  }
  const timeoutMinutes = Number(options["timeout-minutes"] ?? DEFAULT_TIMEOUT_MINUTES);
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) throw new Error("--timeout-minutes must be a positive number.");
  return {
    cwd: path.resolve(options.cwd),
    base: options.base,
    head: options.head,
    promptFile: path.resolve(options["prompt-file"]),
    record: path.resolve(options.record),
    model: options.model ?? CREDIT_ROUTE.model,
    effort: options.effort ?? CREDIT_ROUTE.effort,
    timeoutMs: timeoutMinutes * 60_000
  };
}

// Returns the launch context, or null when any preflight check failed.
function preflight(options) {
  const stateDir = process.env[STATE_DIR_ENV];
  check("state-dir-unset-or-absolute", stateDir === undefined || path.isAbsolute(stateDir), `${STATE_DIR_ENV}=${stateDir}`);
  // Refused here, so a review that could never be credited is not dispatched at all.
  check("credit-route", options.model === CREDIT_ROUTE.model && options.effort === CREDIT_ROUTE.effort,
    `a credited final review uses model ${CREDIT_ROUTE.model} at effort ${CREDIT_ROUTE.effort}; got ${options.model} at ${options.effort}`);

  const identity = inspectSessionIdentity();
  const sessionId = resolveSessionId();
  check("session-id", identity.status !== "mismatch" && Boolean(sessionId), `session identity is ${identity.status}`);

  const top = fs.existsSync(options.cwd) ? git(options.cwd, ["rev-parse", "--show-toplevel"]) : null;
  const cwd = top ? fs.realpathSync(top) : null;
  if (!check("cwd-is-worktree-root", cwd && fs.realpathSync(options.cwd) === cwd, options.cwd)) return null;

  const source = inspectSource(cwd, options.base);
  check("worktree-clean", source.changes === "", source.changes);
  check("head-matches", source.head === options.head, `HEAD is ${source.head}; --head must be that full id`);
  check("base-resolves", source.base === options.base, `--base must be a full commit id; it resolved to ${source.base}`);

  check("prompt-file", fs.existsSync(options.promptFile) && fs.readFileSync(options.promptFile, "utf8").trim(), options.promptFile);
  const recordDir = path.dirname(options.record);
  // lstat, not exists: a dangling link is an entry too, and an earlier record is never reused or replaced.
  const earlierRecord = fs.existsSync(recordDir) && Boolean(lstatOrNull(options.record));
  const recordUsable = fs.existsSync(recordDir) && !earlierRecord &&
    !isInside(cwd, path.join(fs.realpathSync(recordDir), path.basename(options.record)));
  check("record-path", recordUsable, earlierRecord
    ? `an earlier record exists at ${options.record}; it was left untouched and is not this run's report. Use a new --record path.`
    : "--record must be a new file, in an existing directory outside the worktree");

  return checks.every((entry) => entry.passed) ? { cwd, sessionId } : null;
}

function writeRecord(file, record) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, file);
}

function companion(context, args, timeoutMs) {
  const result = spawnSync(process.execPath, [COMPANION, ...args, "--cwd", context.cwd, "--json"], {
    cwd: context.cwd,
    env: jobEnvironment(context),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: Math.ceil(timeoutMs)
  });
  let value = null;
  if (result.status === 0) {
    try { value = JSON.parse(result.stdout); } catch {}
  }
  return { value, error: value ? null : (result.stderr || result.error?.message || "no JSON reply").trim() };
}

// One same-session match or nothing: never "latest", never a retry.
function recoverLaunch(context, taskKey, deadline) {
  const { value } = companion(context, ["status", "--all"], Math.max(60_000, deadline - Date.now()));
  if (!value) return null;
  const matches = [...value.running, ...value.unknown, value.latestFinished, ...value.recent].filter((job) =>
    job && job.sessionId === context.sessionId && job.workspaceRoot === value.workspaceRoot &&
    job.taskKey === taskKey && job.write === false);
  return value.workspaceRoot === context.cwd && matches.length === 1
    ? { jobId: matches[0].id, logFile: matches[0].logFile ?? null }
    : null;
}

async function waitForJob(context, jobId, deadline) {
  let job = null;
  let failures = 0;
  while (Date.now() < deadline && failures < 5) {
    const slice = Math.max(1, Math.min(WAIT_SLICE_MS, deadline - Date.now()));
    const { value } = companion(context, ["status", jobId, "--wait", "--timeout-ms", String(Math.ceil(slice))], slice + 60_000);
    if (!value) {
      failures += 1;
      await sleep(2_000);
      continue;
    }
    failures = 0;
    job = value.job;
    if (job.status !== "queued" && job.status !== "running") break;
  }
  return job;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readLog(file) {
  try {
    if (!file || !fs.lstatSync(file).isFile()) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

async function readFinishedLog(file, completed) {
  const deadline = Date.now() + (completed ? FINAL_OUTPUT_WAIT_MS : 0);
  for (;;) {
    const bytes = readLog(file);
    const hasFinalOutput = Boolean(bytes) && /^\[[^\]\n]+\] Final output$/m.test(bytes.toString("utf8"));
    if (hasFinalOutput || Date.now() >= deadline) return { bytes, hasFinalOutput };
    await sleep(500);
  }
}

function checkResult(context, options, record, stored) {
  const result = stored?.result ?? {};
  const request = stored?.request ?? {};
  const selection = result.nativeSelection ?? {};
  const capture = result.outputCapture ?? {};

  check("job-thread-turn-ids",
    stored?.id === record.jobId && stored.threadId && stored.turnId &&
      result.threadId === stored.threadId && result.turnId === stored.turnId &&
      capture.threadId === stored.threadId && capture.turnId === stored.turnId,
    { jobId: stored?.id, threadId: stored?.threadId, turnId: stored?.turnId });
  check("stored-session-id", stored?.sessionId === context.sessionId, stored?.sessionId ?? null);
  check("stored-task-key", stored?.taskKey === record.taskKey, stored?.taskKey ?? null);
  check("request-matches-launch", request.model === options.model && request.effort === options.effort,
    { model: request.model, effort: request.effort });
  check("request-is-credit-route", request.model === CREDIT_ROUTE.model && request.effort === CREDIT_ROUTE.effort,
    { model: request.model, effort: request.effort });
  check("write-false", request.write === false && stored?.write === false, { write: request.write });
  check("resume-last-false", request.resumeLast === false, { resumeLast: request.resumeLast });
  check("reported-model", selection.model === CREDIT_ROUTE.model && selection.provenance === "thread/start response",
    { model: selection.model ?? null, provenance: selection.provenance ?? null });
  check("sandbox-read-only", selection.sandbox?.type === "readOnly" && selection.sandbox.networkAccess !== true,
    selection.sandbox ?? null);
  check("job-completed", stored?.status === "completed", stored?.errorMessage ?? stored?.status ?? null);
  check("turn-completed", result.status === 0 && result.terminalStatus === "completed",
    { status: result.status, terminalStatus: result.terminalStatus });
  check("complete-answer",
    typeof result.rawOutput === "string" && result.rawOutput.trim() && capture.complete === true &&
      stored?.resultTruncated === false && !result.outputTruncated,
    { captureComplete: capture.complete ?? null, resultTruncated: stored?.resultTruncated ?? null });
  const servers = result.isolation?.mcpServers;
  check("isolation-mcp-disabled",
    Array.isArray(servers) && servers.every((server) => server.runtimeStatus === "disabled"),
    result.isolation ?? "the result has no isolation field");
  check("no-touched-files", Array.isArray(result.touchedFiles) && result.touchedFiles.length === 0, result.touchedFiles ?? null);
  return typeof result.rawOutput === "string" ? result.rawOutput : null;
}

async function review(options, context, record) {
  const deadline = Date.now() + options.timeoutMs;
  const launch = companion(context, [
    "task", "--fresh", "--isolated", "--background",
    "--model", options.model, "--effort", options.effort,
    "--task-key", record.taskKey, "--prompt-file", options.promptFile
  ], options.timeoutMs);
  let launched = launch.value?.jobId ? { jobId: launch.value.jobId, logFile: launch.value.logFile ?? null } : null;
  record.launchReply = launched ? "received" : "lost";
  if (!launched) {
    record.launchError = launch.error;
    launched = recoverLaunch(context, record.taskKey, deadline);
  }
  if (!check("launch-resolved", launched, "launch unresolved; do not retry or cancel it without inspecting the state")) return null;
  Object.assign(record, launched);
  writeRecord(options.record, record);

  const job = await waitForJob(context, record.jobId, deadline);
  const finished = job && job.status !== "queued" && job.status !== "running";
  if (!check("finished-before-deadline", finished, `job status is ${job?.status ?? "unavailable"}; it was left running`)) return null;

  const { value, error } = companion(context, ["result", record.jobId], 120_000);
  if (!check("result-read", value?.storedJob, error)) return null;
  // The ids the job record holds, kept in the report and the record so a reader can find the native thread and turn.
  const stored = value.storedJob;
  if (typeof stored.threadId === "string" && stored.threadId) record.threadId = stored.threadId;
  if (typeof stored.turnId === "string" && stored.turnId) record.turnId = stored.turnId;
  const servedModel = stored.result?.nativeSelection?.model;
  if (typeof servedModel === "string" && servedModel) record.reportedModel = servedModel;
  const answer = checkResult(context, options, record, value.storedJob);

  record.logFile = value.storedJob.logFile ?? job.logFile ?? record.logFile;
  const log = await readFinishedLog(record.logFile, value.storedJob.status === "completed");
  check("log-present", log.bytes, record.logFile);
  check("log-below-cap", log.bytes && log.bytes.length < MAX_JOB_LOG_BYTES && !log.bytes.includes("[log truncated at"),
    log.bytes?.length ?? null);
  check("log-final-output", log.hasFinalOutput, "no Final output block");
  const prohibited = (log.bytes?.toString("utf8") ?? "").split("\n").filter((line) => PROHIBITED_LOG_LINE.test(line));
  check("log-no-prohibited-calls", log.bytes && prohibited.length === 0, prohibited.slice(0, 20));

  // The log is best-effort: only the job's own accounting says whether any line or tool call was lost.
  const accounting = value.storedJob.logAccounting ?? null;
  record.logAccounting = accounting;
  check("log-complete",
    accounting && accounting.complete === true && accounting.toolCallsDropped === 0 && accounting.linesDropped === 0 &&
      accounting.toolCallsSeen === accounting.toolCallsLogged,
    accounting ?? "the job record has no log accounting");
  // Only the part the plugin wrote while the job ran: the answer after the "Final output" header is the
  // reviewer's text, and a call record quoted in it must not count.
  const progressLog = (log.bytes?.toString("utf8") ?? "").split(/^\[[^\]\n]+\] Final output$/m)[0];
  const sequences = [...progressLog.matchAll(/^\[[^\]\n]+\] Call record #(\d+) /gm)].map((match) => Number(match[1]));
  check("log-call-records",
    accounting && sequences.length === accounting.toolCallsLogged && sequences.every((number, index) => number === index + 1),
    { recordsInLog: sequences.length, toolCallsLogged: accounting?.toolCallsLogged ?? null });
  return answer;
}

async function main() {
  let options = null;
  let record = null;
  let context = null;
  let answer = null;
  try {
    options = parseOptions(process.argv.slice(2));
    context = preflight(options);
    if (context) {
      const shimCache = prepareShimCache();
      context.shimCache = shimCache;
      const stateEnv = Object.fromEntries([STATE_DIR_ENV, "CODEX_COMPANION_TRUST_PROFILE"]
        .filter((name) => process.env[name] !== undefined)
        .map((name) => [name, process.env[name]]));
      const launchRecord = {
        sessionId: context.sessionId,
        stateEnv,
        // Recorded with the job and, when a cache was made, kept after it: one small file. When none was
        // made, the reason is here and in the printed report; the job then runs with the inherited environment.
        jobEnv: shimCache.file ? { [XCRUN_CACHE_ENV]: shimCache.file } : { [XCRUN_CACHE_ENV]: null, reason: shimCache.reason },
        taskKey: `final-review-${options.head.slice(0, 12)}-${randomUUID()}`,
        cwd: context.cwd,
        base: options.base,
        head: options.head,
        model: options.model,
        effort: options.effort
      };
      // Exclusive create: an earlier record is never overwritten, and a run that did not create
      // the record never writes to it, so a reader of that path cannot take an earlier report for this one's.
      try {
        fs.writeFileSync(options.record, `${JSON.stringify(launchRecord, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        record = launchRecord;
      } catch (error) {
        // No job was launched, so the cache directory made for it is not needed.
        if (shimCache.dir) fs.rmSync(shimCache.dir, { recursive: true, force: true });
        check("record-created", false, `${options.record} could not be created exclusively (${error.code ?? error.message}); nothing was launched. If the file now exists it may be partial (for example after ENOSPC) or from a crashed run: it has no jobId before the launch, and every retry on this path is refused as an earlier record. Inspect it for a running job, then use a new --record path.`);
      }
    }
    if (record) {
      answer = await review(options, context, record);

      const after = inspectSource(context.cwd, options.base);
      check("source-unchanged", after.head === options.head && after.base === options.base && after.changes === "", after);
    }
  } catch (error) {
    check("launcher-completed", false, error instanceof Error ? error.message : String(error));
  }

  const passed = checks.length > 0 && checks.every((entry) => entry.passed);
  const report = {
    verdict: passed ? PASSED : FAILED,
    note: NOTE,
    ...(record ? {
      sessionId: record.sessionId,
      jobId: record.jobId ?? null,
      logFile: record.logFile ?? null,
      base: record.base,
      head: record.head,
      ...(record.threadId ? { threadId: record.threadId } : {}),
      ...(record.turnId ? { turnId: record.turnId } : {}),
      requestedModel: record.model,
      ...(record.reportedModel ? { reportedModel: record.reportedModel } : {}),
      requestedEffort: record.effort,
      ...(record.logAccounting ? { logAccounting: record.logAccounting } : {}),
      // Information, not a check: where the shim cache is, or why none was made.
      jobEnv: record.jobEnv
    } : {}),
    // Whether this run's report is stored at the record path. When it is not, whatever is there is not this run's.
    ...(options ? { record: { path: options.record, written: Boolean(record) } } : {}),
    checks,
    answer
  };
  if (record) {
    try {
      writeRecord(options.record, { ...record, report });
    } catch (error) {
      report.verdict = FAILED;
      report.record.written = false;
      report.checks.push({ name: "record-written", passed: false, detail: `${error.message}. record.written=false means this report is not stored; the launch-time record (jobId, if the launch got that far) is still on disk at ${options.record}.` });
    }
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.verdict === PASSED ? 0 : 1;
}

await main();
