#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
    buildPersistentDelegatedTaskThreadName,
    buildPersistentTaskThreadName,
    DEFAULT_CONTINUE_PROMPT,
    findLatestTaskThread,
    getCodexAuthStatus,
    getCodexAvailability,
    getSessionRuntimeStatus,
    importExternalAgentSession,
    interruptAppServerTurn,
    parseStructuredOutput,
    readNativeTerminalTurn,
    readOutputSchema,
    runAppServerReview,
    runAppServerTurn
  } from "./lib/codex.mjs";
import { resolveClaudeSessionPath } from "./lib/claude-session-transfer.mjs";
import { validatePersistedRole } from "./lib/role-profiles.mjs";
import { resolveSessionId } from "./lib/session-identity.mjs";
import { buildReadOnlySetupDiagnostic } from "./lib/setup-diagnostics.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { binaryAvailable, runCommandChecked } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  admitJob,
  authorizeJobDispatch,
  generateJobId,
  getJob,
  grantWorktree,
  settleUnknownJob,
  requestJobCancel,
  completeJobOperation,
  getConfig,
  listJobs,
  setConfig,
  upsertJob
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderNativeReviewResult,
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderSetupReport,
  renderSetupDiagnosticReport,
  renderStatusReport,
  renderTaskResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--diagnose] [--enable-review-gate|--disable-review-gate] [--json]",
      "  node scripts/codex-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>]",
      "  node scripts/codex-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [focus text]",
      "  node scripts/codex-companion.mjs task [--background] [--write] [--task-key <id>] [--resume-last|--resume|--fresh] [--isolated] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [prompt]",
      "  node scripts/codex-companion.mjs transfer [--source <claude-jsonl>] [--json]",
      "  node scripts/codex-companion.mjs status [job-id] [--all] [--json]",
      "  node scripts/codex-companion.mjs result [job-id] [--json]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--json]",
      "  node scripts/codex-companion.mjs grant-worktree --cwd <path> --session <id> --profile <read-only|workspace-write> --json",
      "  node scripts/codex-companion.mjs reconcile-job --cwd <path> --job-id <id> --json",
      "  node scripts/codex-companion.mjs abandon-unknown --job-id <id> --evidence <description> --confirm-abandon --json"
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

export function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

export function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh, max, ultra.`
    );
  }
  return normalized;
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `!codex login`.");
    nextSteps.push("If browser login is blocked, retry with `!codex login --device-auth` or `!codex login --with-api-key`.");
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "diagnose", "enable-review-gate", "disable-review-gate"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  if (options.diagnose && (options["enable-review-gate"] || options["disable-review-gate"])) {
    throw new Error("Read-only setup diagnostics cannot be combined with review-gate changes.");
  }

  const cwd = resolveCommandCwd(options);
  if (options.diagnose) {
    const report = buildReadOnlySetupDiagnostic(cwd);
    outputResult(options.json ? report : renderSetupDiagnosticReport(report), options.json);
    return;
  }

  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex:review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `/codex:review` target is not supported by the built-in reviewer. Retry with `/codex:adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentClaudeSessionId() {
  return resolveSessionId();
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        job.requestId == null &&
        !job.roleProfile &&
        ["completed", "failed", "cancelled", "interrupted"].includes(job.status)
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex:status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  const knownDelegatedThreads = visibleJobs
    .filter((job) => (job.requestId != null || job.roleProfile) && job.threadId)
    .map((job) => job.threadId);
  return findLatestTaskThread(workspaceRoot, { excludeThreadIds: knownDelegatedThreads });
}

function verifyJobDispatch(workspaceRoot, { jobId, ownerContext }) {
  const { authorized, reason } = authorizeJobDispatch(workspaceRoot, jobId, ownerContext);
  if (authorized) return;
  if (reason === "cancel-requested") {
    throw Object.assign(new Error("Cancelled before native turn start."), { executionCancelled: true });
  }
  throw new Error("The current job owner or worktree grant no longer permits native execution.");
}

async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      durable: true,
      beforeTurnStart: () => verifyJobDispatch(request.cwd, request),
      onProgress: request.onProgress
    });
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      terminalStatus: result.terminalStatus ?? result.turn?.status ?? null,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary: firstMeaningfulLine(result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    effort: request.effort,
    sandbox: "read-only",
    durable: true,
    expectedWorkspace: context.repoRoot,
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    beforeTurnStart: () => verifyJobDispatch(context.repoRoot, request),
    onProgress: request.onProgress
  });
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: result.error?.message ?? result.stderr
  });
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    terminalStatus: result.terminalStatus ?? result.turn?.status ?? null,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary: parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}


