import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import {
  acknowledgeJob,
  acknowledgeCoordinatorJob,
  admitJob,
  abandonBrokerStartup,
  attachSession,
  authorizeJobDispatch,
  beginBrokerStartup,
  beginJobOperation,
  claimJob,
  completeJobOperation,
  clearBrokerSession,
  detachSession,
  getConfig,
  getWorktreeIdentity,
  getWorktreeGrant,
  grantWorktree,
  listCoordinatorJobs,
  listWorktreeGrants,
  settleUnknownJob,
  getBrokerSession,
  getCoordinatorJob,
  getJob,
  getSessionOwner,
  heartbeatJob,
  listJobs,
  requestJobCancel,
  resolveJobsDir,
  resolveStateDir,
  resolveStateFile,
  setConfig,
  heartbeatBrokerSession,
  publishBrokerSession,
  updateJob,
  upsertJob
} from "../plugins/codex/scripts/lib/state.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  MAX_JOB_LOG_BYTES,
  MAX_JOB_RENDERED_BYTES,
  MAX_JOB_RESULT_BYTES,
  runTrackedJob
} from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

const modulePath = fileURLToPath(new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url));

function usePluginData() {
  const pluginDataDir = makeTempDir();
  const stateDir = path.join(pluginDataDir, "installation-state");
  const ownedWorkspaces = [];
  const prior = process.env.CLAUDE_PLUGIN_DATA;
  const priorStateRoot = process.env.CODEX_COMPANION_STATE_DIR;
  const priorLegacyRoot = process.env.CODEX_COMPANION_LEGACY_STATE_DIR;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;
  process.env.CODEX_COMPANION_STATE_DIR = stateDir;
  process.env.CODEX_COMPANION_LEGACY_STATE_DIR = path.join(pluginDataDir, "explicit-legacy-root");
  const cleanup = () => {
    if (prior == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = prior;
    }
    if (priorStateRoot == null) delete process.env.CODEX_COMPANION_STATE_DIR;
    else process.env.CODEX_COMPANION_STATE_DIR = priorStateRoot;
    if (priorLegacyRoot == null) delete process.env.CODEX_COMPANION_LEGACY_STATE_DIR;
    else process.env.CODEX_COMPANION_LEGACY_STATE_DIR = priorLegacyRoot;
    for (const workspace of ownedWorkspaces) fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(pluginDataDir, { recursive: true, force: true });
  };
  cleanup.workspace = () => {
    const workspace = makeTempDir();
    initGitRepo(workspace);
    run("git", ["commit", "--allow-empty", "-m", "test base"], { cwd: workspace });
    ownedWorkspaces.push(workspace);
    return workspace;
  };
  return cleanup;
}

function legacySuffix(workspace) {
  const root = fs.realpathSync.native(workspace);
  const slugSource = path.basename(root) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return `${slug}-${hash}`;
}

function legacyStateDir(workspace) {
  return path.join(process.env.CODEX_COMPANION_LEGACY_STATE_DIR, legacySuffix(workspace));
}

function admission(workspace, overrides = {}) {
  const id = overrides.id ?? "job-1";
  const requestId = overrides.requestId ?? "request-1";
  const identity = getWorktreeIdentity(workspace);
  const repositoryRoot = overrides.repositoryRoot ?? identity.repositoryRoot;
  const worktreeRoot = overrides.worktreeRoot ?? identity.workspaceRoot;
  const taskKey = overrides.taskKey ?? "task-1";
  const role = overrides.role ?? "implementer";
  return {
    requestId,
    repositoryRoot,
    worktreeRoot,
    repositoryId: identity.repositoryId,
    worktreeId: identity.worktreeId,
    taskKey,
    role,
    ...(overrides.ownerSessionId ? { ownerSessionId: overrides.ownerSessionId } : {}),
    ...(overrides.ownerSessionGeneration != null ? { ownerSessionGeneration: overrides.ownerSessionGeneration } : {}),
    ...(overrides.grantGeneration != null ? { grantGeneration: overrides.grantGeneration } : {}),
    job: { id, title: "Synthetic job", sessionId: overrides.ownerSessionId ?? null },
    request: { prompt: overrides.prompt ?? "synthetic fixture prompt" }
  };
}

function runNodeScript(source, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source, ...args], {
      cwd: options.cwd,
      env: childEnvironment(options),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (value) => { stdout += value; });
    child.stderr.setEncoding("utf8").on("data", (value) => { stderr += value; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function childEnvironment(options = {}) {
  const env = { ...process.env, ...(options.env ?? {}), NODE_NO_WARNINGS: "1" };
  for (const key of options.unsetEnv ?? []) delete env[key];
  return env;
}

function childApiScript(body) {
  return `import * as store from ${JSON.stringify(pathToFileURL(modulePath).href)};\n${body}`;
}

function crashAfterLegacyIndexCleanup(workspace, indexFile) {
  const source = `import fs from "node:fs"; import path from "node:path"; const original=fs.rmSync; fs.rmSync=function(target,...args){const result=original(target,...args);if(path.resolve(target)===path.resolve(process.argv[2]))process.exit(73);return result}; const store=await import(${JSON.stringify(pathToFileURL(modulePath).href)}); store.listJobs(process.argv[1]);`;
  return runNodeScript(source, [workspace, indexFile]);
}

test("state path is one private installation SQLite file with worktree-scoped jobs and config", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = resolveStateDir(workspace);
    assert.equal(resolveStateFile(workspace), path.join(stateDir, "state.sqlite"));
    setConfig(workspace, "stopReviewGate", true);
    assert.equal(getConfig(workspace).stopReviewGate, true);
    assert.equal(fs.statSync(resolveStateFile(workspace)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    const sibling = cleanup.workspace();
    assert.equal(resolveStateFile(sibling), resolveStateFile(workspace));
    assert.equal(getConfig(sibling).stopReviewGate, false);
  } finally {
    cleanup();
  }
});

test("Git identity rejects an unregistered copy of a worktree .git pointer", () => {
  const cleanup = usePluginData();
  const outside = makeTempDir();
  let workspace;
  let linked;
  try {
    workspace = cleanup.workspace();
    linked = path.join(outside, "linked-worktree");
    const added = run("git", ["worktree", "add", "--detach", linked, "HEAD"], { cwd: workspace });
    assert.equal(added.status, 0, added.stderr);
    const copied = path.join(outside, "copied-pointer");
    fs.mkdirSync(copied);
    fs.copyFileSync(path.join(linked, ".git"), path.join(copied, ".git"));
    assert.throws(() => getWorktreeIdentity(copied), /registered Git worktree identity/);
  } finally {
    if (linked && workspace) run("git", ["worktree", "remove", "--force", linked], { cwd: workspace });
    fs.rmSync(outside, { recursive: true, force: true });
    cleanup();
  }
});

test("fallback state resolves below the user's durable Codex data directory", () => {
  const prior = process.env.CLAUDE_PLUGIN_DATA;
  const priorStateRoot = process.env.CODEX_COMPANION_STATE_DIR;
  const priorLegacyRoot = process.env.CODEX_COMPANION_LEGACY_STATE_DIR;
  const priorProfile = process.env.CODEX_COMPANION_TRUST_PROFILE;
  delete process.env.CLAUDE_PLUGIN_DATA;
  delete process.env.CODEX_COMPANION_STATE_DIR;
  delete process.env.CODEX_COMPANION_LEGACY_STATE_DIR;
  delete process.env.CODEX_COMPANION_TRUST_PROFILE;
  const workspace = makeTempDir();
  const priorTestContext = process.env.NODE_TEST_CONTEXT;
  try {
    // Resolving the real path is safe here: nothing below opens or writes it.
    delete process.env.NODE_TEST_CONTEXT;
    const stateDir = resolveStateDir(workspace);
    assert.equal(stateDir.startsWith(path.join(os.homedir(), ".codex", "state", "codex-companion")), true);
    assert.equal(stateDir.startsWith(os.tmpdir()), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    if (priorTestContext != null) process.env.NODE_TEST_CONTEXT = priorTestContext;
    if (prior == null) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = prior;
    if (priorStateRoot == null) delete process.env.CODEX_COMPANION_STATE_DIR;
    else process.env.CODEX_COMPANION_STATE_DIR = priorStateRoot;
    if (priorLegacyRoot == null) delete process.env.CODEX_COMPANION_LEGACY_STATE_DIR;
    else process.env.CODEX_COMPANION_LEGACY_STATE_DIR = priorLegacyRoot;
    if (priorProfile == null) delete process.env.CODEX_COMPANION_TRUST_PROFILE;
    else process.env.CODEX_COMPANION_TRUST_PROFILE = priorProfile;
  }
});

test("legacy JSON migration is backed up, transactional, and refuses active jobs until quiescent", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = legacyStateDir(workspace);
    const jobsDir = path.join(stateDir, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    const legacy = {
      version: 1,
      config: { stopReviewGate: true },
      jobs: [
        { id: "job-done", status: "completed", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z", logFile: path.join(jobsDir, "job-done.log") },
        { id: "job-active", status: "running", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z" }
      ]
    };
    const legacyPath = path.join(stateDir, "state.json");
    fs.writeFileSync(legacyPath, `${JSON.stringify(legacy, null, 2)}\n`);
    fs.writeFileSync(path.join(jobsDir, "job-done.json"), JSON.stringify({ ...legacy.jobs[0], result: "retained" }));
    fs.writeFileSync(path.join(jobsDir, "job-active.json"), JSON.stringify(legacy.jobs[1]));
    fs.writeFileSync(path.join(jobsDir, "job-done.log"), "fixture log\n");

    assert.throws(() => listJobs(workspace), /queued or running jobs/);
    const emptyDb = new DatabaseSync(resolveStateFile(workspace));
    assert.equal(emptyDb.prepare("PRAGMA user_version").get().user_version, 2);
    assert.equal(emptyDb.prepare("SELECT COUNT(*) AS count FROM jobs").get().count, 0);
    emptyDb.close();
    legacy.jobs[1].status = "failed";
    fs.writeFileSync(legacyPath, `${JSON.stringify(legacy, null, 2)}\n`);
    fs.writeFileSync(path.join(jobsDir, "job-active.json"), JSON.stringify(legacy.jobs[1]));

    assert.equal(getConfig(workspace).stopReviewGate, true);
    assert.equal(getJob(workspace, "job-done").result, "retained");
    assert.equal(getJob(workspace, "job-active").status, "failed");
    const backupDir = path.join(resolveStateDir(workspace), "legacy-backups", getWorktreeIdentity(workspace).worktreeId, "state-json-backup");
    assert.equal(fs.existsSync(path.join(backupDir, "state.json")), true);
    assert.equal(fs.existsSync(path.join(backupDir, "job-done.json")), true);
    assert.equal(fs.existsSync(legacyPath), false);
    assert.equal(fs.existsSync(path.join(jobsDir, "job-done.json")), false);
    assert.equal(fs.readFileSync(path.join(jobsDir, "job-done.log"), "utf8"), "fixture log\n");
    assert.equal(fs.existsSync(path.join(backupDir, "migration-complete")), true);
  } finally {
    cleanup();
  }
});

test("migration rejects active orphan job records and recovers an empty database from an interrupted initialization", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = legacyStateDir(workspace);
    const jobsDir = path.join(stateDir, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ jobs: [], config: {} }));
    fs.writeFileSync(path.join(jobsDir, "orphan-running.json"), JSON.stringify({ id: "orphan-running", status: "running" }));
    assert.throws(() => listJobs(workspace), /queued or running jobs/);
    fs.rmSync(path.join(jobsDir, "orphan-running.json"));
    const partialBackup = path.join(resolveStateDir(workspace), "legacy-backups", getWorktreeIdentity(workspace).worktreeId, "state-json-backup");
    fs.mkdirSync(partialBackup, { recursive: true });
    fs.writeFileSync(path.join(partialBackup, "partial"), "interrupted copy");
    assert.deepEqual(listJobs(workspace), []);
    assert.equal(fs.existsSync(path.join(partialBackup, "partial")), false);
    assert.equal(fs.existsSync(path.join(partialBackup, "backup-complete")), true);
  } finally {
    cleanup();
  }
});

