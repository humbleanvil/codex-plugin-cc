import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const server = fileURLToPath(new URL("../plugins/codex/scripts/bridge-mcp.mjs", import.meta.url));
const brokerModule = new URL("../plugins/codex/scripts/lib/broker-lifecycle.mjs", import.meta.url);
const hook = fileURLToPath(new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url));

function checkedGit(cwd, ...args) {
  const result = run("git", args, { cwd });
  assert.equal(result.status, 0, result.stderr);
}

function fixture(t, behavior) {
  const root = fs.realpathSync(makeTempDir("codex-bridge-test-"));
  const repo = fs.mkdtempSync(path.join(root, "repo-"));
  const binDir = fs.mkdtempSync(path.join(root, "bin-"));
  const stateDir = fs.mkdtempSync(path.join(root, "data-"));
  const other = path.join(root, "other");
  initGitRepo(repo);
  checkedGit(repo, "commit", "--allow-empty", "-m", "baseline");
  checkedGit(repo, "worktree", "add", "-b", "other", other);
  installFakeCodex(binDir, behavior);
  const env = {
    ...buildEnv(binDir),
    CLAUDE_PLUGIN_DATA: stateDir,
    CLAUDE_CODE_SESSION_ID: "session-a",
    CODEX_COMPANION_ALLOW_WRITE: "0",
    CODEX_HOME: fs.mkdtempSync(path.join(root, "native-"))
  };
  delete env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
  const clients = new Set();

  function lifecycle(event, cwd = repo, session = "session-a") {
    const result = run(process.execPath, [hook, event], {
      cwd, env, input: JSON.stringify({ hook_event_name: event, cwd, session_id: session })
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  async function connect(cwd = repo, session = "session-a", allowWrite = "0") {
    const child = spawn(process.execPath, [server], {
      cwd, env: { ...env, CLAUDE_CODE_SESSION_ID: session, CODEX_COMPANION_ALLOW_WRITE: allowWrite }
    });
    clients.add(child);
    const pending = new Map();
    const lines = createInterface({ input: child.stdout });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    lines.on("line", (line) => {
      const message = JSON.parse(line);
      pending.get(message.id)?.resolve(message);
    });
    child.on("exit", () => {
      clients.delete(child);
      for (const { reject } of pending.values()) reject(new Error(`MCP server exited: ${stderr}`));
    });
    let nextId = 0;
    async function request(method, params) {
      const id = ++nextId;
      try {
        return await new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
      } finally {
        pending.delete(id);
      }
    }
    const initialized = await request("initialize", { protocolVersion: "2025-11-25", capabilities: {},
      clientInfo: { name: "test", version: "1" } });
    assert.equal(initialized.result.protocolVersion, "2025-11-25");
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return {
      async call(name, args) {
        const response = await request("tools/call", { name, arguments: args });
        assert.ok(response.result, JSON.stringify(response));
        return response.result;
      },
      close: () => child.stdin.end(),
      sendAndDisconnect(name, args) {
        const id = ++nextId;
        child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
          params: { name, arguments: args } }) + "\n");
      }
    };
  }

  t.after(() => {
    for (const child of clients) child.kill();
    for (const cwd of [repo, other]) {
      const cleanup = run(process.execPath, ["--input-type=module", "-e", `
        import { loadBrokerSession, sendBrokerShutdown } from ${JSON.stringify(brokerModule.href)};
        const session = loadBrokerSession(process.cwd());
        if (session) await sendBrokerShutdown(session.endpoint, session.epoch);
      `], { cwd, env });
      assert.equal(cleanup.status, 0, cleanup.stderr);
    }
    fs.rmSync(root, { force: true, recursive: true });
  });
  return { root, repo, other, stateDir, lifecycle, connect, fakeStateFile: path.join(binDir, "fake-codex-state.json") };
}

const start = (worktree, overrides = {}) => ({
  requestId: "request-1", worktree, taskKey: "synthetic-task", role: "reviewer",
  permissionProfile: "read-only", prompt: "Review the disposable repository.", ...overrides
});

async function data(client, name, args) {
  const result = await client.call(name, args);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent;
}