async function executeTaskRun(request) {
  validatePersistedRole(request.jobRecord, request);
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureCodexAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast
  });

  let resumeThreadId = request.resumeThreadId ?? null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  if (request.delegated) {
    if (request.cwd !== workspaceRoot) {
      throw new Error("The admitted worktree has changed.");
    }
    const head = runCommandChecked("git", ["rev-parse", "--verify", "HEAD"], { cwd: workspaceRoot, shell: false }).stdout.trim();
    if (head !== request.sourceCut?.head) {
      throw new Error("The admitted Git HEAD has changed. Inspect the worktree and submit a new request if needed.");
    }
  }

  const result = await runAppServerTurn(workspaceRoot, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    isolated: Boolean(request.isolated),
    developerInstructions: request.developerInstructions,
    sandbox: request.write ? "workspace-write" : "read-only",
    onProgress: request.onProgress,
    persistThread: true,
    durable: true,
    requireBroker: Boolean(request.delegated),
    expectedWorkspace: workspaceRoot,
    beforeTurnStart: () => verifyJobDispatch(workspaceRoot, request),
    threadName: resumeThreadId ? null : request.delegated
      ? buildPersistentDelegatedTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
      : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.error?.message ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    terminalStatus: result.turn?.status ?? null,
    usage: result.usage ?? null,
    nativeSelection: result.nativeSelection ?? null,
    ...(result.isolation ? { isolation: result.isolation } : {}),
    rawOutput,
    outputCapture: result.finalOutputObserved && result.threadId && result.turnId
      ? { source: "app-server-final-answer-item", threadId: result.threadId, turnId: result.turnId, complete: true }
      : null,
    touchedFiles: result.touchedFiles,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    terminalStatus: result.turn?.status ?? null,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered,
    summary: request.delegated ? taskMetadata.title : firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write)
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous Claude turn"
    };
  }

  const title = resumeLast ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /codex:status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write
  });
}

function createTrackedProgress(job, { logFile, stderr, ownerContext }) {
  return createProgressReporter({
    stderr,
    logFile,
    onEvent: createJobProgressUpdater(job.workspaceRoot, job.id, { ownerContext })
  });
}

function buildTaskJob(workspaceRoot, taskMetadata, write) {
  return createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write
  });
}

function buildTaskRequest({ cwd, model, effort, prompt, write, resumeLast, isolated, jobId }) {
  return {
    cwd,
    model,
    effort,
    prompt,
    write,
    resumeLast,
    ...(isolated ? { isolated } : {}),
    jobId
  };
}

