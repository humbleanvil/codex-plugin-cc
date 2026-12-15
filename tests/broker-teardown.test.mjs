import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ensureBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { isBrokerProcess, stopBrokersIn } from "./broker-teardown.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

test("teardown stops the broker a test started, using the store's own record", { timeout: 20_000 }, async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });
  installFakeCodex(binDir);
  const env = buildEnv(binDir);
  initGitRepo(repo);
  assert.equal(run("git", ["commit", "--allow-empty", "-m", "base"], { cwd: repo }).status, 0);

  // An hour of idle time: only the teardown can end this broker inside the test.
  const session = await ensureBrokerSession(repo, { env, idleTimeoutMs: 3_600_000 });
  assert.ok(session?.pid, "the broker must have started");
  assert.equal(alive(session.pid), true);

  await stopBrokersIn([env.CODEX_COMPANION_STATE_DIR]);

  assert.equal(alive(session.pid), false, "the broker process must be gone after teardown");
  // Stopping again finds nothing and does not fail.
  await stopBrokersIn([env.CODEX_COMPANION_STATE_DIR]);
});

test("teardown never touches a state directory outside the temporary directory", async () => {
  const outside = path.join(os.homedir(), ".codex", "state", "codex-companion-not-a-test-store");
  await assert.rejects(stopBrokersIn([outside]), /not under the temporary directory/);
});

test("only the broker with the recorded endpoint is ever signalled", async (t) => {
  // Stand-ins whose arguments look like a broker's, as another session's broker would after a pid is reused.
  const standIn = (endpoint) => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "app-server-broker.mjs", "serve", "--endpoint", endpoint]);
    t.after(() => child.kill("SIGKILL"));
    return child;
  };
  const mine = standIn("unix:/tmp/teardown-test-mine.sock");
  const theirs = standIn("unix:/tmp/teardown-test-theirs.sock");
  const plain = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => plain.kill("SIGKILL"));
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.equal(isBrokerProcess(mine.pid, "unix:/tmp/teardown-test-mine.sock"), true);
  assert.equal(isBrokerProcess(theirs.pid, "unix:/tmp/teardown-test-mine.sock"), false);
  assert.equal(isBrokerProcess(plain.pid, "unix:/tmp/teardown-test-mine.sock"), false);
  assert.equal(isBrokerProcess(mine.pid, null), false);
});