test("concurrent first accesses serialize legacy import and cleanup", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = legacyStateDir(workspace);
    const installationStateDir = resolveStateDir(workspace);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(installationStateDir, { recursive: true });
    const initialDb = new DatabaseSync(resolveStateFile(workspace));
    assert.equal(initialDb.prepare("PRAGMA user_version").get().user_version, 0);
    assert.equal(initialDb.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
    initialDb.close();
    fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({
      config: {}, jobs: [{ id: "concurrent-migration-job", status: "completed", result: "single import" }]
    }));
    const startFile = path.join(installationStateDir, "concurrent-first-open.start");
    const readyFiles = ["left", "right"].map((side) => path.join(installationStateDir, `concurrent-first-open.${side}.ready`));
    const source = childApiScript(`
      import fs from "node:fs";
      const workspace = process.argv[1];
      const readyFile = process.argv[2];
      const startFile = process.argv[3];
      fs.writeFileSync(readyFile, "ready");
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(startFile)) {
        if (Date.now() >= deadline) throw new Error("Timed out waiting for concurrent-open test gate.");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const jobs = store.listJobs(workspace);
      process.stdout.write(JSON.stringify(jobs.map((job) => job.id)));
    `);
    const leftPromise = runNodeScript(source, [workspace, readyFiles[0], startFile]);
    const rightPromise = runNodeScript(source, [workspace, readyFiles[1], startFile]);
    const readyDeadline = Date.now() + 10000;
    while (!readyFiles.every((file) => fs.existsSync(file))) {
      if (Date.now() >= readyDeadline) throw new Error("Concurrent first-open children did not reach the barrier.");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    fs.writeFileSync(startFile, "start");
    const [left, right] = await Promise.all([leftPromise, rightPromise]);
    assert.equal(left.code, 0, left.stderr);
    assert.equal(right.code, 0, right.stderr);
    assert.deepEqual(JSON.parse(left.stdout), ["concurrent-migration-job"]);
    assert.deepEqual(JSON.parse(right.stdout), ["concurrent-migration-job"]);
    assert.equal(fs.existsSync(path.join(stateDir, "state.json")), false);
    const db = new DatabaseSync(resolveStateFile(workspace));
    assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE id='concurrent-migration-job'").get().count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_migrations").get().count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM legacy_cleanup_receipts").get().count, 1);
    db.close();
    const backupDir = path.join(resolveStateDir(workspace), "legacy-backups", getWorktreeIdentity(workspace).worktreeId, "state-json-backup");
    assert.equal(fs.existsSync(path.join(backupDir, "backup-complete")), true);
    assert.equal(fs.existsSync(path.join(backupDir, "migration-complete")), true);
    assert.equal(fs.existsSync(path.join(installationStateDir, ".state-migration.lock")), false);
  } finally {
    cleanup();
  }
});

test("migration lock publication and dead-owner state fail closed without removing the lock", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = resolveStateDir(workspace);
    const lockFile = path.join(stateDir, ".state-migration.lock");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(lockFile, "", { mode: 0o600 });

    const source = childApiScript(`store.listJobs(process.argv[1]);`);
    const publishing = await runNodeScript(source, [workspace]);
    assert.notEqual(publishing.code, 0);
    assert.match(publishing.stderr, /owner metadata is incomplete or invalid/i);
    assert.equal(fs.readFileSync(lockFile, "utf8"), "");
    assert.equal(fs.existsSync(resolveStateFile(workspace)), false);

    const staleLock = Buffer.from(JSON.stringify({ pid: Number.MAX_SAFE_INTEGER, createdAt: Date.now(), lockId: "stale-owner" }));
    fs.writeFileSync(lockFile, staleLock);
    const stale = await runNodeScript(source, [workspace]);
    assert.notEqual(stale.code, 0);
    assert.match(stale.stderr, /owner .* is not running.*remove only/i);
    assert.deepEqual(fs.readFileSync(lockFile), staleLock);
    assert.equal(fs.existsSync(resolveStateFile(workspace)), false);
  } finally {
    cleanup();
  }
});

test("committed legacy migration resumes verified subset cleanup after process loss", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = legacyStateDir(workspace);
    const jobsDir = path.join(stateDir, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    const indexFile = path.join(stateDir, "state.json");
    const jobFile = path.join(jobsDir, "crash-cleanup-job.json");
    fs.writeFileSync(indexFile, JSON.stringify({ config: {}, jobs: [{ id: "crash-cleanup-job", status: "completed", result: "retained" }] }));
    fs.writeFileSync(jobFile, JSON.stringify({ id: "crash-cleanup-job", status: "completed", result: "retained" }));
    const crashed = await crashAfterLegacyIndexCleanup(workspace, indexFile);
    assert.equal(crashed.code, 73, crashed.stderr);
    assert.equal(fs.existsSync(indexFile), false);
    assert.equal(fs.existsSync(jobFile), true);

    assert.equal(getJob(workspace, "crash-cleanup-job").result, "retained");
    assert.equal(fs.existsSync(jobFile), false);
    const db = new DatabaseSync(resolveStateFile(workspace));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE id='crash-cleanup-job'").get().count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_migrations").get().count, 1);
    assert.equal(fs.existsSync(path.join(resolveStateDir(workspace), "legacy-backups", getWorktreeIdentity(workspace).worktreeId, "state-json-backup", "migration-complete")), true);
    db.close();
  } finally {
    cleanup();
  }
});

test("prior committed migration derives a missing cleanup receipt from its verified backup", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = legacyStateDir(workspace);
    const jobsDir = path.join(stateDir, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    const indexFile = path.join(stateDir, "state.json");
    const jobFile = path.join(jobsDir, "prior-receipt-job.json");
    fs.writeFileSync(indexFile, JSON.stringify({ config: {}, jobs: [{ id: "prior-receipt-job", status: "completed", result: "retained" }] }));
    fs.writeFileSync(jobFile, JSON.stringify({ id: "prior-receipt-job", status: "completed", result: "retained" }));
    const crashed = await crashAfterLegacyIndexCleanup(workspace, indexFile);
    assert.equal(crashed.code, 73, crashed.stderr);
    const db = new DatabaseSync(resolveStateFile(workspace));
    db.prepare("DELETE FROM legacy_cleanup_receipts WHERE worktree_id=?").run(getWorktreeIdentity(workspace).worktreeId);
    db.close();
    assert.equal(fs.existsSync(indexFile), false);
    assert.equal(fs.existsSync(jobFile), true);

    assert.equal(getJob(workspace, "prior-receipt-job").result, "retained");
    assert.equal(fs.existsSync(jobFile), false);
    const recovered = new DatabaseSync(resolveStateFile(workspace));
    assert.equal(recovered.prepare("SELECT COUNT(*) AS count FROM legacy_cleanup_receipts WHERE worktree_id=?").get(getWorktreeIdentity(workspace).worktreeId).count, 1);
    recovered.close();
  } finally {
    cleanup();
  }
});

