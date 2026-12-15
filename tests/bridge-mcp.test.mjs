import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { stopBrokersIn } from "./broker-teardown.mjs";
import { buildEnv, installFakeCodex, trackBrokerStateDir } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const server = fileURLToPath(new URL("../plugins/codex/scripts/bridge-mcp.mjs", import.meta.url));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url);
const trackedModule = new URL("../plugins/codex/scripts/lib/tracked-jobs.mjs", import.meta.url);
const nativeModule = new URL("../plugins/codex/scripts/lib/codex.mjs", import.meta.url);
const brokerModule = new URL("../plugins/codex/scripts/lib/broker-lifecycle.mjs", import.meta.url);
const companion = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const hook = fileURLToPath(new URL("../plugins/codex/scripts/session-lifecycle-hook.mjs", import.meta.url));
const ACCEPTED_V1_3 = "951f0347f758397fa15f1bc784301224e1d03b9b";
const HAS_ACCEPTED_V1_3 = run("git", ["cat-file", "-e", `${ACCEPTED_V1_3}^{commit}`], { cwd: ROOT }).status === 0;

function checkedGit(cwd, ...args) {
  const result = run("git", args, { cwd });
  assert.equal(result.status, 0, result.stderr);
}

function acceptedV1_3Bridge(temporaryRoot) {
  const archive = execFileSync("git", ["archive", ACCEPTED_V1_3, "plugins/codex"], { cwd: ROOT });
  execFileSync("tar", ["-x", "-f", "-", "-C", temporaryRoot], { cwd: ROOT, input: archive });
  const bridge = path.join(temporaryRoot, "plugins/codex/scripts/bridge-mcp.mjs");
  assert.equal(JSON.parse(fs.readFileSync(path.join(temporaryRoot, "plugins/codex/.claude-plugin/plugin.json"), "utf8")).version, "1.3.0");
  return bridge;
}