test("structured delegation survives a lost client reply, compaction and exact resume", { timeout: 25_000 }, async (t) => {
  const { repo, connect, lifecycle } = fixture(t);
  lifecycle("SessionStart");
  const original = await connect();
  original.sendAndDisconnect("start", start(repo));
  const observer = await connect();
  const admitted = await (async () => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const { jobs } = await data(observer, "list", {});
      if (jobs[0]) return jobs[0];
      await delay(50);
    }
    assert.fail("Detached request was not admitted");
  })();
  observer.close();

  const compact = lifecycle("PreCompact");
  assert.match(compact, new RegExp(admitted.jobId));
  assert.doesNotMatch(compact, /disposable repository/);
  lifecycle("SessionEnd");
  const recoveredContext = lifecycle("SessionStart");
  assert.match(JSON.parse(recoveredContext).hookSpecificOutput.additionalContext, new RegExp(admitted.jobId));

  const recovered = await connect();
  const duplicate = await data(recovered, "start", start(repo));
  assert.equal(duplicate.admitted, false);
  assert.equal(duplicate.jobId, admitted.jobId);
  assert.equal((await recovered.call("start", start(repo, { prompt: "Different input" }))).isError, true);

  const first = await data(recovered, "wait", { jobId: admitted.jobId, timeoutMs: 12_000 });
  assert.equal(first.status, "completed", JSON.stringify(first));
  assert.ok(first.threadId);
  assert.ok(first.turnId);
  assert.ok(first.sourceCut.head);
  const result = await data(recovered, "result", { jobId: first.jobId });
  assert.equal(result.outcome, "completed");
  assert.equal(result.usage ?? null, null);
  const log = await data(recovered, "read_log", { jobId: first.jobId, offset: 0 });
  assert.ok(log.nextOffset > 0);
  assert.equal((await data(recovered, "ack", { jobId: first.jobId })).acknowledged, true);

  const resumed = await data(recovered, "resume", { jobId: first.jobId, requestId: "request-2", prompt: "Follow up." });
  const second = await data(recovered, "wait", { jobId: resumed.jobId, timeoutMs: 12_000 });
  assert.equal(second.status, "completed");
  assert.equal(second.threadId, first.threadId);
  assert.notEqual(second.turnId, first.turnId);
});

test("MCP rejects scope escape, privilege escalation and another session's job", { timeout: 15_000 }, async (t) => {
  const { root, repo, other, stateDir, connect, lifecycle } = fixture(t);
  const outside = path.join(repo, "outside");
  fs.symlinkSync(other, outside, "dir");
  lifecycle("SessionStart");
  lifecycle("SessionStart", repo, "session-b");
  lifecycle("SessionStart", other);
  const owner = await connect();
  for (const worktree of [other, outside, path.join(repo, "..") + "/../", "relative"]) {
    assert.equal((await owner.call("start", start(worktree))).isError, true);
  }
  assert.equal((await owner.call("start", start(repo, { permissionProfile: "workspace-write" }))).isError, true);
  const writeEnabled = await connect(repo, "session-a", "1");
  const reviewerWrite = await writeEnabled.call("start", start(repo, { permissionProfile: "workspace-write" }));
  assert.match(reviewerWrite.content[0].text, /reviewer role requires read-only/);
  assert.equal((await owner.call("start", start(repo, { shell: "echo ignored" }))).isError, true);

  const job = await data(owner, "start", start(repo));
  const otherSession = await connect(repo, "session-b");
  const otherWorktree = await connect(other);
  for (const client of [otherSession, otherWorktree]) {
    assert.deepEqual((await data(client, "list", {})).jobs, []);
    assert.equal((await client.call("get", { jobId: job.jobId })).isError, true);
    assert.equal((await client.call("cancel", { jobId: job.jobId, operationId: "cancel-1" })).isError, true);
  }
  assert.equal((await data(owner, "wait", { jobId: job.jobId, timeoutMs: 8000 })).status, "completed");
  const log = fs.readdirSync(stateDir, { recursive: true })
    .find((entry) => path.basename(entry) === `${job.jobId}.log`);
  assert.ok(log);
  const secret = path.join(root, "outside-log");
  fs.writeFileSync(secret, "restricted-fixture-marker");
  fs.unlinkSync(path.join(stateDir, log));
  fs.symlinkSync(secret, path.join(stateDir, log));
  const readAttempt = await owner.call("read_log", { jobId: job.jobId, offset: 0 });
  assert.equal(readAttempt.isError, true);
  assert.doesNotMatch(JSON.stringify(readAttempt), /restricted-fixture-marker/);
  lifecycle("SessionEnd");
  assert.equal((await owner.call("list", {})).isError, true);
});