test("interrupted migration refuses changed or added inputs before receipt recovery or cleanup", async () => {
  const cleanup = usePluginData();
  try {
    for (const withReceipt of [true, false]) {
      for (const mutation of ["changed-survivor", "added-input"]) {
        const workspace = cleanup.workspace();
        const stateDir = legacyStateDir(workspace);
        const jobsDir = path.join(stateDir, "jobs");
        fs.mkdirSync(jobsDir, { recursive: true });
        const jobId = `migration-proof-${withReceipt ? "receipt" : "derived"}-${mutation}`;
        const indexFile = path.join(stateDir, "state.json");
        const jobFile = path.join(jobsDir, `${jobId}.json`);
        const originalIndex = Buffer.from(JSON.stringify({ config: {}, jobs: [{ id: jobId, status: "completed", result: "committed value" }] }));
        const originalJob = Buffer.from(JSON.stringify({ id: jobId, status: "completed", result: "committed value" }));
        fs.writeFileSync(indexFile, originalIndex);
        fs.writeFileSync(jobFile, originalJob);

        const crashed = await crashAfterLegacyIndexCleanup(workspace, indexFile);
        assert.equal(crashed.code, 73, crashed.stderr);
        const worktreeId = getWorktreeIdentity(workspace).worktreeId;
        const db = new DatabaseSync(resolveStateFile(workspace));
        if (!withReceipt) db.prepare("DELETE FROM legacy_cleanup_receipts WHERE worktree_id=?").run(worktreeId);
        db.close();

        let addedFile = null;
        let addedBytes = null;
        let expectedSurvivor;
        if (mutation === "changed-survivor") {
          expectedSurvivor = Buffer.from(JSON.stringify({ id: jobId, status: "completed", result: "changed after commit" }));
          fs.writeFileSync(jobFile, expectedSurvivor);
        } else {
          addedFile = path.join(jobsDir, `new-${jobId}.json`);
          addedBytes = Buffer.from(JSON.stringify({ id: `new-${jobId}`, status: "completed", result: "must not import" }));
          fs.writeFileSync(addedFile, addedBytes);
          expectedSurvivor = originalJob;
          assert.deepEqual(fs.readFileSync(addedFile), addedBytes);
        }
        assert.equal(fs.existsSync(indexFile), false);
        assert.throws(() => listJobs(workspace), /changed|gained|added/i);
        assert.deepEqual(fs.readFileSync(jobFile), expectedSurvivor);
        if (addedFile) assert.deepEqual(fs.readFileSync(addedFile), addedBytes);

        const verify = new DatabaseSync(resolveStateFile(workspace));
        assert.equal(verify.prepare("SELECT COUNT(*) AS count FROM jobs WHERE worktree_id=?").get(worktreeId).count, 1);
        const persisted = JSON.parse(verify.prepare("SELECT payload_json FROM jobs WHERE id=? AND worktree_id=?").get(jobId, worktreeId).payload_json);
        assert.equal(persisted.result, "committed value");
        assert.equal(verify.prepare("SELECT COUNT(*) AS count FROM jobs WHERE id=?").get(`new-${jobId}`).count, 0);
        assert.equal(verify.prepare("SELECT COUNT(*) AS count FROM worktree_migrations WHERE worktree_id=?").get(worktreeId).count, 1);
        assert.equal(verify.prepare("SELECT COUNT(*) AS count FROM legacy_cleanup_receipts WHERE worktree_id=?").get(worktreeId).count, withReceipt ? 1 : 0);
        verify.close();

        if (mutation === "changed-survivor") fs.writeFileSync(jobFile, originalJob);
        else fs.rmSync(addedFile);
        assert.deepEqual(listJobs(workspace).map((job) => job.id), [jobId]);
        assert.equal(fs.existsSync(jobFile), false);
        assert.equal(fs.existsSync(indexFile), false);
        if (addedFile) assert.equal(fs.existsSync(addedFile), false);
        const finalDb = new DatabaseSync(resolveStateFile(workspace));
        assert.equal(finalDb.prepare("SELECT COUNT(*) AS count FROM jobs WHERE worktree_id=?").get(worktreeId).count, 1);
        assert.equal(finalDb.prepare("SELECT COUNT(*) AS count FROM legacy_cleanup_receipts WHERE worktree_id=?").get(worktreeId).count, 1);
        finalDb.close();
      }
    }
  } finally {
    cleanup();
  }
});

test("migration imports terminal orphan records and rejects inconsistent file identities", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = legacyStateDir(workspace);
    const jobsDir = path.join(stateDir, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    const orphanLog = path.join(jobsDir, "orphan-terminal.log");
    fs.writeFileSync(orphanLog, "orphan log\n");
    fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ config: {}, jobs: [] }));
    fs.writeFileSync(path.join(jobsDir, "orphan-terminal.json"), JSON.stringify({
      id: "orphan-terminal", status: "failed", result: "kept from orphan", logFile: orphanLog
    }));
    const imported = getJob(workspace, "orphan-terminal");
    assert.equal(imported.result, "kept from orphan");
    assert.equal(imported.status, "failed");
    assert.equal(imported.logFile, path.join(resolveJobsDir(workspace), "orphan-terminal.log"));
    assert.equal(fs.existsSync(path.join(resolveStateDir(workspace), "legacy-backups", getWorktreeIdentity(workspace).worktreeId, "state-json-backup", "orphan-terminal.json")), true);
    assert.equal(fs.existsSync(path.join(jobsDir, "orphan-terminal.json")), false);

    const otherWorkspace = cleanup.workspace();
    const otherStateDir = legacyStateDir(otherWorkspace);
    const otherJobsDir = path.join(otherStateDir, "jobs");
    fs.mkdirSync(otherJobsDir, { recursive: true });
    fs.writeFileSync(path.join(otherStateDir, "state.json"), JSON.stringify({ config: {}, jobs: [] }));
    fs.writeFileSync(path.join(otherJobsDir, "named-file.json"), JSON.stringify({ id: "different-id", status: "failed" }));
    assert.throws(() => listJobs(otherWorkspace), /identity is inconsistent/);
    assert.equal(fs.existsSync(path.join(otherJobsDir, "named-file.json")), true);
  } finally {
    cleanup();
  }
});

test("legacy job ID collision across worktrees fails closed and preserves the second source", () => {
  const cleanup = usePluginData();
  const worktreeParent = makeTempDir();
  let workspace;
  const sibling = path.join(worktreeParent, "sibling");
  try {
    workspace = cleanup.workspace();
    const added = run("git", ["worktree", "add", "--detach", sibling, "HEAD"], { cwd: workspace });
    assert.equal(added.status, 0, added.stderr);

    const firstLegacyDir = legacyStateDir(workspace);
    fs.mkdirSync(firstLegacyDir, { recursive: true });
    fs.writeFileSync(path.join(firstLegacyDir, "state.json"), JSON.stringify({
      config: {}, jobs: [{ id: "shared-legacy-id", status: "completed", result: "first worktree" }]
    }));
    assert.equal(getJob(workspace, "shared-legacy-id").result, "first worktree");

    const secondLegacyDir = legacyStateDir(sibling);
    fs.mkdirSync(secondLegacyDir, { recursive: true });
    const secondLegacyFile = path.join(secondLegacyDir, "state.json");
    const secondLegacyBytes = Buffer.from(JSON.stringify({
      config: {}, jobs: [{ id: "shared-legacy-id", status: "completed", result: "second worktree" }]
    }));
    fs.writeFileSync(secondLegacyFile, secondLegacyBytes);

    assert.throws(() => listJobs(sibling), /Legacy job id shared-legacy-id already exists/);
    assert.deepEqual(fs.readFileSync(secondLegacyFile), secondLegacyBytes);
    assert.equal(getJob(workspace, "shared-legacy-id").result, "first worktree");
    const db = new DatabaseSync(resolveStateFile(workspace));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE id='shared-legacy-id'").get().count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_migrations").get().count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktrees").get().count, 1);
    db.close();
  } finally {
    if (workspace) run("git", ["worktree", "remove", "--force", sibling], { cwd: workspace });
    fs.rmSync(worktreeParent, { recursive: true, force: true });
    cleanup();
  }
});

test("unreleased per-worktree SQLite evidence blocks registration without being changed", () => {
  const cleanup = usePluginData();
  try {
    const existing = cleanup.workspace();
    setConfig(existing, "stopReviewGate", true);
    const target = cleanup.workspace();
    const candidateDir = legacyStateDir(target);
    fs.mkdirSync(candidateDir, { recursive: true });
    const candidateFile = path.join(candidateDir, "state.sqlite");
    const candidate = new DatabaseSync(candidateFile);
    candidate.exec("CREATE TABLE fixture_evidence(value TEXT); INSERT INTO fixture_evidence VALUES ('preserve me');");
    candidate.close();
    const originalBytes = fs.readFileSync(candidateFile);

    assert.throws(() => listJobs(target), /unreleased per-worktree SQLite candidate exists/);
    assert.deepEqual(fs.readFileSync(candidateFile), originalBytes);
    assert.equal(getConfig(existing).stopReviewGate, true);
    const db = new DatabaseSync(resolveStateFile(existing));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktrees").get().count, 1);
    db.close();
  } finally {
    cleanup();
  }
});