function fixture(t, behavior, isolatedNative = false) {
  const root = fs.realpathSync(makeTempDir("codex-bridge-test-"));
  const repo = fs.mkdtempSync(path.join(root, "repo-"));
  const binDir = fs.mkdtempSync(path.join(root, "bin-"));
  const stateDir = fs.mkdtempSync(path.join(root, "data-"));
  const other = path.join(root, "other");
  const unrelated = path.join(root, "unrelated");
  fs.mkdirSync(unrelated);
  initGitRepo(repo);
  checkedGit(repo, "commit", "--allow-empty", "-m", "baseline");
  checkedGit(repo, "worktree", "add", "-b", "other", other);
  initGitRepo(unrelated);
  checkedGit(unrelated, "commit", "--allow-empty", "-m", "unrelated baseline");
  installFakeCodex(binDir, behavior);
  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_STATE_DIR: stateDir,
    FAKE_CODEX_PER_WORKTREE: isolatedNative ? "1" : "0",
    CLAUDE_CODE_SESSION_ID: "session-a",
    CODEX_COMPANION_ALLOW_WRITE: "0",
    CODEX_HOME: fs.mkdtempSync(path.join(root, "native-"))
  };
  delete env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
  const clients = new Set();
  trackBrokerStateDir(stateDir);

  function lifecycle(event, cwd = repo, session = "session-a") {
    const result = run(process.execPath, [hook, event], {
      cwd, env, input: JSON.stringify({ hook_event_name: event, cwd, session_id: session })
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  function grant(cwd = repo, session = "session-a", profile = "read-only") {
    const result = run(process.execPath, [companion, "grant-worktree", "--cwd", cwd,
      "--session", session, "--profile", profile, "--json"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }

  function shutdown(cwd) {
    const cleanup = run(process.execPath, ["--input-type=module", "-e", `
      import { setTimeout as delay } from "node:timers/promises";
      import { loadBrokerSession, sendBrokerShutdown } from ${JSON.stringify(brokerModule.href)};
      const cwd = process.cwd();
      const session = loadBrokerSession(cwd);
      if (session) {
        if (!await sendBrokerShutdown(session.endpoint, session.epoch)) throw Error("No broker shutdown acknowledgement");
        const deadline = Date.now() + 3000;
        while (loadBrokerSession(cwd)?.epoch === session.epoch) {
          if (Date.now() >= deadline) throw Error("Broker did not clear its exact lease");
          await delay(50);
        }
      }
    `], { cwd, env });
    assert.equal(cleanup.status, 0, cleanup.stderr);
  }

  async function connect(cwd = repo, session = "session-a", allowWrite = "0", bridgeScript = server) {
    const child = spawn(process.execPath, [bridgeScript], {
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
    const bridgeVersion = JSON.parse(fs.readFileSync(path.resolve(path.dirname(bridgeScript), "../.claude-plugin/plugin.json"), "utf8")).version;
    assert.deepEqual(initialized.result.serverInfo, { name: "codex-bridge", version: bridgeVersion });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return {
      async listTools() {
        return request("tools/list", {});
      },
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

  t.after(async () => {
    try {
      await Promise.all([...clients].map(child => new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("close", resolve);
        child.kill();
      })));
      // Not redundant with the hook in fake-codex-fixture: that one runs while the clients and their detached
      // workers are still alive, and a worker can bring a broker up after it. This runs once the clients are gone.
      // Brokers are stopped from the store's own record, and the directory is removed even if one resists.
      await stopBrokersIn([stateDir]);
    } finally {
      fs.rmSync(root, { force: true, recursive: true, maxRetries: 3, retryDelay: 100 });
    }
  });
  const fakeStateFile = path.join(binDir, "fake-codex-state.json");
  return { root, repo, other, unrelated, stateDir, lifecycle, connect, grant, shutdown, env, fakeStateFile,
    nativeReadReachedFile: `${fakeStateFile}.native-read-reached`, releaseNativeReadFile: `${fakeStateFile}.release-native-read`,
    stalledNativeReadPidFile: `${fakeStateFile}.stalled-native-read-pid`,
    nativeReaderChildReadyFile: `${fakeStateFile}.reader-child-ready`,
    nativeReaderChildPidsFile: `${fakeStateFile}.reader-child-pids` };
}

const start = (worktree, overrides = {}) => {
  const args = {
    requestId: "request-1", worktree, taskKey: "synthetic-task", role: "reviewer",
    permissionProfile: "read-only", prompt: "Review the disposable repository.", ...overrides
  };
  if (Object.hasOwn(overrides, "profile") && !Object.hasOwn(overrides, "role")) delete args.role;
  return args;
};

test("MCP start schema advertises optional model and effort controls", { timeout: 10_000 }, async (t) => {
  const { connect } = fixture(t);
  const client = await connect();
  const response = await client.listTools();
  const startTool = response.result.tools.find((item) => item.name === "start");
  assert.ok(startTool);
  assert.deepEqual(startTool.inputSchema.properties.model, {
    type: "string", minLength: 1, maxLength: 128, pattern: "\\S"
  });
  assert.deepEqual(startTool.inputSchema.properties.effort, {
    type: "string", minLength: 1, maxLength: 16, pattern: "\\S"
  });
  assert.equal(startTool.inputSchema.required.includes("model"), false);
  assert.equal(startTool.inputSchema.required.includes("effort"), false);
  const resultPageTool = response.result.tools.find((item) => item.name === "result_page");
  assert.deepEqual(resultPageTool.inputSchema.properties.limit, { type: "integer", minimum: 1, maximum: 4096 });
});

test("packaged role defaults, instruction provenance, and exact resume survive the native thread lifecycle", { timeout: 20_000 }, async (t) => {
  const { repo, connect, lifecycle, grant, fakeStateFile } = fixture(t);
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const guidancePaths = [path.join(repo, "AGENTS.md"), path.join(repo, ".agents/skills/fixture/SKILL.md")];
  fs.mkdirSync(path.dirname(guidancePaths[1]), { recursive: true });
  fs.writeFileSync(guidancePaths[0], "# Fixture repository rules\n");
  fs.writeFileSync(guidancePaths[1], "# Fixture skill\n");
  const prompt = `Inspect the fixture source.\n\nRepository guidance to read:\n${guidancePaths.map(p => `- ${p}`).join("\n")}`;
  const first = await data(client, "start", start(repo, {
    requestId: "packaged-researcher", profile: "researcher", prompt
  }));
  assert.equal(first.roleProfile.id, "researcher");
  assert.equal(first.roleProfile.revision, "1.1.0");
  assert.match(first.roleProfile.instructionsSha256, /^[a-f0-9]{64}$/);
  assert.equal(first.selection.resolved.model, "gpt-6-luna");
  assert.equal(first.selection.resolved.effort, "low");
  assert.equal(first.selection.resolved.modelSource, "profile-default");
  assert.equal((await data(client, "wait", { jobId: first.jobId, timeoutMs: 12_000 })).status, "completed");

  const nativeFirst = JSON.parse(fs.readFileSync(fakeStateFile, "utf8"));
  assert.match(nativeFirst.threads[0].name, /^Codex Companion Delegated Task:/);
  assert.doesNotMatch(nativeFirst.threads[0].name, /^Codex Companion Task/);
  assert.equal(nativeFirst.lastThreadStart.model, "gpt-6-luna");
  assert.match(nativeFirst.lastThreadStart.developerInstructions, /Packaged role: researcher/);
  assert.match(nativeFirst.lastThreadStart.developerInstructions, /read the exact canonical repository instruction and skill paths supplied with the task/i);
  assert.match(nativeFirst.lastTurnStart.prompt, /Repository guidance to read:/);
  for (const guidancePath of guidancePaths) assert.ok(nativeFirst.lastTurnStart.prompt.includes(guidancePath));
  assert.equal(nativeFirst.lastThreadStart.sandbox, "read-only");
  assert.equal(nativeFirst.lastThreadStart.approvalPolicy, "never");
  assert.equal(nativeFirst.lastTurnStart.model, "gpt-6-luna");
  assert.equal(nativeFirst.lastTurnStart.effort, "low");

  const prior = await data(client, "result", { jobId: first.jobId });
  assert.deepEqual(prior.selection.turnEffective, { model: null, effort: null, provenance: "unknown" });
  const firstPage = await data(client, "result_page", { jobId: first.jobId, offset: 0, limit: 256 });
  assert.deepEqual(firstPage.roleProfile, first.roleProfile);
  assert.equal(firstPage.permissionProfile, "read-only");
  assert.deepEqual(firstPage.selection.resolved, first.selection.resolved);
  assert.equal(firstPage.selection.turnEffective.provenance, "unknown");
  const resumed = await data(client, "resume", {
    jobId: first.jobId, requestId: "packaged-researcher-resume", prompt: "Continue with the interface facts."
  });
  assert.deepEqual(resumed.roleProfile, first.roleProfile);
  assert.deepEqual(resumed.selection.resolved, first.selection.resolved);
  assert.equal((await data(client, "wait", { jobId: resumed.jobId, timeoutMs: 12_000 })).status, "completed");
  const nativeResumed = JSON.parse(fs.readFileSync(fakeStateFile, "utf8"));
  assert.equal(nativeResumed.lastThreadResume.threadId, prior.threadId);
  assert.equal(nativeResumed.lastThreadResume.model, "gpt-6-luna");
  assert.equal(nativeResumed.lastThreadResume.developerInstructions, nativeFirst.lastThreadStart.developerInstructions);
  assert.equal(nativeResumed.lastThreadResume.sandbox, "read-only");
  assert.equal(nativeResumed.lastTurnStart.threadId, prior.threadId);
  assert.equal(nativeResumed.lastTurnStart.model, "gpt-6-luna");
  assert.equal(nativeResumed.lastTurnStart.effort, "low");
});

test("accepted v1.3 bridge rows survive v1.4 resume and compatible rollback after packaged work is settled", {
  timeout: 35_000,
  skip: HAS_ACCEPTED_V1_3 ? false : `accepted source ${ACCEPTED_V1_3} is absent from this checkout; no network fetch attempted`
}, async (t) => {
  const { root, repo, connect, fakeStateFile, env } = fixture(t);
  const bridgeV1_3 = acceptedV1_3Bridge(root);
  const pluginV1_3 = path.resolve(path.dirname(bridgeV1_3), "..");
  const oldHook = path.join(pluginV1_3, "scripts/session-lifecycle-hook.mjs");
  const oldCompanion = path.join(pluginV1_3, "scripts/codex-companion.mjs");
  const oldLifecycle = run(process.execPath, [oldHook, "SessionStart"], {
    cwd: repo, env,
    input: JSON.stringify({ hook_event_name: "SessionStart", cwd: repo, session_id: "session-a" })
  });
  assert.equal(oldLifecycle.status, 0, oldLifecycle.stderr);
  const oldGrant = run(process.execPath, [oldCompanion, "grant-worktree", "--cwd", repo,
    "--session", "session-a", "--profile", "read-only", "--json"], { cwd: repo, env });
  assert.equal(oldGrant.status, 0, oldGrant.stderr);

  const oldClient = await connect(repo, "session-a", "0", bridgeV1_3);
  const oldJob = await data(oldClient, "start", start(repo, {
    requestId: "accepted-v1.3-request", taskKey: "accepted-v1.3-task", role: "reviewer",
    prompt: "Read the fixture source using the accepted legacy bridge."
  }));
  assert.equal(oldJob.roleProfile, undefined);
  assert.equal((await data(oldClient, "wait", { jobId: oldJob.jobId, timeoutMs: 12_000 })).status, "completed");
  assert.equal(JSON.parse(fs.readFileSync(fakeStateFile, "utf8")).lastThreadStart.developerInstructions, null);
  oldClient.close();

  const current = await connect();
  const upgradedRead = await data(current, "result", { jobId: oldJob.jobId });
  assert.equal(upgradedRead.jobId, oldJob.jobId);
  assert.equal(upgradedRead.roleProfile, undefined);
  const upgradedResume = await data(current, "resume", {
    jobId: oldJob.jobId, requestId: "v1.4-resume-of-v1.3-row", prompt: "Continue with the old thread."
  });
  assert.equal(upgradedResume.roleProfile, undefined);
  assert.equal((await data(current, "wait", { jobId: upgradedResume.jobId, timeoutMs: 12_000 })).status, "completed");
  const resumedNative = JSON.parse(fs.readFileSync(fakeStateFile, "utf8"));
  assert.equal(resumedNative.lastThreadResume.developerInstructions, null);

  const packaged = await data(current, "start", start(repo, {
    requestId: "v1.4-packaged-transition-row", taskKey: "v1.4-packaged-transition-task",
    profile: "reviewer", prompt: "Complete packaged work before the documented rollback fence."
  }));
  assert.equal(packaged.roleProfile.id, "reviewer");
  assert.equal((await data(current, "wait", { jobId: packaged.jobId, timeoutMs: 12_000 })).status, "completed");
  assert.equal((await data(current, "ack", { jobId: packaged.jobId })).acknowledged, true);
  const beforeRollback = await data(current, "list", { limit: 12 });
  assert.equal(beforeRollback.jobs.some(job => job.roleProfile && ["queued", "running", "unknown"].includes(job.status)), false);
  current.close();

  // Do not start the accepted v1.3 bridge while packaged work is unresolved;
  // it cannot restore the v1.4 instruction snapshot on resume.
  const rollbackClient = await connect(repo, "session-a", "0", bridgeV1_3);
  const rollbackRead = await data(rollbackClient, "result", { jobId: oldJob.jobId });
  assert.equal(rollbackRead.jobId, oldJob.jobId);
  assert.equal(rollbackRead.role, "reviewer");
  assert.equal(rollbackRead.roleProfile, undefined);
});

test("packaged role and selection errors fail before admission while legacy compatibility remains explicit", { timeout: 20_000 }, async (t) => {
  const { repo, connect, lifecycle, grant, fakeStateFile, env } = fixture(t);
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const calls = [
    start(repo, { requestId: "unknown-role", profile: "investigatr" }),
    start(repo, { requestId: "both-selectors", role: "reviewer", profile: "reviewer" }),
    start(repo, { requestId: "writer-researcher", profile: "researcher", permissionProfile: "workspace-write" }),
    start(repo, { requestId: "unsupported-model", profile: "reviewer", model: "gpt-99-unknown" }),
    start(repo, { requestId: "unsupported-effort", profile: "researcher", model: "gpt-6-luna", effort: "ultra" })
  ];
  for (const args of calls) assert.equal((await client.call("start", args)).isError, true);

  const legacy = await data(client, "start", start(repo, {
    requestId: "explicit-legacy", role: "custom-agent", prompt: "Run the compatibility fixture.", model: "gpt-6.2-sol", effort: "medium"
  }));
  assert.equal(legacy.roleProfile, undefined);
  assert.equal((await data(client, "wait", { jobId: legacy.jobId, timeoutMs: 12_000 })).status, "completed");
  const native = JSON.parse(fs.readFileSync(fakeStateFile, "utf8"));
  assert.equal(native.lastThreadStart.model, "gpt-6.2-sol");
  assert.equal(native.lastThreadStart.developerInstructions, null);
  assert.equal(native.lastTurnStart.effort, "medium");

  const collidingLegacy = await data(client, "start", start(repo, {
    requestId: "legacy-profile-collision", role: "reviewer", prompt: "Use the historical reviewer label."
  }));
  assert.equal(collidingLegacy.roleProfile, undefined);
  assert.equal((await data(client, "wait", { jobId: collidingLegacy.jobId, timeoutMs: 12_000 })).status, "completed");
  const legacyPage = await data(client, "result_page", { jobId: collidingLegacy.jobId, offset: 0, limit: 4096 });
  const legacyRow = run(process.execPath, ["--input-type=module", "-e", `
    import * as state from ${JSON.stringify(stateModule.href)};
    const job = state.getCoordinatorJob("session-a", ${JSON.stringify(collidingLegacy.jobId)});
    process.stdout.write(JSON.stringify(job));
  `], { cwd: repo, env });
  assert.equal(legacyRow.status, 0, legacyRow.stderr);
  const row = JSON.parse(legacyRow.stdout);
  const historicalToken = createHash("sha256").update(JSON.stringify({
    jobId: row.id, sessionId: row.sessionId, ownerSessionGeneration: row.ownerSessionGeneration,
    repositoryId: row.repositoryId, worktreeId: row.worktreeId, grantGeneration: row.grantGeneration,
    permissionProfile: row.permissionProfile, status: row.status, threadId: row.threadId, turnId: row.turnId,
    source: legacyPage.provenance, complete: legacyPage.completeness === "complete",
    text: legacyPage.text
  })).digest("hex");
  assert.equal(legacyPage.sourceToken, historicalToken);

  const explicit = await data(client, "start", start(repo, {
    requestId: "explicit-profile-model", profile: "reviewer", prompt: "Review with the explicit supported selection.",
    model: "gpt-6.1-sol", effort: "ultra"
  }));
  assert.equal(explicit.selection.requested.model, "gpt-6.1-sol");
  assert.equal(explicit.selection.requested.effort, "ultra");
  assert.equal(explicit.selection.resolved.model, "gpt-6.1-sol");
  assert.equal(explicit.selection.resolved.effort, "ultra");
  assert.equal(explicit.selection.resolved.modelSource, "request");
  assert.equal((await data(client, "wait", { jobId: explicit.jobId, timeoutMs: 12_000 })).status, "completed");
  const nativeExplicit = JSON.parse(fs.readFileSync(fakeStateFile, "utf8"));
  assert.equal(nativeExplicit.lastThreadStart.model, "gpt-6.1-sol");
  assert.match(nativeExplicit.lastThreadStart.developerInstructions, /Packaged role: reviewer/);
  assert.equal(nativeExplicit.lastTurnStart.model, "gpt-6.1-sol");
  assert.equal(nativeExplicit.lastTurnStart.effort, "ultra");
});

async function data(client, name, args) {
  const result = await client.call(name, args);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent;
}

function waitForFile(filePath, timeoutMs = 10_000) {
  if (fs.existsSync(filePath)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer;
    const watcher = fs.watch(path.dirname(filePath), (_event, filename) => {
      if (filename?.toString() !== path.basename(filePath) || !fs.existsSync(filePath)) return;
      clearTimeout(timer);
      watcher.close();
      resolve();
    });
    watcher.once("error", (error) => {
      clearTimeout(timer);
      watcher.close();
      reject(error);
    });
    timer = setTimeout(() => {
      watcher.close();
      reject(new Error(`Timed out waiting for fixture barrier: ${filePath}`));
    }, timeoutMs);
    if (fs.existsSync(filePath)) {
      clearTimeout(timer);
      watcher.close();
      resolve();
    }
  });
}

test("structured delegation survives a lost client reply, compaction and exact resume", { timeout: 25_000 }, async (t) => {
  const { repo, connect, lifecycle, grant, fakeStateFile } = fixture(t);
  lifecycle("SessionStart");
  grant();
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
  const defaultTurn = JSON.parse(fs.readFileSync(fakeStateFile, "utf8")).lastTurnStart;
  assert.equal(defaultTurn.model, null);
  assert.equal(defaultTurn.effort, null);
  const result = await data(recovered, "result", { jobId: first.jobId });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(result.usage, {
    total: { inputTokens: 7, outputTokens: 3 },
    last: { inputTokens: 7, outputTokens: 3 },
    modelContextWindow: 128000
  });
  assert.deepEqual(result.selection.requested, { model: null, effort: null, provenance: "not-specified" });
  assert.equal(result.selection.turnEffective.provenance, "unknown");
  const firstPage = await data(recovered, "result_page", { jobId: first.jobId, offset: 0, limit: 8 });
  assert.equal(firstPage.jobId, first.jobId);
  assert.equal(firstPage.threadId, first.threadId);
  assert.equal(firstPage.turnId, first.turnId);
  assert.equal(firstPage.completeness, "complete");
  assert.equal(firstPage.output, "available");
  assert.deepEqual(firstPage.nativeEvidence.model, { value: null, provenance: "unknown; supported protocol has no per-turn model field" });
  assert.deepEqual(firstPage.nativeEvidence.identity, { threadId: first.threadId, turnId: first.turnId });
  assert.equal(firstPage.nativeEvidence.status.value, "completed");
  assert.match(firstPage.nativeEvidence.usage.provenance, /not verified turn-only usage/);
  assert.equal(firstPage.offset, 0);
  assert.ok(firstPage.nextOffset <= firstPage.total);
  assert.deepEqual(await data(recovered, "result_page", { jobId: first.jobId, offset: 0, limit: 8 }), firstPage);
  assert.equal((await recovered.call("result_page", { jobId: first.jobId, offset: firstPage.nextOffset,
    limit: 8, sourceToken: "0".repeat(64) })).isError, true);
  let pageOffset = 0;
  let pagedOutput = "";
  do {
    const page = await data(recovered, "result_page", { jobId: first.jobId, offset: pageOffset, limit: 8,
      ...(pageOffset ? { sourceToken: firstPage.sourceToken } : {}) });
    pagedOutput += page.text;
    pageOffset = page.nextOffset;
    if (page.eof) break;
  } while (true);
  assert.equal(pagedOutput, result.modelOutput);
  const log = await data(recovered, "read_log", { jobId: first.jobId, offset: 0 });
  assert.ok(log.nextOffset > 0);
  assert.equal((await data(recovered, "ack", { jobId: first.jobId })).acknowledged, true);

  const resumed = await data(recovered, "resume", { jobId: first.jobId, requestId: "request-2", prompt: "Follow up." });
  const second = await data(recovered, "wait", { jobId: resumed.jobId, timeoutMs: 12_000 });
  assert.equal(second.status, "completed");
  assert.equal(second.threadId, first.threadId);
  assert.notEqual(second.turnId, first.turnId);
});

test("result pages preserve Unicode code points and exact terminal identity", { timeout: 20_000 }, async (t) => {
  const { repo, stateDir, connect, lifecycle, grant } = fixture(t, "unicode-output");
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 12_000 });
  assert.equal(done.status, "completed");
  const pieces = [];
  let offset = 0;
  let sourceToken;
  while (true) {
    const page = await data(client, "result_page", { jobId: job.jobId, offset, limit: 2,
      ...(sourceToken ? { sourceToken } : {}) });
    assert.equal(page.threadId, done.threadId);
    assert.equal(page.turnId, done.turnId);
    assert.equal(page.nativeEvidence.status.value, "completed");
    assert.deepEqual(page.selection.requested, { model: null, effort: null, provenance: "not-specified" });
    sourceToken ??= page.sourceToken;
    pieces.push(page.text);
    assert.equal(Array.from(page.text).length, page.nextOffset - offset);
    offset = page.nextOffset;
    if (page.eof) break;
  }
  assert.equal(pieces.join(""), "A😀é🧪Z");
  assert.equal(offset, 5);
  const db = new DatabaseSync(path.join(stateDir, "state.sqlite"));
  db.prepare("UPDATE worktree_grants SET revoked_at=? WHERE session_id=? AND worktree_id=?")
    .run(new Date().toISOString(), "session-a", done.worktreeId);
  assert.equal((await client.call("result_page", { jobId: job.jobId, offset: 0, limit: 2 })).isError, true);
  db.close();
});

test("result pages recover exact native output, pin page source, and reject revoked grants", { timeout: 20_000 }, async (t) => {
  const { repo, stateDir, connect, lifecycle, grant } = fixture(t);
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 12_000 });
  const db = new DatabaseSync(path.join(stateDir, "state.sqlite"));
  const row = db.prepare("SELECT payload_json FROM jobs WHERE id=?").get(job.jobId);
  const payload = JSON.parse(row.payload_json);
  payload.result.outputCapture = null;
  payload.resultTruncated = true;
  db.prepare("UPDATE jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job.jobId);
  const first = await data(client, "result_page", { jobId: job.jobId, offset: 0, limit: 5 });
  assert.equal(first.provenance, "exact-native-terminal-turn");
  assert.equal(first.completeness, "complete");
  assert.equal(first.nativeStatus, "completed");
  assert.equal(first.threadId, done.threadId);
  assert.equal(first.turnId, done.turnId);
  const next = await data(client, "result_page", { jobId: job.jobId, offset: first.nextOffset,
    limit: 5, sourceToken: first.sourceToken });
  assert.equal(next.sourceToken, first.sourceToken);
  assert.ok(next.text.length > 0);
  db.prepare("UPDATE worktree_grants SET revoked_at=? WHERE session_id=? AND worktree_id=?")
    .run(new Date().toISOString(), "session-a", done.worktreeId);
  assert.equal((await client.call("result_page", { jobId: job.jobId, offset: next.nextOffset,
    limit: 5, sourceToken: first.sourceToken })).isError, true);
  db.close();
});

test("native result recovery rejects a grant generation changed while thread/read is pending", { timeout: 30_000 }, async (t) => {
  const { repo, stateDir, connect, lifecycle, grant, fakeStateFile, nativeReadReachedFile, releaseNativeReadFile } =
    fixture(t, "blocked-native-read");
  lifecycle("SessionStart");
  const originalGrant = grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 12_000 });
  const db = new DatabaseSync(path.join(stateDir, "state.sqlite"));
  let dbOpen = true;
  const row = db.prepare("SELECT payload_json FROM jobs WHERE id=?").get(job.jobId);
  const payload = JSON.parse(row.payload_json);
  payload.result.outputCapture = null;
  payload.resultTruncated = true;
  db.prepare("UPDATE jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job.jobId);

  let settled = false;
  const pending = client.call("result_page", { jobId: job.jobId, offset: 0, limit: 32 })
    .then((response) => { settled = true; return response; });
  try {
    await waitForFile(nativeReadReachedFile);
    assert.ok(fs.readFileSync(nativeReadReachedFile, "utf8"));
    assert.equal(settled, false, "result_page must still be awaiting the exact native read");

    db.prepare("UPDATE worktree_grants SET revoked_at=? WHERE session_id=? AND worktree_id=?")
      .run(new Date().toISOString(), "session-a", done.worktreeId);
    db.close();
    dbOpen = false;
    const renewedGrant = grant();
    assert.equal(renewedGrant.worktreeId, done.worktreeId);
    assert.equal(renewedGrant.grant.sessionId, "session-a");
    assert.equal(renewedGrant.grant.generation, originalGrant.grant.generation + 1);
    fs.writeFileSync(releaseNativeReadFile, "release\n");

    const response = await pending;
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent, undefined);
    assert.doesNotMatch(JSON.stringify(response), /Handled the requested task/);
  } finally {
    if (dbOpen) db.close();
    fs.writeFileSync(releaseNativeReadFile, "release\n");
    await pending.catch(() => {});
  }
});

