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
  return { repo, binDir, scratch, outside, record, env, args, turns };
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