test("isolated explicit roots ignore implicit plugin and temporary legacy data", () => {
  const cleanup = usePluginData();
  let tempLegacyDir;
  try {
    const workspace = cleanup.workspace();
    const suffix = legacySuffix(workspace);
    const implicitPluginDir = path.join(process.env.CLAUDE_PLUGIN_DATA, "state", suffix);
    tempLegacyDir = path.join(os.tmpdir(), "codex-companion", suffix);
    delete process.env.CODEX_COMPANION_LEGACY_STATE_DIR;
    for (const [directory, id] of [[implicitPluginDir, "implicit-plugin-job"], [tempLegacyDir, "implicit-temp-job"]]) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "state.json"), JSON.stringify({ config: {}, jobs: [{ id, status: "completed" }] }));
    }

    assert.deepEqual(listJobs(workspace), []);
    assert.equal(fs.existsSync(path.join(implicitPluginDir, "state.json")), true);
    assert.equal(fs.existsSync(path.join(tempLegacyDir, "state.json")), true);
    const db = new DatabaseSync(resolveStateFile(workspace));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_migrations WHERE source_dir IS NOT NULL").get().count, 0);
    db.close();
  } finally {
    cleanup();
    if (tempLegacyDir) fs.rmSync(tempLegacyDir, { recursive: true, force: true });
  }
});

test("explicit trust profiles ignore implicit CLAUDE legacy state", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const pluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
    const suffix = legacySuffix(workspace);
    const implicitPluginDir = path.join(pluginDataDir, "state", suffix);
    fs.mkdirSync(implicitPluginDir, { recursive: true });
    fs.writeFileSync(path.join(implicitPluginDir, "state.json"), JSON.stringify({ config: {}, jobs: [{ id: "profile-leak", status: "completed" }] }));
    const home = makeTempDir();
    try {
      const source = `const store = await import(${JSON.stringify(pathToFileURL(modulePath).href)}); process.stdout.write(JSON.stringify(store.listJobs(process.argv[1])));`;
      const child = await runNodeScript(source, [workspace], {
        env: { HOME: home, CLAUDE_PLUGIN_DATA: pluginDataDir, CODEX_COMPANION_TRUST_PROFILE: "isolated-fixture" },
        unsetEnv: ["CODEX_COMPANION_STATE_DIR", "CODEX_COMPANION_LEGACY_STATE_DIR"]
      });
      assert.equal(child.code, 0, child.stderr);
      assert.deepEqual(JSON.parse(child.stdout), []);
      assert.equal(fs.existsSync(path.join(implicitPluginDir, "state.json")), true);
      const fallbackRoot = path.join(home, ".codex", "state");
      assert.equal(fs.readdirSync(fallbackRoot).length, 1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test("normal default still discovers the known CLAUDE legacy root", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const pluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
    const legacyDir = path.join(pluginDataDir, "state", legacySuffix(workspace));
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "state.json"), JSON.stringify({ config: {}, jobs: [{ id: "default-migration-job", status: "completed", result: "from known root" }] }));
    const home = makeTempDir();
    try {
      const source = `const store = await import(${JSON.stringify(pathToFileURL(modulePath).href)}); process.stdout.write(JSON.stringify(store.listJobs(process.argv[1])));`;
      const child = await runNodeScript(source, [workspace], {
        env: { HOME: home, CLAUDE_PLUGIN_DATA: pluginDataDir },
        unsetEnv: ["CODEX_COMPANION_STATE_DIR", "CODEX_COMPANION_TRUST_PROFILE", "CODEX_COMPANION_LEGACY_STATE_DIR"]
      });
      assert.equal(child.code, 0, child.stderr);
      assert.equal(JSON.parse(child.stdout)[0].id, "default-migration-job");
      assert.equal(fs.existsSync(path.join(legacyDir, "state.json")), false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test("corrupt SQLite state fails closed instead of returning defaults", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = resolveStateDir(workspace);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(resolveStateFile(workspace), "not sqlite");
    assert.throws(
      () => listJobs(workspace),
      (error) => error.message.includes(`not a SQLite database: ${resolveStateFile(workspace)}`)
    );
    assert.equal(fs.readFileSync(resolveStateFile(workspace), "utf8"), "not sqlite");
  } finally {
    cleanup();
  }
});

test("tests cannot resolve the real installation store", () => {
  const realStateRoot = path.join(os.userInfo().homedir, ".codex", "state", "codex-companion");
  const refusal = /must not use the real bridge state/;
  assert.throws(() => resolveStateDir("/any", { CODEX_COMPANION_STATE_DIR: realStateRoot }), refusal);
  assert.throws(() => resolveStateDir("/any", { CODEX_COMPANION_STATE_DIR: `${realStateRoot}-other` }), refusal);
  assert.equal(resolveStateDir("/any", { CODEX_COMPANION_STATE_DIR: "/tmp/elsewhere" }), path.resolve("/tmp/elsewhere"));
});

test("multiprocess admission is idempotent and active task keys stay exclusive", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const encodedAdmission = JSON.stringify(admission(workspace));
    const source = childApiScript(`const input = JSON.parse(process.argv[1]);\nconst result = store.admitJob(input.cwd, input.admission);\nprocess.stdout.write(JSON.stringify({created: result.created, duplicate: result.duplicate, id: result.job?.id ?? null}));`);
    const [left, right] = await Promise.all([
      runNodeScript(source, [JSON.stringify({ cwd: workspace, admission: JSON.parse(encodedAdmission) })]),
      runNodeScript(source, [JSON.stringify({ cwd: workspace, admission: { ...JSON.parse(encodedAdmission), job: { id: "job-2" } } })])
    ]);
    for (const result of [left, right]) {
      assert.equal(result.code, 0, result.stderr);
    }
    const parsed = [JSON.parse(left.stdout), JSON.parse(right.stdout)];
    assert.equal(parsed.filter((result) => result.created).length, 1);
    assert.equal(parsed.filter((result) => result.duplicate).length, 1);
    assert.equal(parsed[0].id, parsed[1].id);

    const conflict = admitJob(workspace, admission(workspace, { id: "job-3", requestId: "request-2" }));
    assert.equal(conflict.created, false);
    assert.equal(conflict.activeKey, true);
    assert.equal(conflict.job.id, parsed[0].id);
    assert.throws(() => admitJob(workspace, admission(workspace, { id: "job-4", prompt: "changed payload" })), /reused with different task data/);
  } finally {
    cleanup();
  }
});

test("packaged profile replay returns its admitted request across later default and instruction revisions", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const original = admission(workspace, { id: "profile-job-1", requestId: "profile-request", role: "profile:reviewer" });
    original.fingerprintRequest = { prompt: "review exact task", write: false, delegated: true, profile: "reviewer" };
    original.job.roleProfile = { id: "reviewer", revision: "1.0.0", instructionsSha256: "a".repeat(64) };
    original.request = {
      prompt: "review exact task", model: "gpt-6.2-sol", effort: "high",
      developerInstructions: "Packaged reviewer instructions revision one."
    };
    const admitted = admitJob(workspace, original);
    assert.equal(admitted.created, true);

    const retry = admission(workspace, { id: "profile-job-2", requestId: "profile-request", role: "profile:reviewer" });
    retry.fingerprintRequest = { ...original.fingerprintRequest };
    retry.prepare = () => { throw new Error("removed model must not be revalidated for an identical receipt"); };
    const replay = admitJob(workspace, retry);
    assert.equal(replay.created, false);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.job.id, "profile-job-1");
    assert.equal(replay.job.roleProfile.revision, "1.0.0");
    assert.equal(replay.job.request.model, "gpt-6.2-sol");
    assert.equal(replay.job.request.developerInstructions, "Packaged reviewer instructions revision one.");

    const changedTask = { ...retry, requestId: "profile-request", prepare: undefined,
      fingerprintRequest: { ...retry.fingerprintRequest, prompt: "changed task" } };
    assert.throws(() => admitJob(workspace, changedTask), /reused with different task data/);
  } finally {
    cleanup();
  }
});

