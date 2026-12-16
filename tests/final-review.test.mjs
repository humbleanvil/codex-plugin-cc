import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, fakeCodexStatePath, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run, writeExecutable } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "final-review.mjs");

function setup(behavior = "review-ok") {
  const repo = fs.realpathSync(makeTempDir());
  const binDir = makeTempDir();
  const outside = makeTempDir();
  // The launcher's per-job directories go under its own temporary directory, not the shared one.
  const scratch = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  const commit = (message) => {
    assert.equal(run("git", ["commit", "--allow-empty", "-m", message], { cwd: repo }).status, 0);
    return run("git", ["rev-parse", "HEAD"], { cwd: repo }).stdout.trim();
  };
  const base = commit("base");
  // The reviewed head changes a file, so a full review of base..head reads a non-empty diff.
  fs.writeFileSync(path.join(repo, "head.txt"), "head\n");
  assert.equal(run("git", ["add", "head.txt"], { cwd: repo }).status, 0);
  const head = commit("head");
  const promptFile = path.join(outside, "prompt.md");
  fs.writeFileSync(promptFile, "Give the final review.\n");
  const record = path.join(outside, "record.json");
  const env = { ...buildEnv(binDir), CLAUDE_CODE_SESSION_ID: "session-final", TMPDIR: scratch };
  const args = ["--cwd", repo, "--base", base, "--head", head, "--prompt-file", promptFile, "--record", record];
  const turns = () => {
    const state = fakeCodexStatePath(binDir, repo);
    return fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")).turnStartCount ?? 0 : 0;
  };
  const nativeTurn = () => JSON.parse(fs.readFileSync(fakeCodexStatePath(binDir, repo), "utf8")).lastTurnStart;
  return { repo, binDir, scratch, outside, record, env, args, turns, nativeTurn, commit, base, head, promptFile };
}

// The checks of a passed run, in order. A re-check adds its two after "prompt-file".
const FULL_RUN_CHECKS = [
  "state-dir-unset-or-absolute", "credit-route", "session-id", "cwd-is-worktree-root", "worktree-clean",
  "head-matches", "base-resolves", "prompt-file", "record-path", "launch-resolved", "finished-before-deadline",
  "result-read", "job-thread-turn-ids", "stored-session-id", "stored-task-key", "request-matches-launch",
  "request-is-credit-route", "write-false", "resume-last-false", "reported-model", "sandbox-read-only",
  "job-completed", "turn-completed", "complete-answer", "isolation-mcp-disabled", "no-touched-files",
  "log-present", "log-below-cap", "log-final-output", "log-no-prohibited-calls", "log-complete",
  "log-call-records", "source-unchanged"
];
const RECHECK_RUN_CHECKS = [
  ...FULL_RUN_CHECKS.slice(0, FULL_RUN_CHECKS.indexOf("prompt-file") + 1),
  "recheck-reference", "prompt-names-reference-head",
  ...FULL_RUN_CHECKS.slice(FULL_RUN_CHECKS.indexOf("prompt-file") + 1)
];

function headOf(cwd) {
  return run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
}

// A full review at the fixture's head, then one commit after it.
function fullThenFix(behavior) {
  const fixture = setup(behavior);
  const full = review(fixture);
  const fixHead = fixture.commit("fix");
  return { fixture, full, fixHead };
}

let recheckRuns = 0;

// A re-check run with a new record and prompt file. The prompt names the reference head by default.
function recheck(fixture, {
  reference = fixture.record, refHead = fixture.head, cwd = fixture.repo, head = headOf(cwd), base = fixture.base,
  prompt = `Re-check the fix since ${refHead}.\n`, extra = [], script = SCRIPT
} = {}) {
  recheckRuns += 1;
  const record = path.join(fixture.outside, `recheck-${recheckRuns}.json`);
  const promptFile = path.join(fixture.outside, `recheck-${recheckRuns}.md`);
  fs.writeFileSync(promptFile, prompt);
  const args = ["--cwd", cwd, "--base", base, "--head", head, "--prompt-file", promptFile, "--record", record,
    "--recheck-of-record", reference, ...extra];
  return { ...review(fixture, { script, args }), record, promptFile };
}