test("stalled native result recovery is bounded and leaves the task receipt and bridge responsive", { timeout: 20_000 }, async (t) => {
  const { repo, stateDir, connect, lifecycle, grant, fakeStateFile, stalledNativeReadPidFile } =
    fixture(t, "stalled-native-read");
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 12_000 });
  assert.equal(done.status, "completed");
  const beforeResult = await data(client, "result", { jobId: job.jobId });

  const db = new DatabaseSync(path.join(stateDir, "state.sqlite"));
  let dbOpen = true;
  t.after(() => { if (dbOpen) db.close(); });
  const row = db.prepare("SELECT payload_json FROM jobs WHERE id=?").get(job.jobId);
  const payload = JSON.parse(row.payload_json);
  payload.resultTruncated = true;
  db.prepare("UPDATE jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job.jobId);
  const before = db.prepare("SELECT status,payload_json,acknowledged_at FROM jobs WHERE id=?").get(job.jobId);

  const startedAt = Date.now();
  let pageSettled = false;
  const pendingPage = client.call("result_page", { jobId: job.jobId, offset: 0, limit: 32 })
    .then((response) => { pageSettled = true; return response; });
  await waitForFile(stalledNativeReadPidFile);
  const readerPid = Number(fs.readFileSync(stalledNativeReadPidFile, "utf8"));
  assert.ok(Number.isInteger(readerPid) && readerPid > 0);
  assert.equal(pageSettled, false, "native thread/read must be stalled while the bridge handles another request");

  const listed = await data(client, "list", {});
  assert.equal(pageSettled, false, "the bridge must serve list while native thread/read is still pending");
  assert.ok(listed.jobs.some((entry) => entry.jobId === job.jobId && entry.status === "completed"));
  const pageResponse = await pendingPage;
  assert.equal(pageResponse.isError, undefined, JSON.stringify(pageResponse));
  const page = pageResponse.structuredContent;
  assert.equal(page.completeness, "partial");
  assert.equal(page.text, beforeResult.modelOutput.slice(0, 32));
  assert.ok(Date.now() - startedAt < 9_000, "exact native recovery must return within its request and teardown bounds");
  assert.throws(() => process.kill(readerPid, 0), (error) => error?.code === "ESRCH",
    "the exact owned native read process must be reaped");

  const after = db.prepare("SELECT status,payload_json,acknowledged_at FROM jobs WHERE id=?").get(job.jobId);
  assert.deepEqual(after, before);
  const afterResult = await data(client, "result", { jobId: job.jobId });
  assert.equal(afterResult.modelOutput, beforeResult.modelOutput);
  assert.equal(afterResult.status, beforeResult.status);
  db.close();
  dbOpen = false;
});

