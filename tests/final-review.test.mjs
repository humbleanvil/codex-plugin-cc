import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, fakeCodexStatePath, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "final-review.mjs");

function setup(behavior = "review-ok") {
  const repo = fs.realpathSync(makeTempDir());
  const binDir = makeTempDir();
  const outside = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  const commit = (message) => {
    assert.equal(run("git", ["commit", "--allow-empty", "-m", message], { cwd: repo }).status, 0);
    return run("git", ["rev-parse", "HEAD"], { cwd: repo }).stdout.trim();
  };
  const base = commit("base");
  const head = commit("head");
  const promptFile = path.join(outside, "prompt.md");
  fs.writeFileSync(promptFile, "Give the final review.\n");
  const record = path.join(outside, "record.json");
  const env = { ...buildEnv(binDir), CLAUDE_CODE_SESSION_ID: "session-final" };
  const args = ["--cwd", repo, "--base", base, "--head", head, "--prompt-file", promptFile, "--record", record];
  const turns = () => {
    const state = fakeCodexStatePath(binDir, repo);
    return fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")).turnStartCount ?? 0 : 0;
  };
  const nativeTurn = () => JSON.parse(fs.readFileSync(fakeCodexStatePath(binDir, repo), "utf8")).lastTurnStart;
  return { repo, outside, record, env, args, turns, nativeTurn };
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