// Rewrites a record in place, at the same path.
function editRecord(file, mutate) {
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  mutate(value);
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function detailOf(report, name) {
  return report.checks.find((entry) => entry.name === name)?.detail;
}

// A refused re-check: exactly these checks failed, nothing was dispatched and no record was written.
function assertRefused(fixture, result, failed, turnsBefore) {
  assert.equal(result.status, 1);
  assert.equal(result.report.verdict, "NOT CREDITED");
  assert.deepEqual(result.failed, failed);
  // An option the parser refuses leaves no options, so the report has no record field (as in 1.4.2).
  if (failed[0] === "launcher-completed") assert.equal(result.report.record, undefined);
  else assert.deepEqual(result.report.record, { path: result.record, written: false });
  assert.equal(fs.existsSync(result.record), false);
  assert.equal(fixture.turns(), turnsBefore);
}

function review(fixture, { script = SCRIPT, env = fixture.env, args = fixture.args } = {}) {
  const result = run("node", [script, ...args], { cwd: fixture.outside, env });
  const report = JSON.parse(result.stdout);
  const failed = report.checks.filter((entry) => !entry.passed).map((entry) => entry.name);
  return { status: result.status, report, failed };
}

// Copies the plugin and puts a stand-in in front of the companion, to control the launch reply.
function scriptWithCompanion(taskBody, resultBody = "") {
  const plugin = path.join(makeTempDir(), "codex");
  fs.cpSync(PLUGIN_ROOT, plugin, { recursive: true });
  const scripts = path.join(plugin, "scripts");
  fs.renameSync(path.join(scripts, "codex-companion.mjs"), path.join(scripts, "companion-real.mjs"));
  fs.writeFileSync(path.join(scripts, "codex-companion.mjs"), `
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const real = fileURLToPath(new URL("./companion-real.mjs", import.meta.url));
const args = process.argv.slice(2);
const run = (stdio) => spawnSync(process.execPath, [real, ...args], { stdio }).status ?? 1;
if (args[0] === "task") { ${taskBody} }
if (args[0] === "result" && ${JSON.stringify(Boolean(resultBody))}) {
  const out = spawnSync(process.execPath, [real, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const value = JSON.parse(out.stdout);
  ${resultBody}
  process.stdout.write(JSON.stringify(value));
  process.exit(out.status ?? 1);
}
process.exitCode = run("inherit");
`);
  return path.join(scripts, "final-review.mjs");
}

test("a clean read-only isolated review passes the mechanical checks", () => {
  const fixture = setup();
  const { status, report, failed } = review(fixture);

  assert.deepEqual(failed, []);
  assert.equal(status, 0);
  assert.equal(report.verdict, "MECHANICAL CHECKS PASSED");
  assert.match(report.answer, /Handled the requested task/);
  assert.doesNotMatch(JSON.stringify({ ...report, answer: null }).replaceAll("NOT CREDITED", ""), /CREDITED/);
  const record = JSON.parse(fs.readFileSync(fixture.record, "utf8"));
  assert.equal(record.sessionId, "session-final");
  assert.equal(record.stateEnv.CODEX_COMPANION_STATE_DIR, fixture.env.CODEX_COMPANION_STATE_DIR);
  assert.equal(record.jobId, report.jobId);
  assert.ok(record.logFile);
  assert.deepEqual(record.report, report);
  // A default run is a full review: the same checks in the same order as 1.4.2, plus the mode field only.
  assert.deepEqual(report.checks.map((entry) => entry.name), FULL_RUN_CHECKS);
  assert.equal(report.requestedEffort, "high");
  assert.equal(report.mode, "full");
  assert.equal(record.mode, "full");
  assert.equal(record.effort, "high");
  assert.equal(Object.hasOwn(report, "reference"), false);
  assert.equal(Object.hasOwn(record, "reference"), false);
  assert.equal(fixture.turns(), 1);
});

test("a subagent call in the job log is not credited", () => {
  const { status, report, failed } = review(setup("with-subagent"));

  assert.equal(status, 1);
  assert.equal(report.verdict, "NOT CREDITED");
  assert.deepEqual(failed, ["log-no-prohibited-calls"]);
});

test("a web search in the job log is not credited", () => {
  const { status, report, failed } = review(setup("with-web-search"));

  assert.equal(status, 1);
  assert.equal(report.verdict, "NOT CREDITED");
  assert.deepEqual(failed, ["log-no-prohibited-calls"]);
  const check = report.checks.find((entry) => entry.name === "log-no-prohibited-calls");
  assert.match(JSON.stringify(check.detail), /Searching: current codex release notes/);
});

test("a web search with an empty query is still not credited", () => {
  // The companion trims the log line, so the search is logged as "Searching:" with nothing after it.
  const { status, report, failed } = review(setup("with-empty-web-search"));

  assert.equal(status, 1);
  assert.equal(report.verdict, "NOT CREDITED");
  assert.deepEqual(failed, ["log-no-prohibited-calls"]);
  const check = report.checks.find((entry) => entry.name === "log-no-prohibited-calls");
  assert.ok(check.detail.some((line) => /\] Searching:$/.test(line)), JSON.stringify(check.detail));
});

test("the report and the record carry the thread, turn and served model ids of the job", () => {
  const fixture = setup();
  const { report, failed } = review(fixture);

  assert.deepEqual(failed, []);
  const native = fixture.nativeTurn();
  assert.ok(native.threadId && native.turnId);
  assert.equal(report.threadId, native.threadId);
  assert.equal(report.turnId, native.turnId);
  assert.equal(report.reportedModel, "gpt-6.2-sol");
  assert.equal(report.requestedModel, "gpt-6.2-sol");
  const record = JSON.parse(fs.readFileSync(fixture.record, "utf8"));
  assert.equal(record.threadId, native.threadId);
  assert.equal(record.turnId, native.turnId);
  assert.equal(record.reportedModel, "gpt-6.2-sol");
});

test("a failed isolated launch is not credited", () => {
  const fixture = setup("mcp-stays-enabled");
  const { status, report, failed } = review(fixture);

  assert.equal(status, 1);
  assert.equal(report.verdict, "NOT CREDITED");
  assert.ok(failed.includes("job-completed"));
  assert.ok(failed.includes("isolation-mcp-disabled"));
  assert.equal(fixture.turns(), 0);
});

test("preflight failures stop before any launch", () => {
  const fixture = setup();
  fs.writeFileSync(path.join(fixture.repo, "untracked.txt"), "x\n");
  const env = { ...fixture.env, CODEX_COMPANION_SESSION_ID: "another", CODEX_COMPANION_STATE_DIR: "relative" };
  const { status, failed } = review(fixture, { env });

  assert.equal(status, 1);
  assert.deepEqual(failed, ["state-dir-unset-or-absolute", "session-id", "worktree-clean"]);
  assert.equal(fixture.turns(), 0);
  assert.equal(fs.existsSync(fixture.record), false);
});