test("writer admission is fenced across linked worktrees while read-only work remains independent", () => {
  const cleanup = usePluginData();
  const worktreeParent = makeTempDir();
  let workspace;
  const linked = path.join(worktreeParent, "sibling");
  try {
    workspace = cleanup.workspace();
    const added = run("git", ["worktree", "add", "--detach", linked, "HEAD"], { cwd: workspace });
    assert.equal(added.status, 0, added.stderr);

    const readOnly = admission(workspace, { id: "reader-main", requestId: "reader-main-request", taskKey: "review-1", role: "reviewer" });
    const readOnlyResult = admitJob(workspace, readOnly);
    assert.equal(readOnlyResult.created, true);
    const siblingReader = admitJob(linked, admission(linked, { id: "reader-sibling", requestId: "reader-sibling-request", taskKey: "review-1", role: "reviewer" }));
    assert.equal(siblingReader.created, true);

    const mainWriter = admission(workspace, { id: "writer-main", requestId: "writer-main-request", taskKey: "shared-write" });
    mainWriter.job.write = true;
    assert.equal(admitJob(workspace, mainWriter).created, true);
    const sameTaskSibling = admission(linked, { id: "writer-sibling-same-task", requestId: "writer-sibling-same-task-request", taskKey: "shared-write" });
    sameTaskSibling.job.write = true;
    const blockedTask = admitJob(linked, sameTaskSibling);
    assert.equal(blockedTask.created, false);
    assert.equal(blockedTask.activeKey, true);

    const otherTaskSibling = admission(linked, { id: "writer-sibling-other-task", requestId: "writer-sibling-other-task-request", taskKey: "other-write" });
    otherTaskSibling.job.write = true;
    assert.equal(admitJob(linked, otherTaskSibling).created, true);
    const secondMainWriter = admission(workspace, { id: "writer-main-second", requestId: "writer-main-second-request", taskKey: "another-write" });
    secondMainWriter.job.write = true;
    assert.equal(admitJob(workspace, secondMainWriter).activeKey, true);

    const mainWriterClaim = claimJob(workspace, "writer-main", "writer-main-cleanup");
    updateJob(workspace, "writer-main", { status: "completed" }, { ownerId: "writer-main-cleanup", ownerGeneration: mainWriterClaim.ownerGeneration, authoritativeTerminal: true });
    const siblingWriterClaim = claimJob(linked, "writer-sibling-other-task", "writer-sibling-cleanup");
    updateJob(linked, "writer-sibling-other-task", { status: "completed" }, { ownerId: "writer-sibling-cleanup", ownerGeneration: siblingWriterClaim.ownerGeneration, authoritativeTerminal: true });
    upsertJob(workspace, { id: "manual-writer", status: "queued", write: true });
    const managedBesideManual = admission(linked, { id: "writer-next", requestId: "writer-next-request", taskKey: "next-write" });
    managedBesideManual.job.write = true;
    const manualFence = admitJob(linked, managedBesideManual);
    assert.equal(manualFence.created, false);
    assert.equal(manualFence.activeKey, true);
    const manualWriterClaim = claimJob(workspace, "manual-writer", "manual-writer-cleanup");
    updateJob(workspace, "manual-writer", { status: "completed" }, { ownerId: "manual-writer-cleanup", ownerGeneration: manualWriterClaim.ownerGeneration, authoritativeTerminal: true });
    assert.equal(admitJob(linked, managedBesideManual).created, true);
  } finally {
    if (workspace) run("git", ["worktree", "remove", "--force", linked], { cwd: workspace });
    fs.rmSync(worktreeParent, { recursive: true, force: true });
    cleanup();
  }
});

test("multiprocess worker claim has one owner and stale generations cannot overwrite", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    admitJob(workspace, admission(workspace));
    const source = childApiScript(`const input = JSON.parse(process.argv[1]);\nconst result = store.claimJob(input.cwd, input.id, input.owner);\nprocess.stdout.write(JSON.stringify({claimed: result.claimed, generation: result.ownerGeneration}));`);
    const [left, right] = await Promise.all([
      runNodeScript(source, [JSON.stringify({ cwd: workspace, id: "job-1", owner: "worker-a" })]),
      runNodeScript(source, [JSON.stringify({ cwd: workspace, id: "job-1", owner: "worker-b" })])
    ]);
    for (const result of [left, right]) {
      assert.equal(result.code, 0, result.stderr);
    }
    const claims = [JSON.parse(left.stdout), JSON.parse(right.stdout)];
    assert.equal(claims.filter((result) => result.claimed).length, 1);
    const owner = claims[0].claimed ? "worker-a" : "worker-b";
    const generation = claims[0].claimed ? claims[0].generation : claims[1].generation;
    assert.equal(updateJob(workspace, "job-1", { phase: "late" }, { ownerId: "stale-worker", ownerGeneration: generation }).staleOwner, true);
    assert.equal(updateJob(workspace, "job-1", { status: "completed", threadId: "thread-1", turnId: "turn-1" }, { ownerId: owner, ownerGeneration: generation, authoritativeTerminal: true }).job.status, "completed");
  } finally {
    cleanup();
  }
});

test("manual session-tagged rows claim without grants while managed rows enforce grant generation", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    upsertJob(workspace, { id: "manual-session-job", status: "queued", sessionId: "native-session", write: true });
    const manualClaim = claimJob(workspace, "manual-session-job", "manual-worker");
    assert.equal(manualClaim.claimed, true);
    updateJob(workspace, "manual-session-job", { status: "completed" }, { ownerId: "manual-worker", ownerGeneration: manualClaim.ownerGeneration, authoritativeTerminal: true });

    const sessionId = "managed-session";
    const owner = attachSession(workspace, sessionId);
    const granted = grantWorktree(workspace, sessionId, "workspace-write");
    const managed = admission(workspace, {
      id: "managed-job",
      requestId: "managed-request",
      taskKey: "managed-task",
      ownerSessionId: sessionId,
      ownerSessionGeneration: owner.generation,
      grantGeneration: granted.grant.grantGeneration
    });
    managed.job.write = true;
    assert.equal(admitJob(workspace, managed).created, true);
    const db = new DatabaseSync(resolveStateFile(workspace));
    db.prepare("UPDATE worktree_grants SET generation=generation+1 WHERE session_id=? AND worktree_id=?").run(sessionId, getWorktreeIdentity(workspace).worktreeId);
    db.close();

    const managedClaim = claimJob(workspace, "managed-job", "managed-worker");
    assert.equal(managedClaim.claimed, false);
    assert.equal(managedClaim.staleGrant, true);
    assert.equal(managedClaim.job.status, "cancelled");
    assert.equal(managedClaim.job.ownerOutcome, "not-dispatched");
  } finally {
    cleanup();
  }
});

test("expired owner heartbeat latches unknown without replay, but same generation may settle terminal", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    admitJob(workspace, admission(workspace));
    const claim = claimJob(workspace, "job-1", "worker-incarnation");
    assert.equal(heartbeatJob(workspace, "job-1", { ownerId: "worker-incarnation", ownerGeneration: claim.ownerGeneration }), true);
    const db = new DatabaseSync(resolveStateFile(workspace));
    db.prepare("UPDATE jobs SET heartbeat_at=? WHERE id=?").run(Date.now() - 31_000, "job-1");
    db.close();

    assert.equal(getJob(workspace, "job-1").status, "unknown");
    assert.equal(getJob(workspace, "job-1").ownerOutcome, "unknown");
    assert.equal(claimJob(workspace, "job-1", "replacement").claimed, false);
    const settled = updateJob(workspace, "job-1", { status: "completed", threadId: "thread-1", turnId: "turn-1", result: "fixture" }, { ownerId: "worker-incarnation", ownerGeneration: claim.ownerGeneration, authoritativeTerminal: true });
    assert.equal(settled.job.status, "completed");
    assert.equal(settled.job.threadId, "thread-1");
  } finally {
    cleanup();
  }
});

test("dispatch authorization rejects stale or detached execution and terminal update revokes its generation", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    upsertJob(workspace, { id: "dispatch-fence-job", status: "queued", sessionId: "manual-native-session" });
    const claim = claimJob(workspace, "dispatch-fence-job", "dispatch-worker");
    assert.equal(authorizeJobDispatch(workspace, "dispatch-fence-job", { ownerId: "dispatch-worker", ownerGeneration: claim.ownerGeneration }).authorized, true);
    assert.equal(updateJob(workspace, "dispatch-fence-job", { status: "completed" }, { ownerId: "dispatch-worker", ownerGeneration: claim.ownerGeneration }).requiresAuthoritativeTerminal, true);

    const db = new DatabaseSync(resolveStateFile(workspace));
    db.prepare("UPDATE jobs SET heartbeat_at=? WHERE id=?").run(Date.now() - 31_000, "dispatch-fence-job");
    db.close();
    const staleProgress = updateJob(workspace, "dispatch-fence-job", { phase: "thread-ready" }, { ownerId: "dispatch-worker", ownerGeneration: claim.ownerGeneration });
    assert.equal(staleProgress.updated, false);
    assert.equal(staleProgress.unknownOutcome, true);
    assert.equal(staleProgress.job.status, "unknown");
    assert.equal(authorizeJobDispatch(workspace, "dispatch-fence-job", { ownerId: "dispatch-worker", ownerGeneration: claim.ownerGeneration }).authorized, false);
    assert.equal(heartbeatJob(workspace, "dispatch-fence-job", { ownerId: "dispatch-worker", ownerGeneration: claim.ownerGeneration }), false);

    const terminal = updateJob(workspace, "dispatch-fence-job", {
      status: "completed", terminalStatus: "completed", threadId: "thread-bound", turnId: "turn-bound", result: "authoritative result"
    }, { ownerId: "dispatch-worker", ownerGeneration: claim.ownerGeneration, authoritativeTerminal: true });
    assert.equal(terminal.updated, true);
    assert.equal(terminal.job.status, "completed");
    assert.equal(terminal.job.ownerGeneration, claim.ownerGeneration + 1);
    assert.equal(terminal.job.ownerDetached, true);
    assert.equal(heartbeatJob(workspace, "dispatch-fence-job", { ownerId: "dispatch-worker", ownerGeneration: claim.ownerGeneration }), false);
    assert.equal(updateJob(workspace, "dispatch-fence-job", { phase: "late-progress" }, { ownerId: "dispatch-worker", ownerGeneration: claim.ownerGeneration }).staleOwner, true);
    assert.equal(getJob(workspace, "dispatch-fence-job").result, "authoritative result");
    assert.throws(() => upsertJob(workspace, { id: "dispatch-fence-job", result: "rewritten" }), /cannot be rewritten through upsertJob/);
  } finally {
    cleanup();
  }
});