test("native recovery kills an owned POSIX descendant after its reader leader exits", {
  timeout: 20_000,
  skip: process.platform === "win32" ? "POSIX owned process-group lifecycle" : false
}, async (t) => {
  const { repo, stateDir, connect, lifecycle, grant, nativeReaderChildReadyFile, nativeReaderChildPidsFile } =
    fixture(t, "reader-leader-exits-with-child");
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 12_000 });
  assert.equal(done.status, "completed");

  const db = new DatabaseSync(path.join(stateDir, "state.sqlite"));
  const row = db.prepare("SELECT payload_json FROM jobs WHERE id=?").get(job.jobId);
  const payload = JSON.parse(row.payload_json);
  payload.resultTruncated = true;
  db.prepare("UPDATE jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job.jobId);
  db.close();

  let ownedPids = [];
  const cleanup = () => {
    if (ownedPids.length === 0 && fs.existsSync(nativeReaderChildPidsFile)) {
      ownedPids = fs.readFileSync(nativeReaderChildPidsFile, "utf8").trim().split(/\s+/).map(Number);
    }
    const [readerPid, descendantPid] = ownedPids;
    if (Number.isInteger(readerPid) && readerPid > 0) {
      try { process.kill(-readerPid, "SIGKILL"); } catch {}
    }
    if (Number.isInteger(descendantPid) && descendantPid > 0) {
      try { process.kill(descendantPid, "SIGKILL"); } catch {}
    }
  };

  const startedAt = Date.now();
  const pendingPage = client.call("result_page", { jobId: job.jobId, offset: 0, limit: 32 });
  try {
    await waitForFile(nativeReaderChildReadyFile);
    ownedPids = fs.readFileSync(nativeReaderChildPidsFile, "utf8").trim().split(/\s+/).map(Number);
    assert.equal(ownedPids.length, 2);
    for (const pid of ownedPids) assert.doesNotThrow(() => process.kill(pid, 0));

    const response = await pendingPage;
    assert.equal(response.isError, undefined, JSON.stringify(response));
    assert.equal(response.structuredContent.completeness, "partial");
    assert.ok(Date.now() - startedAt < 9_000, "group cleanup must stay within the native read and teardown bounds");
    for (const pid of ownedPids) {
      assert.throws(() => process.kill(pid, 0), (error) => error?.code === "ESRCH",
        `owned reader process ${pid} must be gone after result recovery returns`);
    }
  } finally {
    cleanup();
    await pendingPage.catch(() => {});
  }
});