test("a lost launch reply is recovered from the one matching job", () => {
  const fixture = setup();
  const script = scriptWithCompanion("run(\"ignore\"); process.exit(1);");
  const { status, report, failed } = review(fixture, { script });

  assert.deepEqual(failed, []);
  assert.equal(status, 0);
  const record = JSON.parse(fs.readFileSync(fixture.record, "utf8"));
  assert.equal(record.launchReply, "lost");
  assert.equal(record.jobId, report.jobId);
  assert.equal(fixture.turns(), 1);
});

test("a launch with no matching job stays unresolved and is not retried", () => {
  const fixture = setup();
  const { status, failed } = review(fixture, { script: scriptWithCompanion("process.exit(1);") });

  assert.equal(status, 1);
  assert.deepEqual(failed, ["launch-resolved"]);
  assert.equal(fixture.turns(), 0);
});

// The shim cache lives only on macOS, where Apple's developer-tools shim exists.
const SHIM_TEST = { skip: process.platform !== "darwin" || !fs.existsSync("/usr/bin/git") };

function appServerEnv(fixture) {
  const state = fakeCodexStatePath(fixture.binDir, fixture.repo);
  return JSON.parse(fs.readFileSync(state, "utf8")).appServerEnv;
}

test("the job starts with a warmed per-job shim cache that is recorded", SHIM_TEST, () => {
  const fixture = setup();
  const { status, report, failed } = review(fixture);

  assert.deepEqual(failed, []);
  assert.equal(status, 0);
  const record = JSON.parse(fs.readFileSync(fixture.record, "utf8"));
  const cache = record.jobEnv.xcrun_db;
  assert.ok(path.isAbsolute(cache));
  assert.ok(fs.statSync(cache).size > 0, "the cache was warmed before the launch");
  assert.ok(path.relative(fixture.repo, cache).startsWith(".."), "the cache is outside the worktree");
  assert.deepEqual(appServerEnv(fixture), { xcrun_db: cache });
  assert.deepEqual(report.jobEnv, { xcrun_db: cache }, "the printed report names the cache");
  assert.deepEqual(record.report.jobEnv, report.jobEnv);
});

test("a hostile inherited shim environment is replaced for the job", SHIM_TEST, () => {
  const fixture = setup();
  const hostile = path.join(fixture.outside, "hostile_db");
  const env = { ...fixture.env, xcrun_db: hostile, xcrun_nocache: "1" };
  const { status, failed } = review(fixture, { env });

  assert.deepEqual(failed, []);
  assert.equal(status, 0);
  const cache = JSON.parse(fs.readFileSync(fixture.record, "utf8")).jobEnv.xcrun_db;
  assert.notEqual(cache, hostile);
  assert.deepEqual(appServerEnv(fixture), { xcrun_db: cache });
});

test("each review gets its own cache directory", SHIM_TEST, () => {
  const first = setup();
  const second = setup();
  second.env.TMPDIR = first.scratch;
  const caches = [first, second].map((fixture) => {
    review(fixture);
    return JSON.parse(fs.readFileSync(fixture.record, "utf8")).jobEnv.xcrun_db;
  });

  assert.notEqual(caches[0], caches[1]);
  assert.equal(path.dirname(path.dirname(caches[0])), path.dirname(path.dirname(caches[1])));
  assert.equal(path.basename(caches[0]), "xcrun_db");
});

test("a failed preflight creates no cache directory and starts no job", SHIM_TEST, () => {
  const fixture = setup();
  fs.writeFileSync(path.join(fixture.repo, "untracked.txt"), "x\n");
  const { status } = review(fixture);

  assert.equal(status, 1);
  assert.deepEqual(fs.readdirSync(fixture.scratch).filter((name) => name.startsWith("final-review-xcrun-")), []);
  assert.equal(fixture.turns(), 0);
});

// A real warm-up failure, with no seam in the launcher: the shim refuses a missing DEVELOPER_DIR. The
// launcher's own git calls go through a stand-in that clears it, so only the warm-up is affected.
function failingWarmUp() {
  const fixture = setup();
  writeExecutable(path.join(fixture.binDir, "git"), "#!/bin/sh\nunset DEVELOPER_DIR\nexec /usr/bin/git \"$@\"\n");
  const hostile = path.join(fixture.outside, "hostile_db");
  fixture.env = { ...fixture.env, DEVELOPER_DIR: path.join(fixture.outside, "no-developer-dir"), xcrun_db: hostile };
  return { fixture, hostile };
}

test("a failed warm-up is disclosed, leaves no directory and does not stop the job", SHIM_TEST, () => {
  const { fixture, hostile } = failingWarmUp();
  const { status, report, failed } = review(fixture);

  assert.deepEqual(failed, []);
  assert.equal(status, 0);
  assert.equal(report.jobEnv.xcrun_db, null);
  assert.match(report.jobEnv.reason, /^the warm-up ended with status \d+: .*DEVELOPER_DIR/);
  const record = JSON.parse(fs.readFileSync(fixture.record, "utf8"));
  assert.deepEqual(record.jobEnv, report.jobEnv);
  assert.deepEqual(fs.readdirSync(fixture.scratch).filter((name) => name.startsWith("final-review-xcrun-")), []);
  assert.equal(fixture.turns(), 1);
  // With no cache made, the environment is passed on as it came.
  assert.deepEqual(appServerEnv(fixture), { xcrun_db: hostile });
});

test("a cache directory that cannot be created is disclosed and the job still starts", SHIM_TEST, () => {
  const { fixture } = failingWarmUp();
  fixture.env = { ...fixture.env, TMPDIR: path.join(fixture.outside, "missing-tmp") };
  const { report } = review(fixture);

  assert.match(report.jobEnv.reason, /^could not create the cache directory: /);
  assert.equal(report.jobEnv.xcrun_db, null);
  assert.equal(report.checks.find((entry) => entry.name === "launch-resolved")?.passed ?? true, true);
});