test("unknown settlement requires exact native terminal evidence or proves no worker claim", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    admitJob(workspace, admission(workspace));
    const claim = claimJob(workspace, "job-1", "dead-worker-incarnation");
    updateJob(workspace, "job-1", { phase: "running", threadId: "thread-exact", turnId: "turn-exact" }, { ownerId: "dead-worker-incarnation", ownerGeneration: claim.ownerGeneration });
    const db = new DatabaseSync(resolveStateFile(workspace));
    db.prepare("UPDATE jobs SET heartbeat_at=? WHERE id=?").run(Date.now() - 31_000, "job-1");
    db.close();
    assert.equal(getJob(workspace, "job-1").status, "unknown");
    assert.throws(() => settleUnknownJob(workspace, "job-1", { disposition: "abandoned", confirmAbandon: true, evidence: "the worker is probably gone" }), /cannot be abandoned by operator prose/);

    const observedAt = new Date().toISOString();
    const canonicalWorkspace = getWorktreeIdentity(workspace).workspaceRoot;
    const proof = {
      threadId: "thread-exact",
      turnId: "turn-exact",
      terminalStatus: "completed",
      result: "verified fixture result",
      evidence: { method: "thread/read", threadId: "thread-exact", turnId: "turn-exact", workspace: canonicalWorkspace, terminalStatus: "completed", observedAt }
    };
    assert.throws(() => settleUnknownJob(workspace, "job-1", { ...proof, turnId: "turn-other" }), /exact persisted thread and turn/);
    assert.throws(() => settleUnknownJob(workspace, "job-1", { ...proof, evidence: { ...proof.evidence, workspace: "/other/worktree" } }), /evidence does not prove/);
    const settled = settleUnknownJob(workspace, "job-1", proof);
    assert.equal(settled.settled, true);
    assert.equal(settled.job.status, "completed");
    assert.equal(settled.job.settlement.disposition, "native-terminal");
    assert.equal(settled.job.ownerGeneration, claim.ownerGeneration + 1);
    assert.equal(heartbeatJob(workspace, "job-1", { ownerId: "dead-worker-incarnation", ownerGeneration: claim.ownerGeneration }), false);
    assert.equal(updateJob(workspace, "job-1", { phase: "late-after-settlement" }, { ownerId: "dead-worker-incarnation", ownerGeneration: claim.ownerGeneration }).staleOwner, true);

    const noDispatch = admission(workspace, { id: "queued-dead", requestId: "queued-dead-request", taskKey: "queued-dead-task" });
    admitJob(workspace, noDispatch);
    const noDispatchDb = new DatabaseSync(resolveStateFile(workspace));
    noDispatchDb.prepare("UPDATE jobs SET status='unknown',updated_at=? WHERE id=?").run(new Date(Date.now() - 31_000).toISOString(), "queued-dead");
    noDispatchDb.close();
    const abandoned = settleUnknownJob(workspace, "queued-dead", { disposition: "not-dispatched" });
    assert.equal(abandoned.job.status, "abandoned");
    assert.equal(abandoned.job.settlement.evidence, "SQLite proves no worker generation claimed the job.");

    const claimedButOwnerless = admission(workspace, { id: "claimed-ownerless", requestId: "claimed-ownerless-request", taskKey: "claimed-ownerless-task" });
    admitJob(workspace, claimedButOwnerless);
    const claimed = claimJob(workspace, "claimed-ownerless", "claimed-ownerless-worker");
    const brokenOwnerDb = new DatabaseSync(resolveStateFile(workspace));
    brokenOwnerDb.prepare("UPDATE jobs SET status='unknown',owner_id=NULL,owner_detached=1 WHERE id=?").run("claimed-ownerless");
    brokenOwnerDb.close();
    assert.throws(() => settleUnknownJob(workspace, "claimed-ownerless", { disposition: "not-dispatched" }), /Ownerless settlement requires proof/);
  } finally {
    cleanup();
  }
});

test("queued cancellation races atomically with claims; running cancel remains an intent", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    admitJob(workspace, admission(workspace));
    const cancelled = requestJobCancel(workspace, "job-1", "cancel-1");
    assert.equal(cancelled.started, true);
    assert.equal(cancelled.queued, true);
    assert.equal(cancelled.job.status, "cancelled");
    assert.equal(cancelled.operation.outcome, "cancelled-before-start");
    assert.equal(claimJob(workspace, "job-1", "worker").claimed, false);
    assert.equal(requestJobCancel(workspace, "job-1", "cancel-1").started, false);
    assert.equal(requestJobCancel(workspace, "job-1", "cancel-2").started, false);

    const runningAdmission = admission(workspace, { id: "job-2", requestId: "request-2", taskKey: "task-2" });
    admitJob(workspace, runningAdmission);
    const claim = claimJob(workspace, "job-2", "worker-running");
    const runningCancel = requestJobCancel(workspace, "job-2", "cancel-running");
    assert.equal(runningCancel.started, true);
    assert.equal(runningCancel.queued, false);
    assert.equal(runningCancel.job.status, "running");
    assert.ok(runningCancel.job.cancelRequestedAt);
    assert.equal(requestJobCancel(workspace, "job-2", "cancel-other").started, false);
    updateJob(workspace, "job-2", { status: "cancelled" }, { ownerId: "worker-running", ownerGeneration: claim.ownerGeneration, authoritativeTerminal: true });
  } finally {
    cleanup();
  }
});

test("native operations and session ownership are idempotent and generation fenced", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const attached = attachSession(workspace, "session-1");
    assert.deepEqual(attachSession(workspace, "session-1"), attached);
    assert.deepEqual(getSessionOwner(workspace, "session-1"), attached);
    const granted = grantWorktree(workspace, "session-1", "read-only");
    const record = admission(workspace, { ownerSessionId: "session-1", ownerSessionGeneration: attached.generation, grantGeneration: granted.grant.grantGeneration });
    admitJob(workspace, record);
    const claim = claimJob(workspace, "job-1", "worker-1");
    updateJob(workspace, "job-1", { threadId: "thread-1", turnId: "turn-1" }, { ownerId: "worker-1", ownerGeneration: claim.ownerGeneration });
    const operation = beginJobOperation(workspace, "job-1", "operation-1", "steer", "prompt-A");
    assert.equal(operation.started, true);
    assert.equal(operation.job.threadId, "thread-1");
    assert.notEqual(operation.operation.fingerprint, "prompt-A");
    assert.equal(beginJobOperation(workspace, "job-1", "operation-1", "steer", "prompt-A").started, false);
    assert.throws(() => beginJobOperation(workspace, "job-1", "operation-1", "steer", "prompt-B"), /reused for a different action/);
    assert.equal(completeJobOperation(workspace, "job-1", "operation-1", { accepted: true }).completed, true);
    assert.equal(completeJobOperation(workspace, "job-1", "operation-1", { accepted: true }).operation.status, "completed");
    updateJob(workspace, "job-1", { status: "completed" }, { ownerId: "worker-1", ownerGeneration: claim.ownerGeneration, authoritativeTerminal: true });
    assert.equal(beginJobOperation(workspace, "job-1", "operation-1", "steer", "prompt-A").operation.status, "completed");

    assert.equal(detachSession(workspace, "session-1").detachedJobs, 1);
    const detached = getSessionOwner(workspace, "session-1");
    assert.ok(detached.detachedAt);
    assert.throws(() => admitJob(workspace, admission(workspace, { id: "job-2", requestId: "request-2", taskKey: "task-2", ownerSessionId: "session-1", ownerSessionGeneration: attached.generation, grantGeneration: granted.grant.grantGeneration })), /stale or detached/);
    const reattached = attachSession(workspace, "session-1");
    assert.equal(reattached.generation, attached.generation + 1);
    assert.equal(getJob(workspace, "job-1").sessionDetached, true);
    const replay = admitJob(workspace, admission(workspace, { id: "different-retry-id", ownerSessionId: "session-1", ownerSessionGeneration: reattached.generation, grantGeneration: granted.grant.grantGeneration }));
    assert.equal(replay.created, false);
    assert.equal(replay.job.id, "job-1");
  } finally {
    cleanup();
  }
});

test("an unauthorized grant lookup does not register or migrate its target worktree", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const sessionId = "ungranted-session";
    attachSession(workspace, sessionId);
    const legacyDir = legacyStateDir(workspace);
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, "state.json");
    fs.writeFileSync(legacyFile, JSON.stringify({ config: { stopReviewGate: true }, jobs: [] }));

    assert.equal(getWorktreeGrant(workspace, sessionId), null);
    assert.equal(fs.existsSync(legacyFile), true);
    const db = new DatabaseSync(resolveStateFile(workspace));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktrees").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM worktree_migrations").get().count, 0);
    db.close();
  } finally {
    cleanup();
  }
});

