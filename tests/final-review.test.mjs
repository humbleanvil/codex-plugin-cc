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
  return { repo, outside, record, env, args, turns };
}

function review(fixture, { script = SCRIPT, env = fixture.env, args = fixture.args } = {}) {
  const result = run("node", [script, ...args], { cwd: fixture.outside, env });
  const report = JSON.parse(result.stdout);
  const failed = report.checks.filter((entry) => !entry.passed).map((entry) => entry.name);
  return { status: result.status, report, failed };
}

// Copies the plugin and puts a stand-in in front of the companion, to control the launch reply.
function scriptWithCompanion(taskBody) {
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