for (const scenario of [
  { behavior: "missing-turn-final-with-terminal-answer", expected: "Authoritative terminal answer.", complete: true },
  { behavior: "exact-final-before-missing-turn-final", expected: "Exact notification answer.", complete: true },
  { behavior: "wrong-turn-final-without-terminal-answer", expected: "", complete: false }
]) {
  test(`only exact terminal identity witnesses output for ${scenario.behavior}`, { timeout: 20_000 }, async (t) => {
    const { repo, connect, lifecycle, grant } = fixture(t, scenario.behavior);
    lifecycle("SessionStart");
    grant();
    const client = await connect();
    const job = await data(client, "start", start(repo));
    const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 12_000 });
    assert.equal(done.status, "completed");

    const result = await data(client, "result", { jobId: job.jobId });
    const page = await data(client, "result_page", { jobId: job.jobId, offset: 0, limit: 128 });
    if (scenario.complete) {
      assert.equal(result.outputCompleteness, "complete");
      assert.equal(result.modelOutput, scenario.expected);
      assert.equal(page.provenance, "retained-final-answer");
      assert.equal(page.completeness, "complete");
      assert.equal(page.text, scenario.expected);
    } else {
      assert.equal(result.outputCompleteness, "unknown");
      assert.doesNotMatch(result.modelOutput, /Uncorrelated notification text/);
      assert.equal(page.output, "missing");
      assert.equal(page.completeness, "unavailable");
      assert.equal(page.text, scenario.expected);
    }
    assert.doesNotMatch(page.text, /Uncorrelated notification text/);
  });
}

test("legacy empty output is unknown and a proven retained prefix stays partial", { timeout: 20_000 }, async (t) => {
  const { repo, stateDir, connect, lifecycle, grant } = fixture(t);
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 12_000 });
  const db = new DatabaseSync(path.join(stateDir, "state.sqlite"));
  const row = db.prepare("SELECT payload_json FROM jobs WHERE id=?").get(job.jobId);
  const payload = JSON.parse(row.payload_json);
  payload.threadId = "missing-thread";
  payload.turnId = "missing-turn";
  payload.result = { rawOutput: "", terminalStatus: "completed", outputCapture: null };
  payload.resultTruncated = false;
  db.prepare("UPDATE jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job.jobId);
  const legacy = await data(client, "result_page", { jobId: job.jobId, offset: 0 });
  assert.equal(legacy.output, "missing");
  assert.equal(legacy.completeness, "unavailable");

  payload.threadId = done.threadId;
  payload.turnId = done.turnId;
  payload.result.outputCapture = { source: "app-server-final-answer-item", threadId: done.threadId,
    turnId: done.turnId, complete: true };
  payload.resultTruncated = false;
  db.prepare("UPDATE jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job.jobId);
  const empty = await data(client, "result_page", { jobId: job.jobId, offset: 0 });
  assert.equal(empty.output, "empty");
  assert.equal(empty.completeness, "complete");
  assert.equal(empty.text, "");

  payload.threadId = "missing-thread";
  payload.turnId = "missing-turn";
  payload.result.rawOutput = "retained prefix";
  payload.result.outputCapture = { source: "app-server-final-answer-item", threadId: "missing-thread",
    turnId: "missing-turn", complete: true };
  payload.resultTruncated = true;
  db.prepare("UPDATE jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job.jobId);
  const partial = await data(client, "result_page", { jobId: job.jobId, offset: 0 });
  assert.equal(partial.output, "available");
  assert.equal(partial.completeness, "partial");
  assert.equal(partial.text, "retained prefix");
  assert.ok(done.threadId);
  db.close();
});

test("storage-limited final output keeps a UTF-8-safe witnessed prefix without a marker", { timeout: 30_000 }, async (t) => {
  const { repo, connect, lifecycle, grant } = fixture(t, "storage-limited-unicode");
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 15_000 });
  assert.equal(done.status, "completed");
  const first = await data(client, "result_page", { jobId: job.jobId, offset: 0, limit: 4096 });
  assert.equal(first.provenance, "retained-final-answer");
  assert.equal(first.completeness, "partial");
  assert.equal(first.output, "available");
  assert.equal(first.total, 98_302);
  assert.equal(first.text, "a".repeat(4096));
  assert.doesNotMatch(first.text, /\uFFFD|\[output truncated\]/);
  const last = await data(client, "result_page", { jobId: job.jobId, offset: first.total - 10,
    limit: 10, sourceToken: first.sourceToken });
  assert.equal(last.text, "a".repeat(10));
  assert.equal(last.eof, true);
  assert.equal(last.sourceToken, first.sourceToken);
});

test("shorter partial native recovery does not replace a longer retained answer prefix", { timeout: 30_000 }, async (t) => {
  const { repo, connect, lifecycle, grant } = fixture(t, "storage-limited-native-shorter");
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 15_000 });
  assert.equal(done.status, "completed");
  const first = await data(client, "result_page", { jobId: job.jobId, offset: 0, limit: 4096 });
  assert.equal(first.provenance, "retained-final-answer");
  assert.equal(first.completeness, "partial");
  assert.equal(first.total, 98_302);
  assert.equal(first.text, "a".repeat(4096));
  assert.equal(first.nativeEvidence.status.provenance, "exact-native-terminal-turn");
  const last = await data(client, "result_page", { jobId: job.jobId, offset: first.total - 10,
    limit: 10, sourceToken: first.sourceToken });
  assert.equal(last.text, "a".repeat(10));
  assert.equal(last.eof, true);
  assert.equal(last.sourceToken, first.sourceToken);
});

test("status-only exact native recovery preserves the witnessed retained prefix", { timeout: 20_000 }, async (t) => {
  const { repo, fakeStateFile, stateDir, connect, lifecycle, grant } = fixture(t);
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 12_000 });
  const nativeState = JSON.parse(fs.readFileSync(fakeStateFile, "utf8"));
  const turn = nativeState.threads.flatMap((thread) => thread.turns ?? []).find((item) => item.id === done.turnId);
  assert.ok(turn);
  turn.itemsView = "notLoaded";
  fs.writeFileSync(fakeStateFile, JSON.stringify(nativeState));
  const db = new DatabaseSync(path.join(stateDir, "state.sqlite"));
  const row = db.prepare("SELECT payload_json FROM jobs WHERE id=?").get(job.jobId);
  const payload = JSON.parse(row.payload_json);
  payload.resultTruncated = true;
  db.prepare("UPDATE jobs SET payload_json=? WHERE id=?").run(JSON.stringify(payload), job.jobId);
  const page = await data(client, "result_page", { jobId: job.jobId, offset: 0, limit: 4096 });
  assert.equal(page.provenance, "retained-final-answer");
  assert.equal(page.completeness, "partial");
  assert.equal(page.output, "available");
  assert.equal(page.statusProvenance, "exact-native-terminal-turn");
  assert.equal(page.nativeEvidence.status.value, "completed");
  assert.match(page.text, /Handled the requested task/);
  db.close();
});