test("coordinator discovery is grant scoped, paginated, and promotes stale exact gets to unknown", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const sessionId = "coordinator-session";
    const owner = attachSession(workspace, sessionId);
    const grant = grantWorktree(workspace, sessionId, "read-only");
    const admit = (id, taskKey) => admitJob(workspace, admission(workspace, {
      id,
      requestId: `${id}-request`,
      taskKey,
      ownerSessionId: sessionId,
      ownerSessionGeneration: owner.generation,
      grantGeneration: grant.grant.grantGeneration
    }));

    admit("coordinator-unknown", "task-unknown");
    claimJob(workspace, "coordinator-unknown", "unknown-worker");
    const db = new DatabaseSync(resolveStateFile(workspace));
    db.prepare("UPDATE jobs SET heartbeat_at=? WHERE id=?").run(Date.now() - 31_000, "coordinator-unknown");
    db.close();

    admit("coordinator-unread", "task-unread");
    const unreadClaim = claimJob(workspace, "coordinator-unread", "unread-worker");
    updateJob(workspace, "coordinator-unread", { status: "completed", result: "synthetic" }, { ownerId: "unread-worker", ownerGeneration: unreadClaim.ownerGeneration, authoritativeTerminal: true });

    admit("coordinator-acked", "task-acked");
    const ackedClaim = claimJob(workspace, "coordinator-acked", "acked-worker");
    updateJob(workspace, "coordinator-acked", { status: "completed", result: "synthetic" }, { ownerId: "acked-worker", ownerGeneration: ackedClaim.ownerGeneration, authoritativeTerminal: true });
    assert.equal(acknowledgeCoordinatorJob(sessionId, "coordinator-acked").acknowledged, true);

    assert.equal(getCoordinatorJob(sessionId, "coordinator-unknown").status, "unknown");
    const first = listCoordinatorJobs(sessionId, { limit: 1 });
    assert.deepEqual(first.jobs.map((job) => job.id), ["coordinator-unknown"]);
    assert.ok(first.nextCursor);
    const second = listCoordinatorJobs(sessionId, { limit: 1, cursor: first.nextCursor });
    assert.deepEqual(second.jobs.map((job) => job.id), ["coordinator-unread"]);
    const third = listCoordinatorJobs(sessionId, { limit: 1, cursor: second.nextCursor });
    assert.deepEqual(third.jobs.map((job) => job.id), ["coordinator-acked"]);
    assert.equal(third.nextCursor, null);

    attachSession(workspace, "ungranted-coordinator");
    assert.deepEqual(listCoordinatorJobs("ungranted-coordinator"), { jobs: [], nextCursor: null });
    assert.equal(getCoordinatorJob("ungranted-coordinator", "coordinator-unread"), null);
  } finally {
    cleanup();
  }
});

test("coordinator keyset pagination keeps same-tier rows visible as progress updates", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const sessionId = "pagination-session";
    const owner = attachSession(workspace, sessionId);
    const grant = grantWorktree(workspace, sessionId, "read-only");
    const workers = new Map();
    for (let index = 1; index <= 3; index += 1) {
      const id = `paging-job-${index}`;
      admitJob(workspace, admission(workspace, {
        id,
        requestId: `${id}-request`,
        taskKey: `${id}-task`,
        ownerSessionId: sessionId,
        ownerSessionGeneration: owner.generation,
        grantGeneration: grant.grant.grantGeneration
      }));
      const claim = claimJob(workspace, id, `${id}-worker`);
      workers.set(id, claim.ownerGeneration);
      updateJob(workspace, id, { phase: "running", progress: "started" }, { ownerId: `${id}-worker`, ownerGeneration: claim.ownerGeneration });
    }

    const first = listCoordinatorJobs(sessionId, { limit: 1 });
    assert.equal(first.jobs.length, 1);
    const seen = new Set(first.jobs.map((job) => job.id));
    for (const [id, generation] of workers) {
      if (seen.has(id)) continue;
      updateJob(workspace, id, { progress: "changed after the first page" }, { ownerId: `${id}-worker`, ownerGeneration: generation });
    }

    let cursor = first.nextCursor;
    while (cursor) {
      const page = listCoordinatorJobs(sessionId, { limit: 1, cursor });
      for (const job of page.jobs) seen.add(job.id);
      cursor = page.nextCursor;
    }
    assert.deepEqual([...seen].sort(), ["paging-job-1", "paging-job-2", "paging-job-3"]);
  } finally {
    cleanup();
  }
});

test("a cancellation marked not-attempted can be explicitly retried once exact native IDs exist", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    admitJob(workspace, admission(workspace));
    const claim = claimJob(workspace, "job-1", "worker-1");
    const first = requestJobCancel(workspace, "job-1", "cancel-no-ids");
    assert.equal(first.started, true);
    assert.equal(first.job.status, "running");
    completeJobOperation(workspace, "job-1", "cancel-no-ids", "not-attempted");
    assert.equal(requestJobCancel(workspace, "job-1", "cancel-no-ids").operation.outcome, "not-attempted");
    updateJob(workspace, "job-1", { threadId: "thread-1", turnId: "turn-1" }, { ownerId: "worker-1", ownerGeneration: claim.ownerGeneration });
    const retry = requestJobCancel(workspace, "job-1", "cancel-with-ids");
    assert.equal(retry.started, true);
    assert.equal(retry.job.cancelOperationId, "cancel-with-ids");
    completeJobOperation(workspace, "job-1", "cancel-with-ids", "accepted");
    assert.equal(requestJobCancel(workspace, "job-1", "cancel-third-attempt").started, false);

    admitJob(workspace, admission(workspace, { id: "job-unknown-cancel", requestId: "request-unknown-cancel", taskKey: "task-unknown-cancel" }));
    const unknownClaim = claimJob(workspace, "job-unknown-cancel", "worker-unknown");
    requestJobCancel(workspace, "job-unknown-cancel", "cancel-unknown");
    completeJobOperation(workspace, "job-unknown-cancel", "cancel-unknown", "unknown");
    updateJob(workspace, "job-unknown-cancel", { threadId: "thread-unknown", turnId: "turn-unknown" }, { ownerId: "worker-unknown", ownerGeneration: unknownClaim.ownerGeneration });
    assert.equal(requestJobCancel(workspace, "job-unknown-cancel", "cancel-unknown-retry").started, false);
  } finally {
    cleanup();
  }
});

test("broker startup metadata uses SQLite leases and compare-and-swap without killing prior owners", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const stateDir = legacyStateDir(workspace);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ config: {}, jobs: [] }));
    fs.writeFileSync(path.join(stateDir, "broker.json"), JSON.stringify({ endpoint: "/tmp/legacy.sock", pidFile: "/tmp/legacy.pid", logFile: "/tmp/legacy.log", sessionDir: "/tmp/legacy", pid: 999999 }));
    assert.equal(getBrokerSession(workspace).state, "legacy");
    assert.equal(getBrokerSession(workspace).endpoint, "/tmp/legacy.sock");
    const priorBroker = getBrokerSession(workspace);
    const first = beginBrokerStartup(workspace, { ownerId: "startup-1", expectedEpoch: priorBroker.epoch });
    assert.equal(first.claimed, true);
    const competing = beginBrokerStartup(workspace, { ownerId: "startup-2" });
    assert.equal(competing.claimed, false);
    assert.equal(competing.epoch, first.epoch);
    assert.equal(publishBrokerSession(workspace, {
      ...first,
      session: { endpoint: "/tmp/synthetic.sock", pidFile: "/tmp/broker.pid", logFile: "/tmp/broker.log", sessionDir: "/tmp/broker", pid: 123 }
    }).published, true);
    assert.equal(getBrokerSession(workspace).session.endpoint, "/tmp/synthetic.sock");
    assert.equal(heartbeatBrokerSession(workspace, first), true);
    const expireDb = new DatabaseSync(resolveStateFile(workspace));
    expireDb.prepare("UPDATE broker_sessions SET lease_until=0 WHERE worktree_id=?").run(getWorktreeIdentity(workspace).worktreeId);
    expireDb.close();
    assert.equal(beginBrokerStartup(workspace, { ownerId: "startup-wrong-epoch" }).claimed, false);
    const replacement = beginBrokerStartup(workspace, { ownerId: "startup-2", expectedEpoch: first.epoch });
    assert.equal(replacement.claimed, true);
    assert.equal(replacement.generation, first.generation + 1);
    assert.equal(clearBrokerSession(workspace, first), false);
    assert.equal(clearBrokerSession(workspace, { ownerId: "startup-2", epoch: first.epoch, generation: first.generation }), false);
    assert.equal(abandonBrokerStartup(workspace, first), false);
    assert.equal(clearBrokerSession(workspace, replacement), true);
    assert.equal(getBrokerSession(workspace), null);
    assert.equal(fs.existsSync(path.join(resolveStateDir(workspace), "legacy-backups", getWorktreeIdentity(workspace).worktreeId, "state-json-backup", "broker.json")), true);
  } finally {
    cleanup();
  }
});