test("the report always says where the shim cache is or why there is none", () => {
  const fixture = setup();
  const { report } = review(fixture);

  if (process.platform === "darwin") {
    assert.match(report.jobEnv.xcrun_db, /final-review-xcrun-[^/]+\/xcrun_db$/);
  } else {
    assert.deepEqual(report.jobEnv, { xcrun_db: null, reason: `not macOS (${process.platform})` });
  }
});

test("an existing record is refused, left untouched and not mistaken for this run's report", () => {
  const fixture = setup();
  const earlier = `${JSON.stringify({ jobId: "earlier-job", report: { verdict: "MECHANICAL CHECKS PASSED" } }, null, 2)}\n`;
  fs.writeFileSync(fixture.record, earlier);
  const { status, report, failed } = review(fixture);

  assert.equal(status, 1);
  assert.equal(report.verdict, "NOT CREDITED");
  assert.deepEqual(failed, ["record-path"]);
  assert.match(JSON.stringify(report.checks.find((entry) => entry.name === "record-path").detail), /earlier record/);
  assert.deepEqual(report.record, { path: fixture.record, written: false });
  assert.equal(report.jobId, undefined);
  assert.equal(fs.readFileSync(fixture.record, "utf8"), earlier);
  assert.equal(fixture.turns(), 0);
});

test("a dangling link at the record path is refused, not replaced", () => {
  const fixture = setup();
  // A dangling link passes an existence check, so only the entry itself shows that the path is taken.
  fs.symlinkSync(path.join(fixture.outside, "nowhere.json"), fixture.record);
  const { status, report, failed } = review(fixture);

  assert.equal(status, 1);
  assert.equal(report.verdict, "NOT CREDITED");
  assert.deepEqual(failed, ["record-path"]);
  assert.equal(report.record.written, false);
  assert.equal(fs.lstatSync(fixture.record).isSymbolicLink(), true);
  assert.equal(fixture.turns(), 0);
});

test("a record that cannot be created stops the launch and names that one failure", { skip: process.getuid?.() === 0 }, (t) => {
  const fixture = setup();
  const sealed = path.join(fixture.outside, "sealed");
  fs.mkdirSync(sealed);
  fs.chmodSync(sealed, 0o500);
  t.after(() => fs.chmodSync(sealed, 0o700));
  const args = fixture.args.map((value) => value === fixture.record ? path.join(sealed, "record.json") : value);
  const { status, report, failed } = review(fixture, { args });

  assert.equal(status, 1);
  assert.deepEqual(failed, ["record-created"]);
  assert.match(JSON.stringify(report.checks.find((entry) => entry.name === "record-created").detail), /Inspect it for a running job, then use a new --record path/);
  assert.equal(report.record.written, false);
  assert.equal(fixture.turns(), 0);
  assert.deepEqual(fs.readdirSync(fixture.scratch).filter((name) => name.startsWith("final-review-xcrun-")), [],
    "the cache directory made for the refused launch is removed");
});

for (const [label, extra] of [
  ["model", ["--model", "gpt-5.4-mini"]],
  ["model in --name=value form", ["--model=gpt-5.4-mini"]],
  ["model spelled in another case", ["--model", "GPT-6.2-Sol"]],
  ["model with a trailing space", ["--model=gpt-6.2-sol "]],
  ["effort spelled in another case", ["--effort", "High"]],
  ["effort with a leading space", ["--effort", " high"]],
  ["empty effort", ["--effort="]],
  ["effort", ["--effort", "low"]],
  ["model and effort", ["--model", "gpt-6.2-sol", "--effort", "medium"]]
]) {
  test(`a non-credit ${label} is refused before anything is dispatched`, () => {
    const fixture = setup();
    const { status, report, failed } = review(fixture, { args: [...fixture.args, ...extra] });

    assert.equal(status, 1);
    assert.equal(report.verdict, "NOT CREDITED");
    assert.deepEqual(failed, ["credit-route"]);
    assert.equal(fixture.turns(), 0);
    assert.equal(fs.existsSync(fixture.record), false);
  });
}

test("the credited model and effort may be given in --name=value form", () => {
  const fixture = setup();
  const { status, failed } = review(fixture, { args: [...fixture.args, "--model=gpt-6.2-sol", "--effort=high"] });

  assert.deepEqual(failed, []);
  assert.equal(status, 0);
});

test("the credited model and effort may be given explicitly", () => {
  const fixture = setup();
  const { status, failed } = review(fixture, { args: [...fixture.args, "--model", "gpt-6.2-sol", "--effort", "high"] });

  assert.deepEqual(failed, []);
  assert.equal(status, 0);
});