test("compact result preview preserves its historical limit without a broken surrogate", { timeout: 20_000 }, async (t) => {
  const { repo, connect, lifecycle, grant } = fixture(t, "preview-surrogate");
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const job = await data(client, "start", start(repo));
  const done = await data(client, "wait", { jobId: job.jobId, timeoutMs: 12_000 });
  const result = await data(client, "result", { jobId: job.jobId });
  assert.equal(result.modelOutput.length, 2_499);
  assert.equal(result.modelOutput, "a".repeat(2_499));
  assert.equal(result.truncated, true);
  assert.ok(done.turnId);
});

test("structured selection is normalized, replayed exactly, and forwarded to native turns", { timeout: 25_000 }, async (t) => {
  const { repo, connect, lifecycle, grant, fakeStateFile } = fixture(t);
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const args = start(repo, { requestId: "selected", model: " SPARK ", effort: "HIGH" });
  const first = await data(client, "start", args);
  assert.deepEqual(first.selection.requested, {
    model: "gpt-5.3-codex-spark", effort: "high", provenance: "request"
  });
  const replay = await data(client, "start", start(repo, {
    requestId: "selected", model: "gpt-5.3-codex-spark", effort: "high"
  }));
  assert.equal(replay.admitted, false);
  assert.equal(replay.jobId, first.jobId);
  assert.equal((await client.call("start", start(repo, {
    requestId: "selected", model: "gpt-5.3-codex-spark", effort: "medium"
  }))).isError, true);
  assert.equal((await client.call("start", start(repo, {
    requestId: "bad-effort", effort: "extreme"
  }))).isError, true);
  assert.equal((await client.call("start", start(repo, {
    requestId: "blank-model", model: "   "
  }))).isError, true);

  assert.equal((await data(client, "wait", { jobId: first.jobId, timeoutMs: 12_000 })).status, "completed");
  const native = JSON.parse(fs.readFileSync(fakeStateFile, "utf8"));
  assert.equal(native.lastTurnStart.model, "gpt-5.3-codex-spark");
  assert.equal(native.lastTurnStart.effort, "high");
  const result = await data(client, "result", { jobId: first.jobId });
  assert.deepEqual(result.selection.requested, {
    model: "gpt-5.3-codex-spark", effort: "high", provenance: "request"
  });
  assert.equal(result.selection.nativeThread.model, "gpt-5.3-codex-spark");
  assert.equal(result.selection.nativeThread.provenance, "thread/start response");
  assert.deepEqual(result.selection.turnEffective, { model: null, effort: null, provenance: "unknown" });

  const resumed = await data(client, "resume", {
    jobId: first.jobId, requestId: "selected-resume", prompt: "Follow up."
  });
  assert.deepEqual(resumed.selection.requested, first.selection.requested);
  assert.equal((await data(client, "wait", { jobId: resumed.jobId, timeoutMs: 12_000 })).status, "completed");
  const latest = JSON.parse(fs.readFileSync(fakeStateFile, "utf8")).lastTurnStart;
  assert.equal(latest.threadId, result.threadId);
  assert.equal(latest.model, "gpt-5.3-codex-spark");
  assert.equal(latest.effort, "high");
});

test("exact resume refuses a changed admitted source revision", { timeout: 15_000 }, async (t) => {
  const { repo, connect, lifecycle, grant } = fixture(t);
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const original = await data(client, "start", start(repo));
  assert.equal((await data(client, "wait", { jobId: original.jobId, timeoutMs: 12_000 })).status, "completed");
  run("git", ["commit", "--allow-empty", "-m", "new source revision"], { cwd: repo });
  const resumed = await client.call("resume", {
    jobId: original.jobId, requestId: "changed-source-resume", prompt: "Continue."
  });
  assert.equal(resumed.isError, true);
  assert.match(resumed.content[0].text, /original admitted source revision/);
});