test("unacknowledged and unknown work is retained; admission refuses when safe retention is full", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    for (let index = 0; index < 50; index += 1) {
      const taskAdmission = admission(workspace, { id: `job-${index}`, requestId: `request-${index}`, taskKey: `task-${index}` });
      admitJob(workspace, taskAdmission);
      if (index === 0) {
        const claim = claimJob(workspace, "job-0", "worker-0");
        updateJob(workspace, "job-0", { status: "unknown" }, { ownerId: "worker-0", ownerGeneration: claim.ownerGeneration });
        acknowledgeJob(workspace, "job-0", { requestId: "request-0" });
      }
    }
    assert.equal(getJob(workspace, "job-0").status, "unknown");
    assert.equal(listJobs(workspace).length, 50);
    assert.throws(() => admitJob(workspace, admission(workspace, { id: "job-full", requestId: "request-full", taskKey: "task-full" })), /retention is full/);
    assert.equal(getJob(workspace, "job-0").requestId, "request-0");
  } finally {
    cleanup();
  }
});

test("retention deletes only validated eligible job logs and preserves protected logs", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const jobsDir = resolveJobsDir(workspace);
    const jobsRoot = path.dirname(jobsDir);
    fs.mkdirSync(jobsRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(jobsRoot, 0o700);
    fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(jobsDir, 0o700);
    for (let index = 0; index < 51; index += 1) {
      const id = `terminal-${index}`;
      const logFile = path.join(jobsDir, `${id}.log`);
      fs.writeFileSync(logFile, `log ${index}\n`, { mode: 0o600 });
      upsertJob(workspace, {
        id, status: "completed", updatedAt: new Date(1_700_000_000_000 + index).toISOString(), logFile
      });
    }
    const unknownLog = path.join(jobsDir, "protected-unknown.log");
    fs.writeFileSync(unknownLog, "unknown\n", { mode: 0o600 });
    upsertJob(workspace, { id: "protected-unknown", status: "unknown", logFile: unknownLog });
    const unackedLog = path.join(jobsDir, "protected-unacked.log");
    fs.writeFileSync(unackedLog, "unacknowledged\n", { mode: 0o600 });
    admitJob(workspace, admission(workspace, { id: "protected-unacked", requestId: "request-protected-unacked", taskKey: "task-protected-unacked" }));
    const unackedClaim = claimJob(workspace, "protected-unacked", "worker-protected-unacked");
    updateJob(workspace, "protected-unacked", { status: "completed", logFile: unackedLog }, { ownerId: "worker-protected-unacked", ownerGeneration: unackedClaim.ownerGeneration, authoritativeTerminal: true });
    const externalLog = path.join(workspace, "external.log");
    fs.writeFileSync(externalLog, "outside store\n");
    upsertJob(workspace, { id: "external-log", status: "completed", updatedAt: "2000-01-01T00:00:00.000Z", logFile: externalLog });

    assert.equal(getJob(workspace, "terminal-0"), null);
    assert.equal(fs.existsSync(path.join(jobsDir, "terminal-0.log")), false);
    assert.equal(getJob(workspace, "terminal-1"), null);
    assert.equal(fs.existsSync(path.join(jobsDir, "terminal-1.log")), false);
    assert.equal(getJob(workspace, "terminal-50").status, "completed");
    assert.equal(fs.readFileSync(path.join(jobsDir, "terminal-50.log"), "utf8"), "log 50\n");
    assert.equal(getJob(workspace, "protected-unknown").status, "unknown");
    assert.equal(fs.readFileSync(unknownLog, "utf8"), "unknown\n");
    assert.equal(getJob(workspace, "protected-unacked").status, "completed");
    assert.equal(fs.readFileSync(unackedLog, "utf8"), "unacknowledged\n");
    assert.equal(fs.readFileSync(externalLog, "utf8"), "outside store\n");

    const interruptedLog = path.join(jobsDir, "interrupted-cleanup.log");
    fs.writeFileSync(interruptedLog, "committed intent\n", { mode: 0o600 });
    upsertJob(workspace, { id: "interrupted-cleanup", status: "completed", logFile: interruptedLog });
    const db = new DatabaseSync(resolveStateFile(workspace));
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO log_cleanup_intents(job_id,path) VALUES (?,?)").run("interrupted-cleanup", interruptedLog);
    db.prepare("DELETE FROM jobs WHERE id=?").run("interrupted-cleanup");
    db.exec("COMMIT");
    db.close();
    assert.equal(getJob(workspace, "interrupted-cleanup"), null);
    assert.equal(fs.existsSync(interruptedLog), false);
    const verify = new DatabaseSync(resolveStateFile(workspace));
    assert.equal(verify.prepare("SELECT COUNT(*) AS count FROM log_cleanup_intents").get().count, 0);
    verify.close();
  } finally {
    cleanup();
  }
});

test("focused config and job updates leave unrelated durable rows intact", () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    admitJob(workspace, admission(workspace));
    upsertJob(workspace, { id: "legacy-job", status: "completed", summary: "legacy fixture" });
    setConfig(workspace, "stopReviewGate", true);
    upsertJob(workspace, { id: "legacy-job", title: "updated" });
    assert.equal(getConfig(workspace).stopReviewGate, true);
    assert.equal(getJob(workspace, "legacy-job").title, "updated");
    assert.equal(getJob(workspace, "job-1").requestId, "request-1");
    assert.equal(fs.existsSync(path.join(resolveJobsDir(workspace), "job-1.json")), false);
  } finally {
    cleanup();
  }
});

test("tracked execution persists exact progress and bounded output without stale completion fields", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const job = { id: "tracked-job", workspaceRoot: workspace, title: "Synthetic tracked job", summary: "fixture" };
    const logFile = createJobLogFile(workspace, job.id, job.title);
    appendLogLine(logFile, "x".repeat(MAX_JOB_LOG_BYTES * 2));
    assert.ok(fs.statSync(logFile).size <= MAX_JOB_LOG_BYTES);
    assert.match(fs.readFileSync(logFile, "utf8"), /log truncated/);

    const execution = await runTrackedJob(job, async (ownerContext) => {
      const progress = createJobProgressUpdater(workspace, job.id, { ownerContext });
      progress({ phase: "running", threadId: "native-thread", turnId: "native-turn" });
      requestJobCancel(workspace, job.id, "cancel-progress");
      return {
        exitStatus: 0,
        terminalStatus: "interrupted",
        payload: { rawOutput: "r".repeat(MAX_JOB_RESULT_BYTES * 2) },
        rendered: "o".repeat(MAX_JOB_RENDERED_BYTES * 2)
      };
    }, { logFile });

    const saved = getJob(workspace, job.id);
    assert.equal(execution.terminalStatus, "interrupted");
    assert.equal(saved.status, "cancelled");
    assert.equal(saved.threadId, "native-thread");
    assert.equal(saved.turnId, "native-turn");
    assert.equal(saved.logFile, logFile);
    assert.ok(saved.cancelRequestedAt);
    assert.equal(saved.resultTruncated, true);
    assert.equal(saved.renderedTruncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(saved.result)) <= MAX_JOB_RESULT_BYTES + 64);
    assert.ok(Buffer.byteLength(saved.rendered) <= MAX_JOB_RENDERED_BYTES);
    assert.ok(fs.statSync(logFile).size <= MAX_JOB_LOG_BYTES);
  } finally {
    cleanup();
  }
});

test("structured results with many short fields fall back below the strict byte ceiling", async () => {
  const cleanup = usePluginData();
  try {
    const workspace = cleanup.workspace();
    const job = { id: "structured-result-job", workspaceRoot: workspace, title: "Structured result fixture" };
    const execution = await runTrackedJob(job, async () => ({
      exitStatus: 0,
      terminalStatus: "completed",
      payload: {
        jobId: "native-job-exact",
        status: "completed",
        terminalStatus: "completed",
        threadId: "native-thread-exact",
        turnId: "native-turn-exact",
        rawOutput: `useful-output-prefix ${"r".repeat(10_000)}`,
        items: Array.from({ length: 70_000 }, () => "x")
      },
      rendered: "synthetic completion"
    }));

    const saved = getJob(workspace, job.id);
    const serialized = JSON.stringify(saved.result);
    assert.ok(Buffer.byteLength(serialized) <= MAX_JOB_RESULT_BYTES);
    assert.equal(saved.resultTruncated, true);
    assert.equal(saved.result.outputTruncated, true);
    assert.equal(saved.result.jobId, "native-job-exact");
    assert.equal(saved.result.status, "completed");
    assert.equal(saved.result.terminalStatus, "completed");
    assert.equal(saved.result.threadId, "native-thread-exact");
    assert.equal(saved.result.turnId, "native-turn-exact");
    assert.ok(Buffer.byteLength(saved.result.rawOutput) <= 2 * 1024);
    assert.ok(saved.result.rawOutput.startsWith("useful-output-prefix"));
    assert.equal(execution.terminalStatus, "completed");
  } finally {
    cleanup();
  }
});

test("job log writers reject symlinks", () => {
  const cleanup = usePluginData();
  const outsideDir = makeTempDir();
  try {
    const workspace = cleanup.workspace();
    const logFile = createJobLogFile(workspace, "symlink-job", "fixture");
    const outside = path.join(outsideDir, "outside.log");
    fs.writeFileSync(outside, "protected\n");
    fs.rmSync(logFile);
    fs.symlinkSync(outside, logFile);
    assert.throws(() => appendLogLine(logFile, "should not write"), /private regular file|Opened job log/);
    assert.equal(fs.readFileSync(outside, "utf8"), "protected\n");
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
    cleanup();
  }
});