test("a review's shell commands are recorded in full and the job's log accounting is complete", () => {
  const fixture = setup("with-commands");
  const { status, report, failed } = review(fixture);

  assert.deepEqual(failed, []);
  assert.equal(status, 0);
  assert.equal(report.logAccounting.toolCallsSeen, 2);
  assert.equal(report.logAccounting.toolCallsLogged, 2);
  assert.equal(report.logAccounting.complete, true);
  const log = fs.readFileSync(report.logFile, "utf8");
  const records = log.split("\n").filter((line) => line.includes("Call record #"));
  assert.equal(records.length, 2);
  assert.match(records[0], /Call record #1 commandExecution item="cmd_short_[^"]+" bytes=18 sha256=[a-f0-9]{64} shown=18 text="git status --short"$/);
  assert.match(records[1], /Call record #2 commandExecution item="cmd_long_[^"]+" bytes=\d{4} sha256=[a-f0-9]{64} shown=2048 text=/);
});

test("a job whose log lost a tool call is not credited, even if the rest of the log looks clean", () => {
  const fixture = setup("with-commands");
  const script = scriptWithCompanion("", `
    value.storedJob.logAccounting = { ...value.storedJob.logAccounting, toolCallsSeen: 3, toolCallsDropped: 1, complete: false };
  `);
  const { status, report, failed } = review(fixture, { script });

  assert.equal(status, 1);
  assert.equal(report.verdict, "NOT CREDITED");
  assert.deepEqual(failed, ["log-complete"]);
});

test("a job record with no log accounting is not credited", () => {
  const fixture = setup("with-commands");
  const script = scriptWithCompanion("", "delete value.storedJob.logAccounting;");
  const { status, failed } = review(fixture, { script });

  assert.equal(status, 1);
  assert.deepEqual(failed, ["log-complete", "log-call-records"]);
});

test("accounting that disagrees with the call records in the log is not credited", () => {
  const fixture = setup("with-commands");
  const script = scriptWithCompanion("", `
    value.storedJob.logAccounting = { ...value.storedJob.logAccounting, toolCallsSeen: 5, toolCallsLogged: 5 };
  `);
  const { status, failed } = review(fixture, { script });

  assert.equal(status, 1);
  assert.deepEqual(failed, ["log-call-records"]);
});

test("a call record quoted in the reviewer's answer is not counted as one the plugin wrote", () => {
  const fixture = setup("with-commands-quoting-record");
  const { status, report, failed } = review(fixture);

  assert.match(report.answer, /Call record #9 commandExecution item=quoted/);
  assert.deepEqual(failed, []);
  assert.equal(status, 0);
  assert.equal(report.logAccounting.toolCallsLogged, 2);
});

// Re-check mode (1.4.3): medium effort, credited only against a verified full-review record.

test("a medium re-check with a verified full-review record passes and records its reference", () => {
  const { fixture, full, fixHead } = fullThenFix();
  assert.deepEqual(full.failed, []);
  const referenceBytes = fs.readFileSync(fixture.record);
  const result = recheck(fixture, { extra: ["--effort", "medium"] });

  assert.deepEqual(result.failed, []);
  assert.equal(result.status, 0);
  assert.equal(result.report.verdict, "MECHANICAL CHECKS PASSED");
  assert.deepEqual(result.report.checks.map((entry) => entry.name), RECHECK_RUN_CHECKS);
  assert.equal(result.report.mode, "recheck");
  assert.equal(result.report.requestedEffort, "medium");
  assert.equal(result.report.head, fixHead);
  const expected = {
    path: fixture.record,
    sha256: crypto.createHash("sha256").update(referenceBytes).digest("hex"),
    head: fixture.head,
    jobId: full.report.jobId,
    // The fixture's head adds one file with one line.
    reviewedDiff: { files: 1, added: 1, deleted: 0 }
  };
  assert.deepEqual(result.report.reference, expected);
  const record = JSON.parse(fs.readFileSync(result.record, "utf8"));
  assert.equal(record.mode, "recheck");
  assert.equal(record.effort, "medium");
  assert.deepEqual(record.reference, expected);
  assert.deepEqual(record.report, result.report);
  assert.equal(fixture.nativeTurn().effort, "medium");
  assert.deepEqual(fs.readFileSync(fixture.record), referenceBytes, "the reference is never written");
  assert.equal(fixture.turns(), 2);
});

test("a re-check without --effort runs at medium", () => {
  const { fixture } = fullThenFix();
  const result = recheck(fixture);

  assert.deepEqual(result.failed, []);
  assert.equal(result.status, 0);
  assert.equal(result.report.requestedEffort, "medium");
  assert.equal(fixture.nativeTurn().effort, "medium");
});

test("a re-check at high is refused before dispatch, and medium without a reference names the re-check route", () => {
  const { fixture } = fullThenFix();
  const result = recheck(fixture, { extra: ["--effort", "high"] });

  assertRefused(fixture, result, ["credit-route"], 1);
  assert.match(detailOf(result.report, "credit-route"),
    /^a credited re-check \(--recheck-of-record\) uses model gpt-6\.2-sol at effort medium; got gpt-6\.2-sol at high; a review at high is a full review: omit --recheck-of-record$/);

  const plain = setup();
  const medium = review(plain, { args: [...plain.args, "--effort", "medium"] });
  assert.deepEqual(medium.failed, ["credit-route"]);
  assert.equal(detailOf(medium.report, "credit-route"),
    "a credited final review uses model gpt-6.2-sol at effort high; got gpt-6.2-sol at medium; effort medium is credited only for a re-check given --recheck-of-record");
  assert.equal(plain.turns(), 0);
});

test("a re-check record is never a reference; round 3 refers to the full review", () => {
  const { fixture } = fullThenFix();
  const round2 = recheck(fixture);
  assert.deepEqual(round2.failed, []);
  fixture.commit("second fix");

  const chained = recheck(fixture, { reference: round2.record });
  assertRefused(fixture, chained, ["recheck-reference"], 2);
  assert.equal(detailOf(chained.report, "recheck-reference").reason, "mode: expected full, found recheck");

  const round3 = recheck(fixture);
  assert.deepEqual(round3.failed, []);
  assert.equal(round3.report.reference.head, fixture.head);
  assert.equal(fixture.turns(), 3);
});

test("a reference whose mechanical checks did not pass is refused", () => {
  const { fixture, full } = fullThenFix("with-subagent");
  assert.deepEqual(full.failed, ["log-no-prohibited-calls"]);
  const result = recheck(fixture);

  assertRefused(fixture, result, ["recheck-reference"], 1);
  assert.equal(detailOf(result.report, "recheck-reference").reason,
    "report.verdict: expected MECHANICAL CHECKS PASSED, found NOT CREDITED");
});

test("a tampered reference is refused", () => {
  const { fixture } = fullThenFix();
  const original = fs.readFileSync(fixture.record);
  const cases = [
    ["requested effort medium", (value) => { value.report.requestedEffort = "medium"; }, /^report\.requestedEffort: expected high, found "medium"$/],
    ["record effort medium", (value) => { value.effort = "medium"; }, /^effort: expected high, found "medium"$/],
    ["record and report heads differ", (value) => { value.head = fixture.base; },
      new RegExp(`^head: record has "${fixture.base}", report has "${fixture.head}"$`)],
    ["one check flipped", (value) => { value.report.checks[20].passed = false; }, /^check sandbox-read-only did not pass$/],
    ["one check removed", (value) => { value.report.checks.splice(5, 1); }, /^checks: expected head-matches at 5, found base-resolves$/],
    ["one check added", (value) => { value.report.checks.push({ name: "extra", passed: true }); }, /^checks: expected none at 33, found extra$/],
    ["mode deleted (a 1.4.2 record)", (value) => { delete value.mode; delete value.report.mode; }, /^mode: expected full, found none$/],
    ["report mode deleted", (value) => { delete value.report.mode; }, /^report\.mode: expected full, found none$/],
    ["a reference key in a full record", (value) => { value.reference = { head: fixture.base }; }, /^reference: a full-review record has none/],
    ["a reference key in a full report", (value) => { value.report.reference = { head: fixture.base }; }, /^report\.reference: a full-review report has none/],
    ["a record path that no longer resolves", (value) => { value.report.record.path = path.join(fixture.outside, "gone.json"); },
      /^report\.record\.path is ".*gone\.json", which cannot be read \(ENOENT\); the reference is at .*: moved or copied$/],
    ["record model", (value) => { value.model = "gpt-other"; }, /^model: expected gpt-6\.2-sol, found "gpt-other"$/],
    ["report requested model", (value) => { value.report.requestedModel = "gpt-other"; },
      /^report\.requestedModel: expected gpt-6\.2-sol, found "gpt-other"$/],
    ["report reported model", (value) => { value.report.reportedModel = "gpt-other"; },
      /^report\.reportedModel: expected gpt-6\.2-sol, found "gpt-other"$/],
    ["record and report bases differ", (value) => { value.report.base = fixture.head; },
      new RegExp(`^base: record has "${fixture.base}", report has "${fixture.head}"$`)],
    ["record and report job ids differ", (value) => { value.report.jobId = "job-other"; },
      /^jobId: record has "[^"]+", report has "job-other"$/],
    ["record and report session ids differ", (value) => { value.report.sessionId = "session-other"; },
      /^sessionId: record has "session-final", report has "session-other"$/],
    ["a record path that is not a string", (value) => { value.report.record.path = 7; }, /^report\.record\.path: expected a path, found 7$/],
    ["a head that is not a full commit id", (value) => { value.head = "HEAD~1"; value.report.head = "HEAD~1"; },
      /^head: expected a full commit id, found "HEAD~1"$/],
    ["report missing", (value) => { delete value.report; }, /^report: missing$/],
    ["report not written", (value) => { value.report.record.written = false; }, /^report\.record\.written: expected true, found false$/],
    ["no job id", (value) => { value.jobId = ""; value.report.jobId = ""; }, /^jobId: expected a job id, found ""$/]
  ];
  let turns = fixture.turns();
  for (const [label, mutate, reason] of cases) {
    fs.writeFileSync(fixture.record, original);
    editRecord(fixture.record, mutate);
    const result = recheck(fixture);
    assertRefused(fixture, result, ["recheck-reference"], turns);
    const detail = detailOf(result.report, "recheck-reference");
    assert.match(detail.reason, reason, label);
    assert.equal(detail.path, fixture.record, label);
    assert.equal(detail.sha256, crypto.createHash("sha256").update(fs.readFileSync(fixture.record)).digest("hex"), label);
  }

  for (const [label, bytes, reason] of [
    ["truncated bytes", original.subarray(0, original.length - 20), /^is not a JSON object: /],
    ["an array", Buffer.from("[]\n"), /^is not a JSON object: found an array$/],
    ["JSON null", Buffer.from("null\n"), /^is not a JSON object: found null$/]
  ]) {
    fs.writeFileSync(fixture.record, bytes);
    const result = recheck(fixture);
    assertRefused(fixture, result, ["recheck-reference"], turns);
    assert.match(detailOf(result.report, "recheck-reference").reason, reason, label);
  }

  // A record moved away with a symbolic link left at the path its report names: the link resolves to the
  // same file, but it is not the file the report was written to.
  fs.writeFileSync(fixture.record, original);
  const moved = path.join(fixture.outside, "moved.json");
  fs.renameSync(fixture.record, moved);
  fs.symlinkSync(moved, fixture.record);
  const linked = recheck(fixture, { reference: moved });
  assertRefused(fixture, linked, ["recheck-reference"], turns);
  assert.equal(detailOf(linked.report, "recheck-reference").reason,
    `report.record.path "${fixture.record}" is a symbolic link; the reference is at ${moved}: moved or copied`);
  fs.unlinkSync(fixture.record);
  fs.renameSync(moved, fixture.record);

  fs.writeFileSync(fixture.record, original);
  const copy = path.join(fixture.outside, "copy.json");
  fs.copyFileSync(fixture.record, copy);
  const copied = recheck(fixture, { reference: copy });
  assertRefused(fixture, copied, ["recheck-reference"], turns);
  assert.match(detailOf(copied.report, "recheck-reference").reason, new RegExp(
    `^report\\.record\\.path "${fixture.record}" is device \\d+ inode \\d+; the reference read at ${copy} is device \\d+ inode \\d+: moved or copied$`));

  // The untouched record still verifies.
  const passed = recheck(fixture);
  assert.deepEqual(passed.failed, []);
  turns += 1;
  assert.equal(fixture.turns(), turns);
});

test("a reference not an ancestor of --head is refused", () => {
  const { fixture } = fullThenFix();
  assert.equal(run("git", ["reset", "--hard", fixture.base], { cwd: fixture.repo }).status, 0);
  const other = fixture.commit("another line");
  const result = recheck(fixture);

  assertRefused(fixture, result, ["recheck-reference"], 1);
  assert.equal(detailOf(result.report, "recheck-reference").reason,
    `head ${fixture.head} is not an ancestor of --head ${other}`);
});

test("a reference at --head itself is refused", () => {
  const fixture = setup();
  assert.deepEqual(review(fixture).failed, []);
  const result = recheck(fixture);

  assertRefused(fixture, result, ["recheck-reference"], 1);
  assert.equal(detailOf(result.report, "recheck-reference").reason,
    `head ${fixture.head} is --head itself; a re-check needs a commit after it`);
});

// A full review run with its own --base and --head, then one commit after it.
function fullAt(fixture, base, head) {
  const full = review(fixture, { args: ["--cwd", fixture.repo, "--base", base, "--head", head,
    "--prompt-file", fixture.promptFile, "--record", fixture.record] });
  assert.deepEqual(full.failed, []);
  return { full, fixHead: fixture.commit("fix") };
}

test("a reference whose head equals its base, or whose base is not an ancestor of its head, is refused", () => {
  // A full review with head equal to base passes its own 33 checks; it must not cover a re-check.
  const empty = setup();
  fullAt(empty, empty.head, empty.head);
  const fromEmpty = recheck(empty, { base: empty.head });
  assertRefused(empty, fromEmpty, ["recheck-reference"], 1);
  assert.equal(detailOf(fromEmpty.report, "recheck-reference").reason,
    `head ${empty.head} equals its base ${empty.head}; the full review covered no change`);

  // A head that differs from base but has the same tree reads no change: an empty commit, or a commit and its revert.
  const emptyReason = (fixture, base, head) =>
    `the full review read an empty diff: ${base}..${head} changes no file; a re-check against it would cover a change no high review read`;
  const allowEmpty = setup();
  const emptyHead = allowEmpty.commit("empty");
  fullAt(allowEmpty, allowEmpty.head, emptyHead);
  const fromAllowEmpty = recheck(allowEmpty, { base: allowEmpty.head, refHead: emptyHead });
  assertRefused(allowEmpty, fromAllowEmpty, ["recheck-reference"], 1);
  assert.equal(detailOf(fromAllowEmpty.report, "recheck-reference").reason, emptyReason(allowEmpty, allowEmpty.head, emptyHead));

  const reverted = setup();
  assert.equal(run("git", ["revert", "--no-edit", "HEAD"], { cwd: reverted.repo }).status, 0);
  const revertHead = run("git", ["rev-parse", "HEAD"], { cwd: reverted.repo }).stdout.trim();
  fullAt(reverted, reverted.base, revertHead);
  const fromRevert = recheck(reverted, { refHead: revertHead });
  assertRefused(reverted, fromRevert, ["recheck-reference"], 1);
  assert.equal(detailOf(fromRevert.report, "recheck-reference").reason, emptyReason(reverted, reverted.base, revertHead));

  // A base on another line of history: base..head is not what the full review's diff would read.
  const side = setup();
  const tree = run("git", ["rev-parse", `${side.base}^{tree}`], { cwd: side.repo }).stdout.trim();
  const sideBase = run("git", ["commit-tree", tree, "-p", side.base, "-m", "side"], { cwd: side.repo }).stdout.trim();
  assert.match(sideBase, /^[0-9a-f]{40}$/);
  fullAt(side, sideBase, side.head);
  const fromSide = recheck(side, { base: sideBase });
  assertRefused(side, fromSide, ["recheck-reference"], 1);
  assert.equal(detailOf(fromSide.report, "recheck-reference").reason,
    `base ${sideBase} is not an ancestor of head ${side.head}; the full review did not read base..head`);
});

test("a re-check records the size of the full review's diff", () => {
  const fixture = setup();
  fs.writeFileSync(path.join(fixture.repo, "a.txt"), "one\ntwo\nthree\n");
  fs.writeFileSync(path.join(fixture.repo, "b.bin"), Buffer.from([0, 1, 2, 0]));
  assert.equal(run("git", ["add", "a.txt", "b.bin"], { cwd: fixture.repo }).status, 0);
  const changed = fixture.commit("files");
  // base..changed also holds head.txt from the fixture head: three files, four lines.
  fullAt(fixture, fixture.base, changed);
  const result = recheck(fixture, { refHead: changed });

  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.report.reference.reviewedDiff, { files: 3, added: 4, deleted: 0 });
  assert.deepEqual(JSON.parse(fs.readFileSync(result.record, "utf8")).reference.reviewedDiff, { files: 3, added: 4, deleted: 0 });
});

test("a reference whose head is not a commit here is refused", () => {
  const { fixture } = fullThenFix();
  const unknown = "f".repeat(40);
  editRecord(fixture.record, (value) => { value.head = unknown; value.report.head = unknown; });
  const result = recheck(fixture);

  assertRefused(fixture, result, ["recheck-reference"], 1);
  assert.match(detailOf(result.report, "recheck-reference").reason,
    new RegExp(`^head ${unknown} is not a commit in this repository \\(git status 128: .+\\)$`));
});

test("a reference for another base is refused", () => {
  const { fixture } = fullThenFix();
  const result = recheck(fixture, { base: fixture.head });

  assertRefused(fixture, result, ["recheck-reference"], 1);
  assert.equal(detailOf(result.report, "recheck-reference").reason,
    `base: the reference reviewed "${fixture.base}"; this run uses ${fixture.head}`);
});

test("a reference from another worktree is refused", () => {
  const { fixture } = fullThenFix();
  const clone = path.join(fs.realpathSync(makeTempDir()), "clone");
  assert.equal(run("git", ["clone", "--quiet", fixture.repo, clone]).status, 0);
  const result = recheck(fixture, { cwd: clone });

  assertRefused(fixture, result, ["recheck-reference"], 1);
  assert.equal(detailOf(result.report, "recheck-reference").reason,
    `cwd: the reference reviewed "${fixture.repo}"; this run uses ${clone}`);
});

test("a re-check prompt that does not name the reference head is refused", () => {
  const { fixture } = fullThenFix();
  const result = recheck(fixture, { prompt: `Re-check the fix since ${fixture.head.slice(0, 12)}.\n` });

  assertRefused(fixture, result, ["prompt-names-reference-head"], 1);
  assert.deepEqual(detailOf(result.report, "prompt-names-reference-head"),
    { promptFile: result.promptFile, referenceHead: fixture.head });
});

test("a missing, linked, non-regular or oversized reference is refused", () => {
  const { fixture } = fullThenFix();
  const missing = path.join(fixture.outside, "missing.json");
  const link = path.join(fixture.outside, "link.json");
  fs.symlinkSync(fixture.record, link);
  const directory = path.join(fixture.outside, "directory.json");
  fs.mkdirSync(directory);
  const oversized = path.join(fixture.outside, "oversized.json");
  fs.writeFileSync(oversized, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));

  for (const [reference, reason] of [
    [missing, "cannot be read: ENOENT"],
    [link, "is a symbolic link"],
    [directory, "is not a regular file"],
    [oversized, "is 4194305 bytes; at most 4194304"]
  ]) {
    const result = recheck(fixture, { reference });
    assertRefused(fixture, result, ["recheck-reference"], 1);
    assert.deepEqual(detailOf(result.report, "recheck-reference"), { path: reference, sha256: null, reason });
  }
});

test("a repeated, empty or '='-cut --recheck-of-record is refused", () => {
  const { fixture } = fullThenFix();
  const other = path.join(fixture.outside, "other.json");
  for (const [extra, message] of [
    [["--recheck-of-record", other], /^--recheck-of-record may be given once\.$/],
    [["-recheck-of-record", other], /^--recheck-of-record may be given once\.$/],
    [[`--recheck-of-record=${other}`], /^--recheck-of-record may be given once\.$/]
  ]) {
    const result = recheck(fixture, { extra });
    assertRefused(fixture, result, ["launcher-completed"], 1);
    assert.match(detailOf(result.report, "launcher-completed"), message);
  }

  const empty = recheck(fixture, { reference: "" });
  assertRefused(fixture, empty, ["launcher-completed"], 1);
  assert.match(detailOf(empty.report, "launcher-completed"), /^--recheck-of-record needs a path\.$/);

  // The inline form: the shared parser would cut a value at its second "=", so any "=" in it is refused.
  const cutDir = path.join(fixture.outside, "a=b");
  fs.mkdirSync(cutDir);
  for (const token of [`--recheck-of-record=${path.join(cutDir, "record.json")}`, "--recheck-of-record="]) {
    const record = path.join(fixture.outside, `cut-${token.length}.json`);
    const args = ["--cwd", fixture.repo, "--base", fixture.base, "--head", headOf(fixture.repo), "--prompt-file",
      fixture.promptFile, "--record", record, token];
    const result = review(fixture, { args });
    assert.equal(result.status, 1);
    assert.deepEqual(result.failed, ["launcher-completed"]);
    assert.match(detailOf(result.report, "launcher-completed"), token.endsWith("=")
      ? /^--recheck-of-record needs a path\.$/
      : /^--recheck-of-record value contains '='; use the space form\.$/);
    assert.equal(fs.existsSync(record), false);
    assert.equal(fixture.turns(), 1);
  }
});

test("a stored request at the other mode's effort is not credited", () => {
  const fullFixture = setup();
  const fullRun = review(fullFixture, { script: scriptWithCompanion("", "value.storedJob.request.effort = \"medium\";") });
  assert.equal(fullRun.status, 1);
  assert.deepEqual(fullRun.failed, ["request-matches-launch", "request-is-credit-route"]);
  assert.deepEqual(detailOf(fullRun.report, "request-is-credit-route"), { model: "gpt-6.2-sol", effort: "medium", mode: "full" });

  const { fixture } = fullThenFix();
  const result = recheck(fixture, { script: scriptWithCompanion("", "value.storedJob.request.effort = \"high\";") });
  assert.equal(result.status, 1);
  assert.deepEqual(result.failed, ["request-matches-launch", "request-is-credit-route"]);
  assert.deepEqual(detailOf(result.report, "request-is-credit-route"), { model: "gpt-6.2-sol", effort: "high", mode: "recheck" });
  assert.equal(JSON.parse(fs.readFileSync(result.record, "utf8")).report.mode, "recheck");
});