test("MCP rejects scope escape, privilege escalation and another session's job", { timeout: 15_000 }, async (t) => {
  const { root, repo, other, unrelated, stateDir, connect, lifecycle, grant } = fixture(t);
  const outside = path.join(repo, "outside");
  fs.symlinkSync(other, outside, "dir");
  lifecycle("SessionStart");
  grant();
  lifecycle("SessionStart", repo, "session-b");
  grant(repo, "session-b");
  lifecycle("SessionStart", other);
  const owner = await connect();
  for (const worktree of [other, unrelated, outside, path.join(repo, "..") + "/../", "relative"]) {
    assert.equal((await owner.call("start", start(worktree))).isError, true);
  }
  assert.equal((await owner.call("start", start(repo, { permissionProfile: "workspace-write" }))).isError, true);
  const writeEnabled = await connect(repo, "session-a", "1");
  const reviewerWrite = await writeEnabled.call("start", start(repo, { role: "reviewer", permissionProfile: "workspace-write" }));
  assert.equal(reviewerWrite.isError, true);
  assert.equal((await owner.call("start", start(repo, { shell: "echo ignored" }))).isError, true);

  const job = await data(owner, "start", start(repo));
  const otherSession = await connect(repo, "session-b");
  const sameCoordinatorElsewhere = await connect(other);
  assert.deepEqual((await data(otherSession, "list", {})).jobs, []);
  assert.equal((await otherSession.call("get", { jobId: job.jobId })).isError, true);
  assert.equal((await otherSession.call("cancel", { jobId: job.jobId, operationId: "cancel-1" })).isError, true);
  assert.equal((await data(sameCoordinatorElsewhere, "get", { jobId: job.jobId })).jobId, job.jobId);
  assert.equal((await sameCoordinatorElsewhere.call("start", start(other))).isError, true);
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

test("concurrent MCP admission and exact controls replay only their durable result", { timeout: 35_000 }, async (t) => {
  const { repo, connect, lifecycle, grant } = fixture(t, "interruptible-slow-task");
  lifecycle("SessionStart");
  grant();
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
  const deadline = Date.now() + 12_000;
  let job = await data(first, "get", { jobId });
  while (!job.turnId && Date.now() < deadline) {
    await delay(50);
    job = await data(first, "get", { jobId });
  }
  assert.ok(job.turnId, JSON.stringify({ status: job.status, threadId: job.threadId, turnId: job.turnId }));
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
  const { repo, connect, lifecycle, grant } = fixture(t, "provider-injection-text");
  lifecycle("SessionStart");
  grant();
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

test("cancel before native IDs can retry once the exact turn becomes available", { timeout: 45_000 }, async (t) => {
  const { repo, connect, lifecycle, fakeStateFile, grant } = fixture(t, "delayed-interruptible-turn-reply");
  lifecycle("SessionStart");
  grant();
  const client = await connect();
  const { jobId } = await data(client, "start", start(repo));

  let nativeTurn;
  const launchDeadline = Date.now() + 12_000;
  while (!nativeTurn && Date.now() < launchDeadline) {
    try {
      nativeTurn = JSON.parse(fs.readFileSync(fakeStateFile, "utf8")).lastTurnStart;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    if (!nativeTurn) await delay(20);
  }
  assert.ok(nativeTurn, JSON.stringify({ expected: "fake Codex received turn/start", job: await data(client, "get", { jobId }) }));

  const first = await data(client, "cancel", { jobId, operationId: "before-native-reply" });
  assert.equal(first.status, "running");
  assert.equal(first.interrupt, "not-attempted");
  assert.equal(first.turnId, null);
  fs.writeFileSync(`${fakeStateFile}.release-turn`, "release\n");

  let running = await data(client, "get", { jobId });
  const replyDeadline = Date.now() + 12_000;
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

test("shared store scopes writer exclusion while separately granted brokers make progress", { timeout: 45_000 }, async (t) => {
  const { repo, other, unrelated, connect, lifecycle, grant } = fixture(t, "interruptible-slow-task", true);
  lifecycle("SessionStart");
  for (const cwd of [repo, other, unrelated]) grant(cwd, "session-a", "workspace-write");
  const owner = await connect(repo, "session-a", "1");
  const writable = { role: "implementer", permissionProfile: "workspace-write", taskKey: "alpha" };
  const main = await data(owner, "start", start(repo, { ...writable, requestId: "main" }));
  assert.equal((await owner.call("start", start(other, {
    ...writable, requestId: "same-task", role: "another-writer"
  }))).isError, true);
  assert.equal((await owner.call("start", start(repo, {
    ...writable, requestId: "same-worktree", taskKey: "beta"
  }))).isError, true);

  const [sibling, separate] = await Promise.all([
    data(owner, "start", start(other, { ...writable, requestId: "sibling", taskKey: "beta" })),
    data(owner, "start", start(unrelated, { ...writable, requestId: "separate" }))
  ]);
  const jobs = [main, sibling, separate];
  const activeDeadline = Date.now() + 12_000;
  let active;
  do {
    active = await Promise.all(jobs.map(job => data(owner, "get", { jobId: job.jobId })));
    if (active.every(job => job.status === "running" && job.turnId)) break;
    await delay(50);
  } while (Date.now() < activeDeadline);
  assert.ok(active.every(job => job.status === "running" && job.turnId),
    JSON.stringify({ expected: "all three worktree brokers progressed to native turns concurrently",
      jobs: active.map(({ jobId, status, threadId, turnId }) => ({ jobId, status, threadId, turnId })) }));

  let page = await data(owner, "list", { limit: 1 });
  const discovered = [];
  while (page.jobs.length) {
    discovered.push(...page.jobs);
    if (!page.nextCursor) break;
    assert.ok(discovered.length < 4, "cursor advances");
    page = await data(owner, "list", { limit: 1, cursor: page.nextCursor });
  }
  assert.deepEqual(new Set(discovered.map(j => j.jobId)), new Set([main.jobId, sibling.jobId, separate.jobId]));
  assert.equal(new Set(discovered.map(j => j.worktreeId)).size, 3);
  assert.equal(new Set(discovered.map(j => j.repositoryId)).size, 2);
  assert.ok(discovered.every(j => j.role === "implementer" && j.taskKey));

  for (const job of jobs) {
    const outcome = await data(owner, "wait", { jobId: job.jobId, timeoutMs: 12000 });
    assert.equal(outcome.status, "completed");
    assert.ok(outcome.threadId && outcome.turnId);
  }
  const compact = lifecycle("PreCompact");
  assert.match(compact, new RegExp(main.jobId));
  assert.match(compact, new RegExp(sibling.jobId));
  lifecycle("SessionEnd");
  lifecycle("SessionStart");
  const resumed = await connect(other, "session-a", "1");
  for (const job of jobs) {
    assert.equal((await data(resumed, "result", { jobId: job.jobId })).status, "completed");
  }
});

test("a reused worktree path requires a new operator grant", { timeout: 20_000 }, async (t) => {
  const { repo, other, connect, lifecycle, grant, shutdown } = fixture(t);
  lifecycle("SessionStart");
  grant(other);
  const owner = await connect();
  const original = await data(owner, "start", start(other));
  assert.equal((await data(owner, "wait", { jobId: original.jobId, timeoutMs: 8000 })).status, "completed");
  shutdown(other);
  checkedGit(repo, "worktree", "remove", other);
  checkedGit(repo, "worktree", "add", other, "other");
  assert.equal((await owner.call("start", start(other, { requestId: "replacement" }))).isError, true);
  assert.equal((await owner.call("resume", { jobId: original.jobId, requestId: "stale-resume", prompt: "Follow up." })).isError, true);
  assert.equal((await data(owner, "result", { jobId: original.jobId })).status, "completed");
  assert.equal((await data(owner, "ack", { jobId: original.jobId })).acknowledged, true);
  grant(other);
  const replacement = await data(owner, "start", start(other, { requestId: "replacement" }));
  assert.notEqual(replacement.worktreeId, original.worktreeId);
  assert.equal((await data(owner, "wait", { jobId: replacement.jobId, timeoutMs: 8000 })).status, "completed");
});

function simulation(cwd, env, source) {
  return run(process.execPath, ["--input-type=module", "-e", `
    import * as state from ${JSON.stringify(stateModule.href)};
    const cwd = process.cwd();
    const ownerSessionId = "session-a";
    function admit(jobId, target = cwd) {
      const session = state.getSessionOwner(target, ownerSessionId);
      const scope = state.getWorktreeGrant(target, ownerSessionId);
      return state.admitJob(target, {
        requestId: jobId, taskKey: jobId, role: "reviewer", ownerSessionId,
        ownerSessionGeneration: session.generation, worktreeRoot: target,
        repositoryId: scope.repositoryId, worktreeId: scope.worktreeId,
        grantGeneration: scope.grant.grantGeneration,
        job: { id: jobId, workspaceRoot: target, sessionId: ownerSessionId, permissionProfile: "read-only", write: false },
        request: { cwd: target, delegated: true, prompt: "Read synthetic input." }
      }).job;
    }
    ${source}
  `], { cwd, env });
}

test("omitted selections replay an existing v1.1 request receipt", { timeout: 15_000 }, async (t) => {
  const { repo, connect, lifecycle, grant, env } = fixture(t);
  lifecycle("SessionStart");
  grant();
  const seeded = simulation(repo, env, `
    const session = state.getSessionOwner(cwd, ownerSessionId);
    const scope = state.getWorktreeGrant(cwd, ownerSessionId);
    const prior = state.admitJob(cwd, {
      requestId: "v1.1-request", taskKey: "v1.1-task", role: "reviewer", ownerSessionId,
      ownerSessionGeneration: session.generation, worktreeRoot: cwd,
      repositoryId: scope.repositoryId, worktreeId: scope.worktreeId,
      grantGeneration: scope.grant.grantGeneration,
      job: { id: "v1.1-job", workspaceRoot: cwd, sessionId: ownerSessionId, permissionProfile: "read-only", write: false },
      request: { cwd, prompt: "Legacy default request.", write: false, resumeThreadId: null, delegated: true }
    }).job;
    process.stdout.write(prior.id);
  `);
  assert.equal(seeded.status, 0, seeded.stderr);
  assert.equal(seeded.stdout, "v1.1-job");

  const client = await connect();
  const replay = await data(client, "start", start(repo, {
        requestId: "v1.1-request", taskKey: "v1.1-task", role: "reviewer", prompt: "Legacy default request."
  }));
  assert.equal(replay.admitted, false);
  assert.equal(replay.jobId, "v1.1-job");
  assert.deepEqual(replay.selection.requested, { model: null, effort: null, provenance: "not-specified" });
});

function ageUnsettledJob(cwd, env, id) {
  const result = run(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    import { resolveStateFile } from ${JSON.stringify(stateModule.href)};
    const db = new DatabaseSync(resolveStateFile(process.cwd()));
    const older = Date.now() - 90_000;
    const updated = db.prepare("UPDATE jobs SET updated_at = ?, heartbeat_at = ? WHERE id = ?")
      .run(new Date(older).toISOString(), older, ${JSON.stringify(id)});
    if (updated.changes !== 1) throw Error("Missing test job");
    db.close();
  `], { cwd, env });
  assert.equal(result.status, 0, result.stderr);
}

// Pure work, not waiting: every admit, claim and update opens and syncs the shared store, and
// every simulation, hook and grant starts a node process. The test has nothing to wait for, so
// its 20 s limit is only a hang guard. Under heavy CPU load the cost of that work, not a hang,
// used to exceed it, so the work is kept to what the pagination assertions need: three unread
// results per worktree, seeded in one process, give three pages of three, three, and one.
const UNREAD_PER_WORKTREE = 3;

test("unclaimed launch intent and older unread results survive paginated recovery", { timeout: 20_000 }, async (t) => {
  const { repo, other, env, connect, lifecycle, grant, fakeStateFile } = fixture(t);
  lifecycle("SessionStart");
  grant();
  grant(other);
  const disappeared = simulation(repo, env, 'admit("before-spawn"); process.exit(73);');
  assert.equal(disappeared.status, 73, disappeared.stderr);
  ageUnsettledJob(repo, env, "before-spawn");
  const seeded = simulation(repo, env, `
    for (const target of [${JSON.stringify(repo)}, ${JSON.stringify(other)}]) {
      for (let i = 0; i < ${UNREAD_PER_WORKTREE}; i++) {
        const job = admit("unread-" + target.split("/").pop() + "-" + i, target);
        const ownerId = "fixture-worker-" + i;
        const claim = state.claimJob(target, job.id, ownerId);
        if (!claim.claimed) throw Error("Fixture claim failed");
        state.updateJob(target, job.id, { status: "completed", completedAt: new Date().toISOString(),
          result: { rawOutput: "retained fixture result" } }, { ownerId, ownerGeneration: claim.ownerGeneration, authoritativeTerminal: true });
      }
    }
  `);
  assert.equal(seeded.status, 0, seeded.stderr);
  lifecycle("SessionEnd");
  assert.match(lifecycle("SessionStart"), /before-spawn/);
  const client = await connect(other);
  let page = await data(client, "list", { limit: 3 });
  assert.equal(page.jobs[0].jobId, "before-spawn");
  assert.equal(page.jobs[0].status, "unknown");
  const seen = new Set();
  const expectedJobs = 1 + 2 * UNREAD_PER_WORKTREE;
  for (;;) {
    for (const job of page.jobs) {
      assert.ok(!seen.has(job.jobId), "cursor does not return the same job twice");
      seen.add(job.jobId);
    }
    if (!page.nextCursor) break;
    assert.ok(seen.size <= expectedJobs);
    page = await data(client, "list", { limit: 3, cursor: page.nextCursor });
  }
  assert.equal(seen.size, expectedJobs);
  const settled = await data(client, "reconcile", { jobId: "before-spawn" });
  assert.equal(settled.disposition, "not-dispatched");
  assert.equal(fs.existsSync(fakeStateFile), false);
});

test("native task and review starts stop before dispatch when authorization fails", async (t) => {
  const { repo, env, fakeStateFile } = fixture(t);
  const checked = simulation(repo, env, `
    import assert from "node:assert/strict";
    import { runAppServerReview, runAppServerTurn } from ${JSON.stringify(nativeModule.href)};
    let checks = 0;
    const beforeTurnStart = ({ threadId }) => {
      assert.ok(threadId);
      checks++;
      throw new Error("Dispatch denied by fixture");
    };
    const refused = { message: "Dispatch denied by fixture", requestNotSent: true };
    await assert.rejects(runAppServerTurn(cwd, {
      prompt: "Read a synthetic fixture.", sandbox: "read-only", beforeTurnStart
    }), refused);
    await assert.rejects(runAppServerReview(cwd, {
      target: { type: "uncommittedChanges" }, beforeTurnStart
    }), refused);
    assert.equal(checks, 2);
  `);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(fs.readFileSync(fakeStateFile, "utf8")).nextTurnId, 1);
});

test("expired writer cannot dispatch or admit a replacement until it proves no native start", async (t) => {
  const { repo, env, fakeStateFile } = fixture(t);
  const checked = simulation(repo, env, `
    import assert from "node:assert/strict";
    import { DatabaseSync } from "node:sqlite";
    import { runTrackedJob } from ${JSON.stringify(trackedModule.href)};
    import { runAppServerTurn } from ${JSON.stringify(nativeModule.href)};
    const job = { id: "suspended-writer", workspaceRoot: cwd, write: true };
    const replacement = { ...job, id: "replacement-writer" };
    const start = (id, ownerContext) => runAppServerTurn(cwd, {
      prompt: "Edit a synthetic fixture.", sandbox: "workspace-write",
      beforeTurnStart() {
        const { authorized, reason } = state.authorizeJobDispatch(cwd, id, ownerContext);
        if (!authorized) throw new Error(reason);
      }
    });
    await assert.rejects(runTrackedJob(job, async (ownerContext) => {
      const db = new DatabaseSync(state.resolveStateFile(cwd));
      db.prepare("UPDATE jobs SET heartbeat_at=? WHERE id=?").run(Date.now() - 90_000, job.id);
      db.close();
      const lateProgress = state.updateJob(cwd, job.id, { phase: "late-progress" }, ownerContext);
      assert.equal(lateProgress.updated, false);
      assert.equal(lateProgress.job.status, "unknown");
      assert.throws(() => state.settleUnknownJob(cwd, job.id, {
        disposition: "abandoned", evidence: "Our fixture cannot prove quiescence", confirmAbandon: true
      }), /claimed/);
      assert.throws(() => state.upsertJob(cwd, replacement), /unresolved writer/);
      return start(job.id, ownerContext);
    }), { message: "not-running", requestNotSent: true });
    assert.equal(state.getJob(cwd, job.id).status, "failed");
    const result = await runTrackedJob(replacement, async (ownerContext) => {
      const native = await start(replacement.id, ownerContext);
      return { exitStatus: native.status, terminalStatus: native.turn.status,
        threadId: native.threadId, turnId: native.turnId };
    });
    assert.equal(result.terminalStatus, "completed");
    assert.equal(state.getJob(cwd, replacement.id).status, "completed");
  `);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(fs.readFileSync(fakeStateFile, "utf8")).turnStartCount, 1);
});

test("log append failure preserves the tracked native terminal receipt", (t) => {
  const { repo, env } = fixture(t);
  const completed = simulation(repo, env, `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { createJobLogFile, runTrackedJob } from ${JSON.stringify(trackedModule.href)};
    const job = { id: "log-write-failure", workspaceRoot: cwd, title: "Test log failure" };
    const logFile = createJobLogFile(cwd, job.id, job.title);
    const execution = { exitStatus: 0, terminalStatus: "completed", threadId: "thread-exact",
      turnId: "turn-exact", payload: { rawOutput: "retained" }, rendered: "retained" };
    const returned = await runTrackedJob(job, async () => {
      fs.unlinkSync(logFile);
      fs.mkdirSync(logFile);
      return execution;
    }, { logFile });
    const saved = state.getJob(cwd, job.id);
    assert.deepEqual(returned, execution);
    assert.equal(saved.status, "completed");
    assert.equal(saved.threadId, execution.threadId);
    assert.equal(saved.turnId, execution.turnId);
    assert.deepEqual(saved.result, execution.payload);
  `);
  assert.equal(completed.status, 0, completed.stderr);
  assert.match(completed.stderr, /Job log write failed/);
});

for (const stage of ["native-start", "native-completion"]) {
  test(`reconcile exact terminal outcome after worker exits at ${stage}`, { timeout: 20_000 }, async (t) => {
    const { repo, env, fakeStateFile, connect, lifecycle, grant } = fixture(t, stage === "native-start" ? "interruptible-slow-task" : undefined);
    lifecycle("SessionStart");
    grant();
    const jobId = `crash-${stage}`;
    const crashed = simulation(repo, env, `
      import { createJobProgressUpdater, runTrackedJob } from ${JSON.stringify(trackedModule.href)};
      import { runAppServerTurn } from ${JSON.stringify(nativeModule.href)};
      const job = admit(${JSON.stringify(jobId)});
      await runTrackedJob(job, async (ownerContext) => {
        const progress = createJobProgressUpdater(cwd, job.id, { ownerContext });
        const result = await runAppServerTurn(cwd, {
          prompt: "Read a synthetic fixture.", sandbox: "read-only", persistThread: true,
          durable: true, requireBroker: true, expectedWorkspace: cwd,
          onProgress(event) {
            progress(event);
            if (${JSON.stringify(stage)} === "native-start" && event?.turnId) process.exit(74);
          }
        });
        if (result.turn?.status !== "completed") throw Error("No native completion witness");
        process.exit(75);
      });
    `);
    assert.equal(crashed.status, stage === "native-start" ? 74 : 75, crashed.stderr);
    ageUnsettledJob(repo, env, jobId);
    const client = await connect();
    const unknown = await data(client, "get", { jobId });
    assert.equal(unknown.status, "unknown");
    assert.ok(unknown.threadId && unknown.turnId);
    const deadline = Date.now() + 10000;
    let observed;
    do {
      observed = await data(client, "reconcile", { jobId });
      if (observed.status === "unknown") await delay(350);
    } while (observed.status === "unknown" && Date.now() < deadline);
    assert.equal(observed.status, "completed");
    assert.equal(observed.threadId, unknown.threadId);
    assert.equal(observed.turnId, unknown.turnId);
    assert.equal(observed.disposition, "native-terminal");
    assert.match((await data(client, "result", { jobId })).modelOutput, /Handled the requested task/);
    const nativeState = JSON.parse(fs.readFileSync(fakeStateFile, "utf8"));
    nativeState.threads = [];
    fs.writeFileSync(fakeStateFile, JSON.stringify(nativeState));
    const page = await data(client, "result_page", { jobId, offset: 0, limit: 4096 });
    assert.equal(page.provenance, "settled-native-terminal");
    assert.equal(page.completeness, "complete");
    assert.match(page.text, /Handled the requested task/);
  });
}