function renderTransferResult(payload) {
  const lines = [
    "Transferred the Claude session into a Codex thread with visible turn history.",
    `Codex session ID: ${payload.threadId}`,
    `Resume in Codex: ${payload.resumeCommand}`
  ];
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  const sourcePath = resolveClaudeSessionPath(cwd, {
    source: options.source
  });
  const result = await importExternalAgentSession(cwd, { sourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl")
  };

  return {
    payload,
    rendered: renderTransferResult(payload)
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  upsertJob(job.workspaceRoot, { ...job, status: "queued", phase: "queued" });
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  const execution = await runTrackedJob(job, (ownerContext) => {
    const progress = createTrackedProgress(job, { logFile, stderr: !options.json, ownerContext });
    return runner(progress, ownerContext);
  }, { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function launchAdmittedTask(job) {
  // Admission is durable before spawning. A lost spawn reply never causes a replay.
  const cwd = job.workspaceRoot;
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", job.id], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.on("error", () => {
    process.stderr.write("The Codex job worker could not be launched. Inspect the existing job ID.\n");
  });
  child.unref();
}

function enqueueBackgroundTask(job, request) {
  const queuedRecord = { ...job, status: "queued", phase: "queued", request };
  upsertJob(job.workspaceRoot, queuedRecord);
  const logFile = createJobLogFile(job.workspaceRoot, job.id, job.title);
  appendLogLine(logFile, "Queued for background execution.");
  launchAdmittedTask(queuedRecord);

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

export function enqueueDelegatedTask(input) {
  const write = input.permissionProfile === "workspace-write";
  const title = input.resumeThreadId ? "Codex Delegated Resume" : "Codex Delegation";
  const job = {
    ...buildTaskJob(input.worktreeRoot, { title, summary: title }, write),
    sessionId: input.ownerSessionId,
    sourceCut: input.sourceCut,
    resumeFromJobId: input.resumeFromJobId ?? null,
    permissionProfile: input.permissionProfile,
    ...(input.roleProfile ? { roleProfile: input.roleProfile } : {})
  };
  const request = {
    cwd: input.worktreeRoot,
    prompt: input.prompt,
    write,
    resumeThreadId: input.resumeThreadId ?? null,
    delegated: true,
    ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
    ...(input.selection ? { selection: input.selection } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {})
  };
  const admission = admitJob(input.worktreeRoot, {
    requestId: input.requestId,
    repositoryId: input.repositoryId,
    worktreeId: input.worktreeId,
    grantGeneration: input.grantGeneration,
    worktreeRoot: input.worktreeRoot,
    taskKey: input.taskKey,
    role: input.role,
    ownerSessionId: input.ownerSessionId,
    ownerSessionGeneration: input.ownerSessionGeneration,
    job,
    request,
    ...(input.prepare ? { prepare: () => {
      const resolved = input.prepare();
      return {
        role: input.role,
        job: resolved.roleProfile ? { roleProfile: resolved.roleProfile } : {},
        request: {
          ...(resolved.instructions ? { developerInstructions: resolved.instructions } : {}),
          ...(resolved.selection ? { selection: resolved.selection } : {}),
          ...(resolved.model !== undefined ? { model: resolved.model } : {}),
          ...(resolved.effort !== undefined ? { effort: resolved.effort } : {})
        }
      };
    } } : {}),
    ...(input.fingerprintRequest ? { fingerprintRequest: input.fingerprintRequest } : {})
  });
  if (admission.created) {
    launchAdmittedTask(admission.job);
  }
  return admission;
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "effort", "cwd"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const effort = normalizeReasoningEffort(options.effort);
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  // The built-in reviewer's `review/start` request has no effort field.
  if (config.rejectEffort && effort) {
    throw new Error("`review` cannot set a reasoning effort. Use `adversarial-review --effort <level>` instead.");
  }
  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  await runForegroundCommand(
    job,
    (progress, ownerContext) =>
      executeReviewRun({
        cwd,
        jobId: job.id,
        ownerContext,
        base: options.base,
        scope: options.scope,
        model: options.model,
        effort,
        focusText,
        reviewName: config.reviewName,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest,
    rejectEffort: true
  });
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file", "task-key"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "isolated"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  const prompt = readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const write = Boolean(options.write);
  const isolated = Boolean(options.isolated);
  // A resumed thread keeps the tools it started with.
  if (isolated && resumeLast) {
    throw new Error("`--isolated` starts a new thread; it cannot be combined with --resume/--resume-last.");
  }
  const taskKey = options["task-key"] ?? null;
  if (taskKey !== null && !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(taskKey)) {
    throw new Error("Provide a valid task key.");
  }
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast
  });

  if (options.background) {
    ensureCodexAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);

    const job = { ...buildTaskJob(workspaceRoot, taskMetadata, write), taskKey };
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      prompt,
      write,
      resumeLast,
      isolated,
      jobId: job.id
    });
    const { payload } = enqueueBackgroundTask(job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  const job = { ...buildTaskJob(workspaceRoot, taskMetadata, write), taskKey };
  await runForegroundCommand(
    job,
    (progress, ownerContext) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        resumeLast,
        isolated,
        jobId: job.id,
        ownerContext,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source
  });
  outputCommandResult(payload, rendered, options.json);
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const job = { ...storedJob, workspaceRoot };
  const logFile = job.logFile ?? createJobLogFile(workspaceRoot, job.id, job.title);
  await runTrackedJob(job, (ownerContext) => executeTaskRun({
    ...request,
    jobId: job.id,
    jobRecord: job,
    ownerContext,
    sourceCut: job.sourceCut,
    onProgress: createTrackedProgress(job, { logFile, ownerContext })
  }), { logFile });
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

export async function cancelExactJob(workspaceRoot, jobId, operationId) {
  const intent = requestJobCancel(workspaceRoot, jobId, operationId);
  if (!intent.started || intent.queued) {
    return { job: intent.job, interrupt: null, operationOutcome: intent.operation?.outcome ?? null };
  }

  const { threadId, turnId } = intent.job;
  const interrupt = await interruptAppServerTurn(workspaceRoot, {
    threadId, turnId, durable: intent.job.durable,
    expectedWorkspace: intent.job.durable ? workspaceRoot : null
  });
  const operationOutcome = interrupt.interrupted ? "accepted" : interrupt.attempted ? "unknown" : "not-attempted";
  completeJobOperation(workspaceRoot, jobId, operationId, operationOutcome);
  return { job: getJob(workspaceRoot, jobId), interrupt, operationOutcome };
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const result = await cancelExactJob(workspaceRoot, job.id, randomUUID());
  const payload = {
    jobId: job.id,
    status: result.job.status,
    title: job.title,
    turnInterruptAttempted: result.interrupt?.attempted ?? false,
    interruptOutcome: result.operationOutcome,
    turnInterrupted: result.interrupt?.interrupted ?? false
  };
  const rendered = result.job.status === "cancelled"
    ? renderCancelReport(result.job)
    : `Cancel requested for ${job.id}. Check /codex:status ${job.id} for the native outcome.\n`;
  outputCommandResult(payload, rendered, options.json);
}

function handleGrantWorktree(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "session", "profile"], booleanOptions: ["json"]
  });
  const sessionId = options.session;
  if (!options.cwd || typeof sessionId !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(sessionId) ||
      !["read-only", "workspace-write"].includes(options.profile)) {
    throw new Error("Use --cwd, --session and --profile read-only|workspace-write to grant a worktree.");
  }
  const cwd = fs.realpathSync(resolveCommandCwd(options));
  if (fs.realpathSync(ensureGitRepository(cwd)) !== cwd) {
    throw new Error("Grant the exact Git worktree root.");
  }
  const grant = grantWorktree(cwd, sessionId, options.profile);
  outputResult(options.json ? grant : `Granted ${options.profile} for ${cwd} to session ${sessionId}.\n`, options.json);
}

