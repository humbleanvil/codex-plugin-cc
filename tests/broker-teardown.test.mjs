import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ensureBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { stopBrokersIn } from "./broker-teardown.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

test("teardown stops the broker a test started, using the store's own record", { timeout: 20_000 }, async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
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