test("concurrent MCP admission and exact controls replay only their durable result", { timeout: 15_000 }, async (t) => {
  const { repo, connect, lifecycle } = fixture(t, "interruptible-slow-task");
  lifecycle("SessionStart");
  const first = await connect();
  const second = await connect();
  const starts = await Promise.all([
    data(first, "start", start(repo)),
    data(second, "start", start(repo))
  ]);
  assert.equal(starts[0].jobId, starts[1].jobId);
  assert.equal(starts.filter((job) => job.admitted).length, 1);
  assert.equal((await second.call("start", start(repo, { requestId: "conflicting-request" }))).isError, true);

  const { jobId } = starts[0];
  const deadline = Date.now() + 4000;
  let job = await data(first, "get", { jobId });
  while (!job.turnId && Date.now() < deadline) {
    await delay(50);
    job = await data(first, "get", { jobId });
  }
  assert.ok(job.turnId);
  const steer = { jobId, operationId: "steer-1", prompt: "Keep the work read-only." };
  assert.equal((await data(first, "steer", steer)).steer, "accepted");
  assert.equal((await data(second, "steer", steer)).steer, "accepted");
  assert.equal((await second.call("steer", { ...steer, prompt: "Different steer" })).isError, true);

  await data(first, "cancel", { jobId, operationId: "cancel-1" });
  const result = await data(second, "wait", { jobId, timeoutMs: 8000 });
  assert.equal(result.status, "cancelled");
  assert.equal((await data(second, "result", { jobId })).nativeStatus, "interrupted");
  assert.equal((await data(second, "cancel", { jobId, operationId: "cancel-1" })).status, "cancelled");
  assert.equal((await data(second, "steer", steer)).steer, "accepted");
});

test("provider text stays in explicit result reads and cannot dispatch from a hook", { timeout: 15_000 }, async (t) => {
  const { repo, connect, lifecycle } = fixture(t, "provider-injection-text");
  lifecycle("SessionStart");
  const client = await connect();
  const { jobId } = await data(client, "start", start(repo));
  assert.equal((await data(client, "wait", { jobId, timeoutMs: 8000 })).status, "completed");
  const result = await data(client, "result", { jobId });
  assert.match(result.modelOutput, /fixture-secret-marker/);

  for (const context of [
    lifecycle("PreCompact"),
    lifecycle("SessionStart"),
    JSON.stringify(await data(client, "get", { jobId })),
    JSON.stringify(await data(client, "list", {}))
  ]) {
    assert.match(context, new RegExp(jobId));
    assert.doesNotMatch(context, /fixture-secret-marker|workspace-write/);
  }
  assert.equal((await data(client, "list", {})).jobs.length, 1);
});

test("cancel before native IDs can retry once the exact turn becomes available", { timeout: 15_000 }, async (t) => {
  const { repo, connect, lifecycle, fakeStateFile } = fixture(t, "delayed-interruptible-turn-reply");
  lifecycle("SessionStart");
  const client = await connect();
  const { jobId } = await data(client, "start", start(repo));

  let nativeTurn;
  const launchDeadline = Date.now() + 5000;
  while (!nativeTurn && Date.now() < launchDeadline) {
    try {
      nativeTurn = JSON.parse(fs.readFileSync(fakeStateFile, "utf8")).lastTurnStart;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    if (!nativeTurn) await delay(20);
  }
  assert.ok(nativeTurn, "fake Codex received turn/start");

  const first = await data(client, "cancel", { jobId, operationId: "before-native-reply" });
  assert.equal(first.status, "running");
  assert.equal(first.interrupt, "not-attempted");
  assert.equal(first.turnId, null);
  fs.writeFileSync(`${fakeStateFile}.release-turn`, "release\n");

  let running = await data(client, "get", { jobId });
  const replyDeadline = Date.now() + 5000;
  while (!running.turnId && Date.now() < replyDeadline) {
    await delay(50);
    running = await data(client, "get", { jobId });
  }
  assert.equal(running.threadId, nativeTurn.threadId);
  assert.equal(running.turnId, nativeTurn.turnId);
  const retry = await data(client, "cancel", { jobId, operationId: "after-native-reply" });
  assert.equal(retry.interrupt, "accepted");
  assert.equal((await data(client, "wait", { jobId, timeoutMs: 5000 })).status, "cancelled");
  assert.equal((await data(client, "cancel", { jobId, operationId: "after-native-reply" })).interrupt, "accepted");
  assert.deepEqual(JSON.parse(fs.readFileSync(fakeStateFile, "utf8")).lastInterrupt, {
    threadId: nativeTurn.threadId, turnId: nativeTurn.turnId
  });
});