export async function reconcileExactJob(workspaceRoot, jobId, checkAuthority) {
  const job = getJob(workspaceRoot, jobId);
  if (!job) throw new Error("Job unavailable in this worktree incarnation.");
  if (job.status !== "unknown") return job;

  let proof;
  if (job.threadId && job.turnId) {
    proof = await readNativeTerminalTurn(workspaceRoot, { threadId: job.threadId, turnId: job.turnId });
  } else if (!job.ownerId && job.ownerGeneration === 0) {
    proof = { disposition: "not-dispatched" };
  }
  if (!proof) return job;
  checkAuthority?.();
  const resolution = settleUnknownJob(workspaceRoot, jobId, proof);
  return resolution.job ?? job;
}

async function handleReconcileJob(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"], booleanOptions: ["json"]
  });
  if (!options["job-id"]) throw new Error("Provide an exact --job-id.");
  const job = await reconcileExactJob(resolveCommandWorkspace(options), options["job-id"]);
  const view = { jobId: job.id, status: job.status, threadId: job.threadId ?? null, turnId: job.turnId ?? null };
  outputResult(options.json ? view : `${job.id}: ${job.status}\n`, options.json);
}

function handleAbandonUnknown(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["job-id", "evidence"], booleanOptions: ["confirm-abandon", "json"]
  });
  if (!options["job-id"] || !options["confirm-abandon"] || !options.evidence?.trim() ||
      options.evidence.length > 1000) {
    throw new Error("Specify an exact --job-id, concise --evidence, and --confirm-abandon after checking for surviving work.");
  }
  const settled = settleUnknownJob(null, options["job-id"], {
    disposition: "abandoned", evidence: options.evidence.trim(), confirmAbandon: true
  });
  if (!settled.settled) throw new Error("No matching unknown job was available for abandonment.");
  outputResult(options.json ? settled : `Recorded operator abandonment for ${options["job-id"]}. Inspect status for the retained outcome.\n`, options.json);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "grant-worktree":
      handleGrantWorktree(argv);
      break;
    case "reconcile-job":
      await handleReconcileJob(argv);
      break;
    case "abandon-unknown":
      handleAbandonUnknown(argv);
      break;
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "transfer":
      await handleTransfer(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
