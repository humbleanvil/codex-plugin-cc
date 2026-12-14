import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { FALLBACK_STATE_ROOT_DIR, resolveStateDir, STATE_DIR_ENV } from "./state-paths.mjs";

const STATE_VERSION = 2;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const LEGACY_STATE_DIR_ENV = "CODEX_COMPANION_LEGACY_STATE_DIR";
const STATE_FILE_NAME = "state.sqlite";
const LEGACY_STATE_FILE_NAME = "state.json";
const LEGACY_BROKER_FILE_NAME = "broker.json";
const JOBS_DIR_NAME = "jobs";
const MAX_RETAINED_JOBS = 50;
const MAX_REQUEST_TOMBSTONES = 10_000;
const HEARTBEAT_TIMEOUT_MS = 30_000;
const MAX_RETAINED_PER_WORKTREE = 50;
const MAX_RETAINED_PER_REPOSITORY = 250;
const MAX_RETAINED_TOTAL = 1_000;
const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted", "abandoned", "not-dispatched"]);
const WORKER_TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: { stopReviewGate: false },
    jobs: []
  };
}

export { resolveStateDir };

function legacyTempStateDir(stateDir) {
  return path.join(os.tmpdir(), "codex-companion", path.basename(stateDir));
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME, resolveWorktreeIdentity(cwd).worktreeId);
}

function runGit(cwd, args) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  return execFileSync("git", ["-C", path.resolve(cwd), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env }).trim();
}

function statIdentity(target) {
  const stat = fs.statSync(target);
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

function resolveWorktreeIdentity(cwd) {
  if (typeof cwd !== "string" || !cwd) throw new Error("A current Git worktree path is required.");
  let workspaceRoot;
  let commonDir;
  let gitDir;
  let head;
  try {
    workspaceRoot = fs.realpathSync.native(runGit(cwd, ["rev-parse", "--show-toplevel"]));
    commonDir = fs.realpathSync.native(runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
    gitDir = fs.realpathSync.native(runGit(cwd, ["rev-parse", "--absolute-git-dir"]));
    head = runGit(cwd, ["rev-parse", "HEAD"]);
    const registeredWorktrees = runGit(commonDir, ["worktree", "list", "--porcelain", "-z"])
      .split("\0")
      .filter((field) => field.startsWith("worktree "))
      .map((field) => path.resolve(field.slice("worktree ".length)));
    if (!registeredWorktrees.includes(workspaceRoot)) {
      throw new Error(`Git worktree ${workspaceRoot} is not registered in common directory ${commonDir}.`);
    }
  } catch (error) {
    throw new Error(`Could not verify registered Git worktree identity for ${cwd}.`, { cause: error });
  }
  const repositoryRoot = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : workspaceRoot;
  const repositoryId = createHash("sha256").update(`${commonDir}\n${statIdentity(commonDir)}`).digest("hex");
  const worktreeId = createHash("sha256").update(`${workspaceRoot}\n${statIdentity(workspaceRoot)}\n${gitDir}\n${statIdentity(gitDir)}\n${repositoryId}`).digest("hex");
  return { repositoryId, worktreeId, repositoryRoot, workspaceRoot, commonDir, gitDir, head };
}

export function getWorktreeIdentity(cwd) {
  const identity = resolveWorktreeIdentity(cwd);
  return {
    repositoryId: identity.repositoryId,
    worktreeId: identity.worktreeId,
    repositoryRoot: identity.repositoryRoot,
    workspaceRoot: identity.workspaceRoot,
    commonDir: identity.commonDir,
    gitDir: identity.gitDir,
    sourceHead: identity.head
  };
}

function statePathForDir(stateDir) {
  return path.join(stateDir, STATE_FILE_NAME);
}

function ensurePrivateStateDir(stateDir) {
  try {
    const existing = fs.lstatSync(stateDir);
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new Error(`State directory is not a regular directory: ${stateDir}`);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const created = fs.lstatSync(stateDir);
  if (!created.isDirectory() || created.isSymbolicLink()) throw new Error(`State directory is not a regular directory: ${stateDir}`);
  fs.chmodSync(stateDir, 0o700);
}

function regularFileOrMissing(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      throw new Error(`Legacy state input is not a private regular file: ${file}`);
    }
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function regularDirectoryOrMissing(dir) {
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`State directory is not a regular directory: ${dir}`);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function legacyStateDirForIdentity(identity) {
  const workspaceRoot = identity.workspaceRoot;
  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
  const suffix = `${slug}-${hash}`;
  const explicitProfile = Boolean(process.env[STATE_DIR_ENV] || process.env.CODEX_COMPANION_TRUST_PROFILE);
  if (explicitProfile) {
    const roots = [path.join(resolveStateDir(), suffix)];
    if (process.env[LEGACY_STATE_DIR_ENV]) roots.push(path.join(path.resolve(process.env[LEGACY_STATE_DIR_ENV]), suffix));
    return [...new Set(roots)];
  }
  const roots = [];
  if (process.env[PLUGIN_DATA_ENV]) roots.push(path.join(process.env[PLUGIN_DATA_ENV], "state", suffix));
  roots.push(path.join(FALLBACK_STATE_ROOT_DIR, suffix));
  return [...new Set(roots.flatMap((candidate) => [candidate, legacyTempStateDir(candidate)]))];
}

function readLegacyState(candidates) {
  if (typeof candidates === "string") candidates = [candidates, legacyTempStateDir(candidates)];
  const found = [];
  for (const candidate of [...new Set(candidates)]) {
    let stat;
    try { stat = fs.lstatSync(candidate); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Legacy state directory is not a regular directory: ${candidate}`);
    const candidateDatabase = path.join(candidate, STATE_FILE_NAME);
    const candidateWal = `${candidateDatabase}-wal`;
    const candidateShm = `${candidateDatabase}-shm`;
    if (regularFileOrMissing(candidateDatabase) || regularFileOrMissing(candidateWal) || regularFileOrMissing(candidateShm)) {
      throw new Error(`An unreleased per-worktree SQLite candidate exists at ${candidateDatabase}; preserve the entire evidence directory (including SQLite sidecars), quiesce it, and move it out of legacy discovery before retrying. No candidate bytes were changed.`);
    }
    let hasJobRecords = false;
    const jobsDir = path.join(candidate, JOBS_DIR_NAME);
    if (regularDirectoryOrMissing(jobsDir)) hasJobRecords = fs.readdirSync(jobsDir).some((name) => name.endsWith(".json"));
    if (regularFileOrMissing(path.join(candidate, LEGACY_STATE_FILE_NAME)) || regularFileOrMissing(path.join(candidate, LEGACY_BROKER_FILE_NAME)) || hasJobRecords) found.push(candidate);
  }
  if (found.length > 1) {
    throw new Error(`Legacy JSON state exists in multiple locations (${found.join(", ")}); resolve the duplicate state before retrying.`);
  }
  const sourceDir = found[0];
  if (!sourceDir) return null;
  const sourceStat = fs.lstatSync(sourceDir);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw new Error(`Legacy state directory is not a regular directory: ${sourceDir}`);

  const legacyStateFile = path.join(sourceDir, LEGACY_STATE_FILE_NAME);
  const jobsDir = path.join(sourceDir, JOBS_DIR_NAME);
  let parsed = { config: {}, jobs: [] };
  if (regularFileOrMissing(legacyStateFile)) {
    try { parsed = JSON.parse(fs.readFileSync(legacyStateFile, "utf8")); }
    catch (error) { throw new Error(`Legacy state is corrupt at ${legacyStateFile}; refusing migration.`, { cause: error }); }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.jobs)) {
      throw new Error(`Legacy state has an unsupported shape at ${legacyStateFile}; refusing migration.`);
    }
  }

  const jobFiles = [];
  try {
    const dirStat = fs.lstatSync(jobsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error(`Legacy jobs directory is not a regular directory: ${jobsDir}`);
    for (const name of fs.readdirSync(jobsDir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(jobsDir, name);
      regularFileOrMissing(file);
      let value;
      try {
        value = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (error) {
        throw new Error(`Legacy job record is corrupt at ${file}; refusing migration.`, { cause: error });
      }
      const idFromFile = name.slice(0, -".json".length);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(idFromFile) || !value || typeof value !== "object" || Array.isArray(value) || value.id !== idFromFile) {
        throw new Error(`Legacy job record identity is inconsistent at ${file}; refusing migration.`);
      }
      jobFiles.push({ file, value });
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const indexedIds = new Set();
  for (const job of parsed.jobs) {
    if (!job || typeof job !== "object" || Array.isArray(job) || typeof job.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(job.id) || indexedIds.has(job.id)) {
      throw new Error(`Legacy job index has an invalid or duplicate job id in ${legacyStateFile}; refusing migration.`);
    }
    indexedIds.add(job.id);
  }
  if (parsed.jobs.some((job) => job.status === "queued" || job.status === "running") || jobFiles.some(({ value }) => value?.status === "queued" || value?.status === "running")) {
    throw new Error(`Legacy state has queued or running jobs in ${sourceDir}; stop them and retry migration.`);
  }

  const brokerFile = path.join(sourceDir, LEGACY_BROKER_FILE_NAME);
  let broker = null;
  if (regularFileOrMissing(brokerFile)) {
    try { broker = JSON.parse(fs.readFileSync(brokerFile, "utf8")); }
    catch (error) { throw new Error(`Legacy broker metadata is corrupt at ${brokerFile}; refusing migration.`, { cause: error }); }
    if (!broker || typeof broker !== "object" || Array.isArray(broker)) throw new Error(`Legacy broker metadata has an unsupported shape at ${brokerFile}.`);
  }
  const legacyLogs = new Map();
  for (const job of [...parsed.jobs, ...jobFiles.map(({ value }) => value)]) {
    if (typeof job?.id !== "string" || typeof job.logFile !== "string") continue;
    const resolved = path.resolve(job.logFile);
    if (path.dirname(resolved) !== path.resolve(jobsDir) || path.basename(resolved) !== `${job.id}.log`) continue;
    if (regularFileOrMissing(resolved)) legacyLogs.set(job.id, resolved);
  }
  return { parsed, jobFiles, legacyStateFile: fs.existsSync(legacyStateFile) ? legacyStateFile : null, jobsDir, sourceDir, broker, brokerFile: broker ? brokerFile : null, legacyLogs };
}

function backupLegacyState(backupParent, legacy) {
  if (!legacy) return null;
  const backupDir = path.join(backupParent, "state-json-backup");
  const stagingDir = path.join(backupParent, ".state-json-backup-staging");
  ensurePrivateStateDir(backupParent);
  const inputs = [legacy.legacyStateFile, ...legacy.jobFiles.map((entry) => entry.file), legacy.brokerFile].filter(Boolean);
  const manifest = {
    sourceDir: legacy.sourceDir,
    files: inputs.map((file) => ({ name: path.basename(file), sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex") })).sort((left, right) => left.name.localeCompare(right.name))
  };
  const manifestPath = path.join(backupDir, "manifest.json");
  const backupExists = regularDirectoryOrMissing(backupDir);
  const stagingExists = regularDirectoryOrMissing(stagingDir);
  if (backupExists && regularFileOrMissing(path.join(backupDir, "backup-complete"))) {
    regularFileOrMissing(manifestPath);
    let existing;
    try { existing = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch {}
    if (JSON.stringify(existing) !== JSON.stringify(manifest)) throw new Error(`Completed legacy backup does not match the current migration inputs at ${backupDir}.`);
    return backupDir;
  }
  if (stagingExists) fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { mode: 0o700 });
  if (legacy.legacyStateFile) fs.copyFileSync(legacy.legacyStateFile, path.join(stagingDir, LEGACY_STATE_FILE_NAME), fs.constants.COPYFILE_EXCL);
  for (const entry of legacy.jobFiles) {
    fs.copyFileSync(entry.file, path.join(stagingDir, path.basename(entry.file)), fs.constants.COPYFILE_EXCL);
  }
  if (legacy.brokerFile) {
    fs.copyFileSync(legacy.brokerFile, path.join(stagingDir, LEGACY_BROKER_FILE_NAME), fs.constants.COPYFILE_EXCL);
  }
  fs.writeFileSync(path.join(stagingDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  fs.writeFileSync(path.join(stagingDir, "backup-complete"), `${nowIso()}\n`, { mode: 0o600, flag: "wx" });
  if (backupExists) fs.rmSync(backupDir, { recursive: true, force: true });
  fs.renameSync(stagingDir, backupDir);
  return backupDir;
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS repositories (
      id TEXT PRIMARY KEY,
      canonical_root TEXT NOT NULL,
      common_dir TEXT NOT NULL,
      common_dir_identity TEXT NOT NULL,
      registered_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worktrees (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES repositories(id),
      canonical_root TEXT NOT NULL,
      git_dir TEXT NOT NULL,
      root_identity TEXT NOT NULL,
      git_dir_identity TEXT NOT NULL,
      source_head TEXT NOT NULL,
      registered_at TEXT NOT NULL,
      current INTEGER NOT NULL DEFAULT 1 CHECK(current IN (0,1))
    );
    CREATE INDEX IF NOT EXISTS worktrees_root ON worktrees(canonical_root,current);
    CREATE TABLE IF NOT EXISTS worktree_grants (
      session_id TEXT NOT NULL,
      worktree_id TEXT NOT NULL REFERENCES worktrees(id),
      repository_id TEXT NOT NULL REFERENCES repositories(id),
      permission_profile TEXT NOT NULL CHECK(permission_profile IN ('read-only','workspace-write')),
      generation INTEGER NOT NULL,
      granted_at TEXT NOT NULL,
      revoked_at TEXT,
      PRIMARY KEY(session_id, worktree_id)
    );
    CREATE INDEX IF NOT EXISTS worktree_grants_session ON worktree_grants(session_id,revoked_at,worktree_id);
    CREATE TABLE IF NOT EXISTS config (
      worktree_id TEXT NOT NULL REFERENCES worktrees(id),
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      PRIMARY KEY(worktree_id,key)
    );
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worktree_migrations (
      worktree_id TEXT PRIMARY KEY REFERENCES worktrees(id),
      source_dir TEXT,
      backup_dir TEXT,
      imported_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS legacy_cleanup_receipts (
      worktree_id TEXT PRIMARY KEY REFERENCES worktree_migrations(worktree_id),
      source_dir TEXT NOT NULL,
      backup_dir TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      committed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      durable INTEGER NOT NULL DEFAULT 0,
      repository_id TEXT REFERENCES repositories(id),
      worktree_id TEXT REFERENCES worktrees(id),
      coordinator_id TEXT NOT NULL DEFAULT 'manual-cli',
      grant_generation INTEGER,
      writable INTEGER NOT NULL DEFAULT 0 CHECK(writable IN (0,1)),
      manual_uncorrelated INTEGER NOT NULL DEFAULT 0 CHECK(manual_uncorrelated IN (0,1)),
      request_id TEXT,
      repository_root TEXT,
      worktree_root TEXT,
      task_key TEXT,
      role TEXT,
      owner_session_id TEXT,
      owner_session_generation INTEGER NOT NULL DEFAULT 0,
      session_detached INTEGER NOT NULL DEFAULT 0,
      owner_id TEXT,
      owner_generation INTEGER NOT NULL DEFAULT 0,
      owner_detached INTEGER NOT NULL DEFAULT 0,
      owner_detached_at TEXT,
      owner_outcome TEXT,
      heartbeat_at INTEGER,
      acknowledged_at TEXT,
      cancel_operation_id TEXT,
      cancel_requested_at TEXT,
      CHECK (durable IN (0, 1)),
      CHECK (session_detached IN (0, 1)),
      CHECK (owner_detached IN (0, 1))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_writer_worktree
      ON jobs(worktree_id)
      WHERE writable = 1 AND status IN ('queued', 'running', 'unknown');
    CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_writer_task
      ON jobs(repository_id, task_key)
      WHERE writable = 1 AND task_key IS NOT NULL AND task_key <> '' AND status IN ('queued', 'running', 'unknown');
    CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_manual_writer_repo
      ON jobs(repository_id)
      WHERE writable = 1 AND manual_uncorrelated = 1 AND status IN ('queued', 'running', 'unknown');
    CREATE INDEX IF NOT EXISTS jobs_updated_at ON jobs(repository_id,worktree_id,updated_at DESC);
    CREATE TABLE IF NOT EXISTS requests (
      worktree_id TEXT NOT NULL REFERENCES worktrees(id),
      coordinator_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(coordinator_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS operations (
      operation_id TEXT NOT NULL,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      fingerprint TEXT,
      status TEXT NOT NULL,
      outcome_json TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY(job_id,operation_id)
    );
    CREATE TABLE IF NOT EXISTS log_cleanup_intents (
      job_id TEXT PRIMARY KEY,
      path TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_owners (
      session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL,
      detached_at TEXT,
      attached_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS broker_sessions (
      worktree_id TEXT PRIMARY KEY REFERENCES worktrees(id),
      state TEXT NOT NULL,
      epoch TEXT NOT NULL,
      generation INTEGER NOT NULL,
      owner_id TEXT,
      lease_until INTEGER NOT NULL DEFAULT 0,
      endpoint TEXT,
      pid_file TEXT,
      log_file TEXT,
      session_dir TEXT,
      pid INTEGER,
      updated_at TEXT NOT NULL
    );
  `);
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function takeMigrationLock(stateDir) {
  const lockFile = path.join(stateDir, ".state-migration.lock");
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      const owner = { pid: process.pid, createdAt: Date.now(), lockId: randomUUID() };
      try {
        fs.writeFileSync(fd, JSON.stringify(owner));
      } catch (error) {
        fs.closeSync(fd);
        throw new Error(`Could not publish state migration lock owner metadata at ${lockFile}; preserve the lock and inspect it before retrying.`, { cause: error });
      }
      return () => {
        fs.closeSync(fd);
        let current;
        try {
          const stat = fs.lstatSync(lockFile);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`State migration lock is not a regular file: ${lockFile}`);
          current = JSON.parse(fs.readFileSync(lockFile, "utf8"));
        } catch (error) {
          throw new Error(`State migration lock ownership could not be verified at ${lockFile}; refusing to remove it.`, { cause: error });
        }
        if (current?.lockId !== owner.lockId || current?.pid !== owner.pid) {
          throw new Error(`State migration lock ownership changed at ${lockFile}; refusing to remove another process's lock.`);
        }
        fs.unlinkSync(lockFile);
      };
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      try {
        const stat = fs.lstatSync(lockFile);
        if (stat.nlink === 0) continue;
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
          throw new Error(`State migration lock path is not a private regular file at ${lockFile}; stop all plugin clients and brokers, verify no state operation is active, then inspect and recover only this path.`);
        }
      } catch (statError) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
      }
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
  let finalOwner = null;
  try {
    const stat = fs.lstatSync(lockFile);
    if (stat.nlink === 0) throw new Error(`State migration lock disappeared while waiting at ${lockFile}; retry the operation.`);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      throw new Error(`State migration lock path is not a private regular file at ${lockFile}; stop all plugin clients and brokers, verify no state operation is active, then inspect and recover only this path.`);
    }
    try { finalOwner = JSON.parse(fs.readFileSync(lockFile, "utf8")); } catch {}
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(`State migration lock disappeared while waiting at ${lockFile}; retry the operation.`);
    throw error;
  }
  if (Number.isSafeInteger(finalOwner?.pid) && finalOwner.pid > 0) {
    if (!isProcessAlive(finalOwner.pid)) {
      throw new Error(`State migration lock owner ${finalOwner.pid} is not running. Stop all plugin clients and brokers, verify no state operation is active, then remove only ${lockFile} and retry.`);
    }
    throw new Error(`Timed out waiting for state migration lock ${lockFile} held by process ${finalOwner.pid}; stop all plugin clients and brokers before retrying.`);
  }
  throw new Error(`State migration lock owner metadata is incomplete or invalid at ${lockFile}; refusing to remove it. Stop all plugin clients and brokers, verify no state operation is active, inspect the lock, and remove only that file before retrying.`);
}

function legacyJobIds(legacy) {
  const jobFileById = new Map((legacy.jobFiles ?? []).map(({ value }) => [value.id, value]));
  const indexById = new Map((legacy.parsed?.jobs ?? []).map((job) => [job.id, job]));
  return { jobFileById, indexById, ids: new Set([...indexById.keys(), ...jobFileById.keys()]) };
}

function assertLegacyJobIdsAvailable(db, legacy) {
  if (!legacy) return;
  const { ids } = legacyJobIds(legacy);
  const priorJob = db.prepare("SELECT worktree_id FROM jobs WHERE id=?");
  for (const id of ids) {
    const existing = priorJob.get(id);
    if (existing) {
      throw new Error(`Legacy job id ${id} already exists in worktree ${existing.worktree_id}; refusing migration and preserving ${legacy.sourceDir}.`);
    }
  }
}

function importLegacyState(db, legacy, identity) {
  if (!legacy) return;
  const { jobFileById, indexById, ids } = legacyJobIds(legacy);
  assertLegacyJobIdsAvailable(db, legacy);
  const config = { ...defaultState().config, ...(legacy.parsed?.config ?? {}) };
  const putConfig = db.prepare("INSERT INTO config(worktree_id,key, value_json) VALUES (?, ?, ?) ON CONFLICT(worktree_id,key) DO UPDATE SET value_json = excluded.value_json");
  for (const [key, value] of Object.entries(config)) {
    putConfig.run(identity.worktreeId, key, JSON.stringify(value));
  }
  const insertJob = db.prepare(`
    INSERT INTO jobs(id,created_at,updated_at,status,payload_json,durable,repository_id,worktree_id,coordinator_id,writable,manual_uncorrelated,
      repository_root,worktree_root,task_key,role,owner_session_id,owner_session_generation)
    VALUES (?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?)
  `);
  for (const id of ids) {
    const indexRecord = indexById.get(id) ?? {};
    const job = { ...indexRecord, ...(jobFileById.get(id) ?? {}) };
    const createdAt = job.createdAt ?? nowIso();
    const updatedAt = job.updatedAt ?? createdAt;
    const logFile = legacy.logFilesByJobId?.get(job.id) ?? job.logFile ?? null;
    const writable = Boolean(job.write || job.permissionProfile === "workspace-write" || job.request?.write);
    const taskKey = typeof job.taskKey === "string" && job.taskKey.trim() ? job.taskKey.trim() : null;
    insertJob.run(job.id, createdAt, updatedAt, job.status ?? "unknown", JSON.stringify({ ...job, ...(logFile ? { logFile } : {}), createdAt, updatedAt }),
      identity.repositoryId, identity.worktreeId, job.ownerSessionId ?? job.sessionId ?? "manual-cli", writable ? 1 : 0,
      writable && !taskKey ? 1 : 0, identity.repositoryRoot, identity.workspaceRoot, taskKey, job.role ?? null,
      job.ownerSessionId ?? job.sessionId ?? null, Number(job.ownerSessionGeneration ?? 0));
  }
  if (legacy.broker) {
    const timestamp = nowIso();
    db.prepare(`INSERT OR IGNORE INTO broker_sessions(worktree_id,state,epoch,generation,owner_id,lease_until,endpoint,pid_file,log_file,session_dir,pid,updated_at)
      VALUES (?,'legacy',?,?,NULL,0,?,?,?,?,?,?)`).run(identity.worktreeId,
      legacy.broker.epoch ?? randomUUID(), 0, legacy.broker.endpoint ?? null, legacy.broker.pidFile ?? null,
      legacy.broker.logFile ?? null, legacy.broker.sessionDir ?? null, Number.isInteger(legacy.broker.pid) ? legacy.broker.pid : null, timestamp
    );
  }
}

function legacyInputFiles(legacy) {
  return [legacy?.legacyStateFile, ...(legacy?.jobFiles ?? []).map((entry) => entry.file), legacy?.brokerFile].filter(Boolean);
}

function legacyInputManifest(legacy) {
  return legacyInputFiles(legacy).map((file) => ({
    relativePath: path.relative(legacy.sourceDir, file).split(path.sep).join("/"),
    sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex")
  })).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

function verifyLegacyCleanupReceipt(legacy, receipt, worktreeId) {
  if (!legacy || !receipt || legacy.sourceDir !== receipt.source_dir) {
    throw new Error("Legacy source no longer matches its committed cleanup receipt; preserve it and resolve the migration manually.");
  }
  let original;
  try { original = JSON.parse(String(receipt.manifest_json)); }
  catch (error) { throw new Error("Committed legacy cleanup receipt is corrupt; refusing source retirement.", { cause: error }); }
  if (!Array.isArray(original)) throw new Error("Committed legacy cleanup receipt has an unsupported manifest; refusing source retirement.");
  const expected = new Map(original.map((entry) => [entry.relativePath, entry.sha256]));
  const remaining = legacyInputManifest(legacy);
  for (const entry of remaining) {
    if (expected.get(entry.relativePath) !== entry.sha256) {
      throw new Error(`Legacy source changed or gained an input after committed migration (${entry.relativePath}); refusing reimport or deletion.`);
    }
  }
  if (receipt.backup_dir !== path.join(resolveStateDir(), "legacy-backups", worktreeId)) {
    throw new Error("Committed legacy backup path is outside the installation cleanup area.");
  }
  const backupDir = path.join(receipt.backup_dir, "state-json-backup");
  if (!regularDirectoryOrMissing(backupDir) || !regularFileOrMissing(path.join(backupDir, "backup-complete"))) {
    throw new Error("Committed legacy backup is missing or incomplete; refusing source retirement.");
  }
  let backupManifest;
  try { backupManifest = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8")); }
  catch (error) { throw new Error("Committed legacy backup manifest is corrupt; refusing source retirement.", { cause: error }); }
  const backupFiles = original.map((entry) => ({ name: path.basename(entry.relativePath), sha256: entry.sha256 })).sort((left, right) => left.name.localeCompare(right.name));
  if (new Set(backupFiles.map((entry) => entry.name)).size !== backupFiles.length || backupManifest.sourceDir !== receipt.source_dir || JSON.stringify(backupManifest.files) !== JSON.stringify(backupFiles)) {
    throw new Error("Committed legacy backup does not match its cleanup receipt; refusing source retirement.");
  }
  for (const entry of backupFiles) {
    const file = path.join(backupDir, entry.name);
    if (!regularFileOrMissing(file) || createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== entry.sha256) {
      throw new Error(`Committed legacy backup input is missing or changed (${entry.name}); refusing source retirement.`);
    }
  }
  return expected;
}

function deriveLegacyCleanupReceipt(legacy, migration, worktreeId) {
  const expectedBackupParent = path.join(resolveStateDir(), "legacy-backups", worktreeId);
  if (!legacy || migration.source_dir !== legacy.sourceDir || migration.backup_dir !== expectedBackupParent) {
    throw new Error("Committed legacy migration paths do not identify the current source and backup; refusing source retirement.");
  }
  const backupDir = path.join(expectedBackupParent, "state-json-backup");
  if (!regularDirectoryOrMissing(backupDir) || !regularFileOrMissing(path.join(backupDir, "backup-complete"))) {
    throw new Error("Prior committed migration has no complete private backup; preserve the remaining source for manual recovery.");
  }
  let backupManifest;
  try { backupManifest = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8")); }
  catch (error) { throw new Error("Prior committed migration backup manifest is corrupt; preserve the remaining source.", { cause: error }); }
  if (backupManifest.sourceDir !== legacy.sourceDir || !Array.isArray(backupManifest.files)) {
    throw new Error("Prior committed migration backup does not identify this source directory.");
  }
  const seen = new Set();
  const manifest = backupManifest.files.map((entry) => {
    if (!entry || typeof entry.name !== "string" || typeof entry.sha256 !== "string" || seen.has(entry.name)) {
      throw new Error("Prior committed migration backup has ambiguous input names; preserve the remaining source.");
    }
    seen.add(entry.name);
    let relativePath;
    if (entry.name === LEGACY_STATE_FILE_NAME || entry.name === LEGACY_BROKER_FILE_NAME) {
      relativePath = entry.name;
    } else if (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.json$/.test(entry.name)) {
      relativePath = `jobs/${entry.name}`;
    } else {
      throw new Error(`Prior committed migration backup contains an ambiguous input name (${entry.name}).`);
    }
    const backupFile = path.join(backupDir, entry.name);
    if (!regularFileOrMissing(backupFile) || createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex") !== entry.sha256) {
      throw new Error(`Prior committed migration backup input is missing or changed (${entry.name}).`);
    }
    return { relativePath, sha256: entry.sha256 };
  }).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  const expected = new Map(manifest.map((entry) => [entry.relativePath, entry.sha256]));
  for (const entry of legacyInputManifest(legacy)) {
    if (expected.get(entry.relativePath) !== entry.sha256) {
      throw new Error(`Remaining legacy input changed or was added after migration (${entry.relativePath}); refusing reimport or deletion.`);
    }
  }
  return {
    worktree_id: worktreeId,
    source_dir: legacy.sourceDir,
    backup_dir: expectedBackupParent,
    manifest_json: JSON.stringify(manifest),
    committed_at: migration.imported_at
  };
}

function cleanupLegacyJson(legacy, receipt, worktreeId) {
  if (!legacy) return;
  const expected = verifyLegacyCleanupReceipt(legacy, receipt, worktreeId);
  for (const file of legacyInputFiles(legacy)) {
    const relativePath = path.relative(legacy.sourceDir, file).split(path.sep).join("/");
    const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (expected.get(relativePath) !== hash) throw new Error(`Legacy input changed during cleanup (${relativePath}); refusing deletion.`);
    fs.rmSync(file);
  }
}

function migrateLegacyLogs(destinationJobsDir, legacy) {
  if (!legacy) return;
  if (!legacy.legacyLogs?.size || path.resolve(legacy.sourceDir) === path.resolve(destinationJobsDir)) {
    legacy.logFilesByJobId = legacy.legacyLogs ?? new Map();
    return;
  }
  const jobsDir = destinationJobsDir;
  const stagingDir = path.join(path.dirname(jobsDir), `.state-log-migration-${path.basename(jobsDir)}-staging`);
  if (!regularDirectoryOrMissing(jobsDir)) fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const jobsStat = fs.lstatSync(jobsDir);
  if (!jobsStat.isDirectory() || jobsStat.isSymbolicLink()) throw new Error(`Jobs directory is not a regular directory: ${jobsDir}`);
  fs.chmodSync(jobsDir, 0o700);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { mode: 0o700 });
  const migrated = new Map();
  for (const [jobId, source] of legacy.legacyLogs) {
    const sourceStat = fs.lstatSync(source);
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.nlink !== 1) throw new Error(`Legacy job log is not a private regular file: ${source}`);
    const target = path.join(jobsDir, `${jobId}.log`);
    try {
      const targetStat = fs.lstatSync(target);
      if (!targetStat.isFile() || targetStat.isSymbolicLink() || targetStat.nlink !== 1) throw new Error(`Target job log is not a private regular file: ${target}`);
      const sourceHash = createHash("sha256").update(fs.readFileSync(source)).digest("hex");
      const targetHash = createHash("sha256").update(fs.readFileSync(target)).digest("hex");
      if (sourceHash !== targetHash) throw new Error(`A different job log already exists at ${target}; refusing migration.`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const staged = path.join(stagingDir, `${jobId}.log`);
      fs.copyFileSync(source, staged, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(staged, 0o600);
      fs.renameSync(staged, target);
    }
    migrated.set(jobId, target);
  }
  fs.rmSync(stagingDir, { recursive: true, force: true });
  legacy.logFilesByJobId = migrated;
}

function initializeStore(db, stateDir, legacy) {
  void stateDir;
  void legacy;
  db.exec("BEGIN IMMEDIATE");
  try {
    createSchema(db);
    db.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES ('schema_version','2')").run();
    db.exec("PRAGMA user_version = 2");
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

function verifyStorePath(dbPath) {
  try {
    const stat = fs.lstatSync(dbPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`State database is not a private regular file: ${dbPath}`);
    fs.chmodSync(dbPath, 0o600);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");

// The file is never replaced automatically: it is the only record of job
// custody and grants, and starting empty could dispatch a second writer.
function assertSqliteFile(dbPath) {
  const header = Buffer.alloc(SQLITE_HEADER.length);
  const fd = fs.openSync(dbPath, "r");
  let length;
  try {
    length = fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (length === 0 || header.subarray(0, length).equals(SQLITE_HEADER)) return;
  throw new Error(`State database is not a SQLite database: ${dbPath}. Nothing was changed. After checking that no Codex job is still running, move this file aside (keep it) and the next command creates an empty store. Job history, worktree grants and settings held in the old file are not recovered.`);
}

function openDatabase(dbPath) {
  if (!verifyStorePath(dbPath)) {
    try {
      const fd = fs.openSync(dbPath, "wx", 0o600);
      fs.closeSync(fd);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      verifyStorePath(dbPath);
    }
  }
  assertSqliteFile(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;");
    const mode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (mode !== "wal") db.exec("PRAGMA journal_mode = WAL");
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

function openInitializedDatabase(stateDir, dbPath) {
  // The file can already exist while its first opener is changing journal mode
  // or publishing the schema. Serialize only open/bootstrap; run the integrity
  // scan and caller's ordinary transactions after releasing the lock.
  const releaseLock = takeMigrationLock(stateDir);
  let db;
  let failure;
  try {
    db = openDatabase(dbPath);
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (schemaVersion > STATE_VERSION) throw new Error(`State database version ${schemaVersion} is newer than this plugin supports.`);
    if (schemaVersion === 0) {
      const applicationTables = Number(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().count);
      if (applicationTables > 0) throw new Error("State database has no committed schema version but contains tables; refusing to guess or import.");
      initializeStore(db, stateDir, null);
      fs.chmodSync(dbPath, 0o600);
    }
    const committedVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (committedVersion !== STATE_VERSION) throw new Error(`State database has no supported committed schema version (${committedVersion}).`);
  } catch (error) {
    failure = error;
  }
  try {
    releaseLock();
  } catch (error) {
    failure ??= error;
  }
  if (failure) {
    try { db?.close(); } catch {}
    throw failure;
  }
  try {
    const integrity = db.prepare("PRAGMA quick_check").get()?.quick_check;
    if (integrity !== "ok") {
      throw new Error(`State database integrity check failed (${integrity ?? "unknown"}) for ${dbPath}; refusing to continue.`);
    }
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

function openStoreDir(stateDir) {
  ensurePrivateStateDir(stateDir);
  const dbPath = statePathForDir(stateDir);
  let db = openInitializedDatabase(stateDir, dbPath);
  try {
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") throw new Error("State database is not in WAL mode; refusing to continue.");
    db.exec("CREATE TABLE IF NOT EXISTS log_cleanup_intents (job_id TEXT PRIMARY KEY, path TEXT NOT NULL)");
    db.exec(`CREATE TABLE IF NOT EXISTS legacy_cleanup_receipts (
      worktree_id TEXT PRIMARY KEY REFERENCES worktree_migrations(worktree_id),
      source_dir TEXT NOT NULL,
      backup_dir TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      committed_at TEXT NOT NULL
    )`);
    drainLogCleanupIntents(db, stateDir);
    return db;
  } catch (error) {
    db?.close();
    throw error;
  }
}

function registerCurrentWorktree(db, cwd) {
  const identity = resolveWorktreeIdentity(cwd);
  let legacy = null;
  let backupDir = null;
  try {
    db.exec("BEGIN IMMEDIATE");
    legacy = readLegacyState(legacyStateDirForIdentity(identity));
    backupDir = legacy ? path.join(resolveStateDir(), "legacy-backups", identity.worktreeId) : null;
    const existingMigration = db.prepare("SELECT * FROM worktree_migrations WHERE worktree_id=?").get(identity.worktreeId);
    let receipt = existingMigration ? db.prepare("SELECT * FROM legacy_cleanup_receipts WHERE worktree_id=?").get(identity.worktreeId) : null;
    if (existingMigration && legacy) {
      if (!receipt) {
        receipt = deriveLegacyCleanupReceipt(legacy, existingMigration, identity.worktreeId);
        db.prepare("INSERT INTO legacy_cleanup_receipts(worktree_id,source_dir,backup_dir,manifest_json,committed_at) VALUES (?,?,?,?,?)")
          .run(receipt.worktree_id, receipt.source_dir, receipt.backup_dir, receipt.manifest_json, receipt.committed_at);
      }
      verifyLegacyCleanupReceipt(legacy, receipt, identity.worktreeId);
    } else if (!existingMigration && legacy) {
      assertLegacyJobIdsAvailable(db, legacy);
      backupLegacyState(backupDir, legacy);
      migrateLegacyLogs(resolveJobsDir(cwd), legacy);
    }

    const timestamp = nowIso();
    db.prepare(`INSERT OR IGNORE INTO repositories(id,canonical_root,common_dir,common_dir_identity,registered_at)
      VALUES (?,?,?,?,?)`).run(identity.repositoryId, identity.repositoryRoot, identity.commonDir, statIdentity(identity.commonDir), timestamp);
    db.prepare("UPDATE worktrees SET current=0 WHERE canonical_root=? AND current=1 AND id<>?").run(identity.workspaceRoot, identity.worktreeId);
    db.prepare(`INSERT OR IGNORE INTO worktrees(id,repository_id,canonical_root,git_dir,root_identity,git_dir_identity,source_head,registered_at,current)
      VALUES (?,?,?,?,?,?,?,?,1)`).run(identity.worktreeId, identity.repositoryId, identity.workspaceRoot, identity.gitDir,
      statIdentity(identity.workspaceRoot), statIdentity(identity.gitDir), identity.head, timestamp);
    db.prepare("UPDATE worktrees SET current=1,source_head=? WHERE id=? AND repository_id=?").run(identity.head, identity.worktreeId, identity.repositoryId);
    const alreadyMigrated = db.prepare("SELECT * FROM worktree_migrations WHERE worktree_id=?").get(identity.worktreeId);
    if (!alreadyMigrated) {
      importLegacyState(db, legacy, identity);
      db.prepare("INSERT OR IGNORE INTO worktree_migrations(worktree_id,source_dir,backup_dir,imported_at) VALUES (?,?,?,?)")
        .run(identity.worktreeId, legacy?.sourceDir ?? null, backupDir, nowIso());
      if (legacy) {
        db.prepare("INSERT INTO legacy_cleanup_receipts(worktree_id,source_dir,backup_dir,manifest_json,committed_at) VALUES (?,?,?,?,?)")
          .run(identity.worktreeId, legacy.sourceDir, backupDir, JSON.stringify(legacyInputManifest(legacy)), nowIso());
      }
    } else if (legacy && alreadyMigrated.backup_dir !== backupDir) {
      throw new Error(`Legacy state source changed after it was imported for worktree ${identity.worktreeId}.`);
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }

  if (backupDir) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const currentLegacy = readLegacyState(legacyStateDirForIdentity(identity));
      if (currentLegacy) {
        const receipt = db.prepare("SELECT * FROM legacy_cleanup_receipts WHERE worktree_id=?").get(identity.worktreeId);
        if (!receipt) throw new Error(`Committed legacy migration for ${identity.worktreeId} has no cleanup receipt; preserve ${currentLegacy.sourceDir} and resolve manually.`);
        verifyLegacyCleanupReceipt(currentLegacy, receipt, identity.worktreeId);
        const completion = path.join(receipt.backup_dir, "state-json-backup", "migration-complete");
        if (!regularFileOrMissing(completion)) fs.writeFileSync(completion, `${nowIso()}\n`, { mode: 0o600, flag: "wx" });
        cleanupLegacyJson(currentLegacy, receipt, identity.worktreeId);
      }
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }
  return identity;
}

function openInstallationStore() {
  return openStoreDir(resolveStateDir());
}

function openStore(cwd) {
  const db = openInstallationStore();
  try {
    registerCurrentWorktree(db, cwd);
    drainLogCleanupIntents(db, resolveStateDir());
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function brokerSessionFromRow(row) {
  if (!row) return null;
  const session = {
    endpoint: row.endpoint ?? null,
    pidFile: row.pid_file ?? null,
    logFile: row.log_file ?? null,
    sessionDir: row.session_dir ?? null,
    pid: row.pid ?? null,
    epoch: row.epoch,
    generation: Number(row.generation),
    ownerId: row.owner_id ?? null
  };
  return {
    state: row.state,
    epoch: row.epoch,
    generation: Number(row.generation),
    ownerId: row.owner_id ?? null,
    leaseUntil: Number(row.lease_until ?? 0),
    ...session,
    session
  };
}

export function getBrokerSession(cwd) {
  const db = openStore(cwd);
  try {
    return brokerSessionFromRow(db.prepare("SELECT * FROM broker_sessions WHERE worktree_id=?").get(resolveWorktreeIdentity(cwd).worktreeId));
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {{ownerId?: string, leaseMs?: number, expectedEpoch?: string}} options */
export function beginBrokerStartup(cwd, { ownerId = randomUUID(), leaseMs = 30_000, expectedEpoch } = {}) {
  if (typeof ownerId !== "string" || !ownerId) throw new Error("A broker startup owner id is required.");
  const lease = Math.max(5_000, Math.min(Number(leaseMs) || 30_000, 120_000));
  const db = openStore(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
    const current = db.prepare("SELECT * FROM broker_sessions WHERE worktree_id=?").get(worktreeId);
    const now = Date.now();
    if (current && expectedEpoch !== current.epoch) {
      const session = brokerSessionFromRow(current);
      db.exec("COMMIT");
      return { claimed: false, ...session };
    }
    if (!current && expectedEpoch != null) {
      db.exec("COMMIT");
      return { claimed: false, epoch: null, generation: 0, ownerId: null };
    }
    if (current && ["starting", "running"].includes(String(current.state)) && Number(current.lease_until) > now) {
      const session = brokerSessionFromRow(current);
      db.exec("COMMIT");
      return { claimed: false, ...session };
    }
    const generation = Number(current?.generation ?? 0) + 1;
    const epoch = randomUUID();
    db.prepare(`INSERT INTO broker_sessions(worktree_id,state,epoch,generation,owner_id,lease_until,endpoint,pid_file,log_file,session_dir,pid,updated_at)
      VALUES (?,'starting',?,?,?, ?,NULL,NULL,NULL,NULL,NULL,?)
      ON CONFLICT(worktree_id) DO UPDATE SET state='starting',epoch=excluded.epoch,generation=excluded.generation,owner_id=excluded.owner_id,
        lease_until=excluded.lease_until,endpoint=NULL,pid_file=NULL,log_file=NULL,session_dir=NULL,pid=NULL,updated_at=excluded.updated_at`).run(
      worktreeId, epoch, generation, ownerId, now + lease, nowIso()
    );
    db.exec("COMMIT");
    return { claimed: true, epoch, generation, ownerId, leaseUntil: now + lease };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {{ownerId?: string, epoch?: string, generation?: number, session?: {endpoint: string, pidFile?: string, logFile?: string, sessionDir?: string, pid?: number}, leaseMs?: number}} input */
export function publishBrokerSession(cwd, { ownerId, epoch, generation, session, leaseMs = 30_000 } = {}) {
  if (!session?.endpoint || !ownerId || !epoch || !Number.isSafeInteger(generation)) throw new Error("Broker publication requires owner, epoch, generation and endpoint.");
  const lease = Math.max(5_000, Math.min(Number(leaseMs) || 30_000, 120_000));
  const db = openStore(cwd);
  try {
    const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
    const updated = db.prepare(`UPDATE broker_sessions SET state='running',lease_until=?,endpoint=?,pid_file=?,log_file=?,session_dir=?,pid=?,updated_at=?
      WHERE worktree_id=? AND state='starting' AND owner_id=? AND epoch=? AND generation=?`).run(
      Date.now() + lease, session.endpoint, session.pidFile ?? null, session.logFile ?? null, session.sessionDir ?? null,
      Number.isInteger(session.pid) ? session.pid : null, nowIso(), worktreeId, ownerId, epoch, generation
    );
    return { published: updated.changes === 1, session: getBrokerSession(cwd) };
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {{ownerId?: string, epoch?: string, generation?: number, leaseMs?: number}} input */
export function heartbeatBrokerSession(cwd, { ownerId, epoch, generation, leaseMs = 30_000 } = {}) {
  const lease = Math.max(5_000, Math.min(Number(leaseMs) || 30_000, 120_000));
  const db = openStore(cwd);
  try {
    const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
    const updated = db.prepare(`UPDATE broker_sessions SET lease_until=?,updated_at=?
      WHERE worktree_id=? AND state='running' AND owner_id=? AND epoch=? AND generation=?`).run(Date.now() + lease, nowIso(), worktreeId, ownerId, epoch, generation);
    return updated.changes === 1;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {{ownerId?: string, epoch?: string, generation?: number}} input */
export function abandonBrokerStartup(cwd, { ownerId, epoch, generation } = {}) {
  const db = openStore(cwd);
  try {
    const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
    const updated = db.prepare(`UPDATE broker_sessions SET state='failed',lease_until=0,updated_at=?
      WHERE worktree_id=? AND state='starting' AND owner_id=? AND epoch=? AND generation=?`).run(nowIso(), worktreeId, ownerId, epoch, generation);
    return updated.changes === 1;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {{ownerId?: string, epoch?: string, generation?: number}} input */
export function clearBrokerSession(cwd, { ownerId, epoch, generation } = {}) {
  const db = openStore(cwd);
  try {
    const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
    const deleted = db.prepare("DELETE FROM broker_sessions WHERE worktree_id=? AND owner_id=? AND epoch=? AND generation=?").run(worktreeId, ownerId, epoch, generation);
    return deleted.changes === 1;
  } finally {
    db.close();
  }
}

function ensureStateDir(cwd) {
  const stateDir = resolveStateDir();
  ensurePrivateStateDir(stateDir);
  const jobsRoot = path.join(stateDir, JOBS_DIR_NAME);
  if (!regularDirectoryOrMissing(jobsRoot)) fs.mkdirSync(jobsRoot, { recursive: true, mode: 0o700 });
  const jobsRootStat = fs.lstatSync(jobsRoot);
  if (!jobsRootStat.isDirectory() || jobsRootStat.isSymbolicLink()) throw new Error(`Jobs root is not a regular directory: ${jobsRoot}`);
  fs.chmodSync(jobsRoot, 0o700);
  const jobsDir = resolveJobsDir(cwd);
  if (!regularDirectoryOrMissing(jobsDir)) fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const jobsStat = fs.lstatSync(jobsDir);
  if (!jobsStat.isDirectory() || jobsStat.isSymbolicLink()) throw new Error(`Jobs directory is not a regular directory: ${jobsDir}`);
  fs.chmodSync(jobsDir, 0o700);
  const db = openStore(cwd);
  db.close();
}

function parseJobRow(row) {
  if (!row) {
    return null;
  }
  const job = JSON.parse(row.payload_json);
  Object.assign(job, {
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: row.status,
    durable: Boolean(row.durable),
    repositoryId: row.repository_id ?? null,
    worktreeId: row.worktree_id ?? null,
    grantGeneration: row.grant_generation == null ? null : Number(row.grant_generation),
    writable: Boolean(row.writable),
    manualUncorrelated: Boolean(row.manual_uncorrelated),
    acknowledgedAt: row.acknowledged_at ?? null,
    ownerSessionId: row.owner_session_id ?? null,
    sessionDetached: Boolean(row.session_detached),
    ownerId: row.owner_id ?? null,
    ownerGeneration: Number(row.owner_generation ?? 0),
    ownerDetached: Boolean(row.owner_detached),
    ownerDetachedAt: row.owner_detached_at ?? null,
    ownerOutcome: row.owner_outcome ?? null,
    cancelRequestedAt: row.cancel_requested_at ?? null,
    cancelOperationId: row.cancel_operation_id ?? null
  });
  return job;
}

function markStaleOwnersUnknown(db, predicate = "1 = 1", args = []) {
  const cutoff = Date.now() - HEARTBEAT_TIMEOUT_MS;
  const cutoffIso = new Date(cutoff).toISOString();
  db.prepare(`
    UPDATE jobs
    SET status = 'unknown', owner_outcome = 'unknown', owner_detached = 1, owner_detached_at = COALESCE(owner_detached_at, ?), updated_at = ?
    WHERE (${predicate}) AND status IN ('queued', 'running')
      AND ((heartbeat_at IS NOT NULL AND heartbeat_at < ?) OR (heartbeat_at IS NULL AND updated_at < ?))
  `).run(nowIso(), nowIso(), ...args, cutoff, cutoffIso);
}

function loadConfig(db, worktreeId) {
  const config = { ...defaultState().config };
  for (const row of db.prepare("SELECT key, value_json FROM config WHERE worktree_id=?").all(worktreeId)) {
    config[row.key] = JSON.parse(row.value_json);
  }
  return config;
}

function safePrivateJobLog(stateDir, jobId, candidate) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(String(jobId))) return null;
  const jobsDir = path.join(stateDir, JOBS_DIR_NAME);
  if (typeof candidate !== "string") return null;
  const resolved = path.resolve(candidate);
  const relative = path.relative(jobsDir, resolved);
  const components = relative.split(path.sep);
  if (components.length !== 2 || !/^[a-f0-9]{64}$/.test(components[0]) || components[1] !== `${jobId}.log`) return null;
  const worktreeJobsDir = path.join(jobsDir, components[0]);
  const expected = path.join(worktreeJobsDir, components[1]);
  try {
    const dirStat = fs.lstatSync(jobsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || (dirStat.mode & 0o077) !== 0) throw new Error(`Job log directory is not private: ${jobsDir}`);
  } catch (error) {
    if (error?.code === "ENOENT") return expected;
    throw error;
  }
  try {
    const dirStat = fs.lstatSync(worktreeJobsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || (dirStat.mode & 0o077) !== 0) throw new Error(`Worktree job log directory is not private: ${worktreeJobsDir}`);
  } catch (error) {
    if (error?.code === "ENOENT") return expected;
    throw error;
  }
  try {
    const stat = fs.lstatSync(expected);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`Job log is not a private regular file: ${expected}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return expected;
}

function drainLogCleanupIntents(db, stateDir) {
  const intents = db.prepare("SELECT job_id, path FROM log_cleanup_intents ORDER BY job_id").all();
  for (const { job_id: jobId, path: candidate } of intents) {
    const safePath = safePrivateJobLog(stateDir, jobId, candidate);
    if (!safePath) throw new Error(`Refusing unsafe job log cleanup intent for ${jobId}.`);
    try { fs.unlinkSync(safePath); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    db.prepare("DELETE FROM log_cleanup_intents WHERE job_id=? AND path=?").run(jobId, candidate);
  }
}

function pruneJobRows(db, stateDir) {
  const addIntent = db.prepare("INSERT OR IGNORE INTO log_cleanup_intents(job_id,path) VALUES (?,?)");
  const deleteEligible = (scopeSql, scopeArgs, maximum) => {
    const predicate = `(${scopeSql})`;
    const protectedCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM jobs WHERE ${predicate} AND
      (status IN ('queued','running','unknown') OR (durable=1 AND acknowledged_at IS NULL))`).get(...scopeArgs).count);
    const eligible = db.prepare(`SELECT id,payload_json FROM jobs WHERE ${predicate}
      AND status NOT IN ('queued','running','unknown') AND (durable=0 OR acknowledged_at IS NOT NULL)
      ORDER BY updated_at DESC,id DESC`).all(...scopeArgs);
    for (const { id, payload_json: payloadJson } of eligible.slice(Math.max(0, maximum - Math.min(maximum, protectedCount)))) {
      let payload;
      try { payload = JSON.parse(String(payloadJson)); } catch { payload = {}; }
      const logPath = typeof payload.logFile === "string" ? safePrivateJobLog(stateDir, id, payload.logFile) : null;
      if (logPath) addIntent.run(id, logPath);
      db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
    }
  };
  const worktrees = db.prepare("SELECT DISTINCT worktree_id FROM jobs WHERE worktree_id IS NOT NULL").all();
  for (const { worktree_id: worktreeId } of worktrees) {
    deleteEligible("worktree_id=?", [worktreeId], MAX_RETAINED_PER_WORKTREE);
  }
  const repositories = db.prepare("SELECT DISTINCT repository_id FROM jobs WHERE repository_id IS NOT NULL").all();
  for (const { repository_id: repositoryId } of repositories) {
    deleteEligible("repository_id=?", [repositoryId], MAX_RETAINED_PER_REPOSITORY);
  }
  deleteEligible("1=1", [], MAX_RETAINED_TOTAL);
}

function getJobRow(db, jobId, worktreeId) {
  markStaleOwnersUnknown(db, "id = ? AND worktree_id = ?", [jobId, worktreeId]);
  return parseJobRow(db.prepare("SELECT * FROM jobs WHERE id = ? AND worktree_id = ?").get(jobId, worktreeId));
}

export function generateJobId(prefix = "job") {
  return `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

function upsertJobInTransaction(db, jobPatch, identity = null) {
  if (!jobPatch?.id) {
    throw new Error("A job id is required to persist a job.");
  }
  identity ??= resolveWorktreeIdentity(jobPatch.workspaceRoot ?? jobPatch.worktreeRoot ?? process.cwd());
  const timestamp = nowIso();
  const existingRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobPatch.id);
  const existing = parseJobRow(existingRow);
  if (existing?.worktreeId && existing.worktreeId !== identity.worktreeId) {
    throw new Error(`Job id ${jobPatch.id} belongs to a different worktree incarnation.`);
  }
  if (existing) {
    if (existing.durable || existing.ownerId || ["running", "unknown"].includes(String(existing.status))) {
      throw new Error(`Job ${jobPatch.id} is claimed or unresolved and cannot be rewritten through upsertJob; use its current owner generation.`);
    }
    if (TERMINAL_JOB_STATUSES.has(String(existing.status))) {
      const displayFields = new Set(["id", "title", "summary", "description"]);
      if (Object.keys(jobPatch).some((key) => !displayFields.has(key))) {
        throw new Error(`Job ${jobPatch.id} has a terminal outcome; upsertJob only permits display metadata changes.`);
      }
    }
  }
  if (existing?.ownerId && (jobPatch.ownerId !== existing.ownerId || Number(jobPatch.ownerGeneration) !== Number(existing.ownerGeneration))) {
    throw new Error(`Durable job ${jobPatch.id} must be updated by its current owner generation.`);
  }
  const next = {
    ...(existing ?? { createdAt: timestamp }),
    ...jobPatch,
    id: jobPatch.id,
    repositoryId: identity.repositoryId,
    worktreeId: identity.worktreeId,
    repositoryRoot: identity.repositoryRoot,
    worktreeRoot: identity.workspaceRoot,
    createdAt: existing?.createdAt ?? jobPatch.createdAt ?? timestamp,
    updatedAt: jobPatch.updatedAt ?? timestamp
  };
  const writable = Boolean(next.write || next.permissionProfile === "workspace-write" || next.request?.write);
  const taskKey = typeof next.taskKey === "string" && next.taskKey.trim() ? next.taskKey.trim() : null;
  const manualUncorrelated = writable && !next.durable && !taskKey;
  const coordinatorId = next.ownerSessionId ?? next.sessionId ?? "manual-cli";
  if (writable) {
    const conflicting = db.prepare(`SELECT id FROM jobs WHERE id<>? AND repository_id=? AND writable=1
      AND status IN ('queued','running','unknown') AND
      (worktree_id=? OR manual_uncorrelated=1 OR ?=1 OR (task_key=? AND ?<>'')) LIMIT 1`)
      .get(next.id, identity.repositoryId, identity.worktreeId, manualUncorrelated ? 1 : 0, taskKey ?? "", taskKey ?? "");
    if (conflicting) throw new Error(`Writable execution conflicts with unresolved writer ${conflicting.id} in this repository/worktree.`);
  }
  Object.assign(next, { taskKey, coordinatorId, writable, manualUncorrelated });
  db.prepare(`
      INSERT INTO jobs(id, created_at, updated_at, status, payload_json, durable,repository_id,worktree_id,coordinator_id,grant_generation,writable,manual_uncorrelated,request_id,
      repository_root, worktree_root, task_key, role, owner_session_id, session_detached,
      owner_session_generation, owner_id, owner_generation, owner_detached, owner_detached_at, owner_outcome, heartbeat_at, acknowledged_at,
      cancel_operation_id, cancel_requested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at, updated_at=excluded.updated_at,
      status=excluded.status, payload_json=excluded.payload_json,repository_id=excluded.repository_id,worktree_id=excluded.worktree_id,
      coordinator_id=excluded.coordinator_id,grant_generation=excluded.grant_generation,writable=excluded.writable,manual_uncorrelated=excluded.manual_uncorrelated,
      repository_root=excluded.repository_root,worktree_root=excluded.worktree_root,task_key=excluded.task_key,role=excluded.role
  `).run(
    next.id, next.createdAt, next.updatedAt, next.status ?? "queued", JSON.stringify(next),
    next.durable ? 1 : 0, identity.repositoryId, identity.worktreeId, coordinatorId, next.grantGeneration ?? null,
    writable ? 1 : 0, manualUncorrelated ? 1 : 0, next.requestId ?? null, identity.repositoryRoot, identity.workspaceRoot,
    next.taskKey ?? null, next.role ?? null, next.ownerSessionId ?? next.sessionId ?? null,
    next.sessionDetached ? 1 : 0, Number(next.ownerSessionGeneration ?? 0), next.ownerId ?? null, Number(next.ownerGeneration ?? 0),
    next.ownerDetached ? 1 : 0, next.ownerDetachedAt ?? null, next.ownerOutcome ?? null, next.heartbeatAt ?? null,
    next.acknowledgedAt ?? null, next.cancelOperationId ?? null, next.cancelRequestedAt ?? null
  );
  return next;
}

export function upsertJob(cwd, jobPatch) {
  const db = openStore(cwd);
  const identity = resolveWorktreeIdentity(cwd);
  const stateDir = resolveStateDir();
  try {
    db.exec("BEGIN IMMEDIATE");
    const next = upsertJobInTransaction(db, jobPatch, identity);
    pruneJobRows(db, stateDir);
    db.exec("COMMIT");
    drainLogCleanupIntents(db, stateDir);
    return { ...defaultState(), config: loadConfig(db, identity.worktreeId), jobs: db.prepare("SELECT * FROM jobs WHERE worktree_id=? ORDER BY updated_at DESC").all(identity.worktreeId).map(parseJobRow), job: next };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function getJob(cwd, jobId) {
  const db = openStore(cwd);
  try {
    return getJobRow(db, jobId, resolveWorktreeIdentity(cwd).worktreeId);
  } finally {
    db.close();
  }
}

export function listJobs(cwd) {
  const db = openStore(cwd);
  try {
    const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
    markStaleOwnersUnknown(db, "worktree_id=?", [worktreeId]);
    return db.prepare("SELECT * FROM jobs WHERE worktree_id=? ORDER BY updated_at DESC,id DESC").all(worktreeId).map(parseJobRow);
  } finally {
    db.close();
  }
}

export function setConfig(cwd, key, value) {
  const db = openStore(cwd);
  const identity = resolveWorktreeIdentity(cwd);
  try {
    db.prepare("INSERT INTO config(worktree_id,key, value_json) VALUES (?, ?, ?) ON CONFLICT(worktree_id,key) DO UPDATE SET value_json = excluded.value_json").run(identity.worktreeId, key, JSON.stringify(value));
    return { ...defaultState(), config: loadConfig(db, identity.worktreeId), jobs: db.prepare("SELECT * FROM jobs WHERE worktree_id=? ORDER BY updated_at DESC").all(identity.worktreeId).map(parseJobRow) };
  } finally {
    db.close();
  }
}

export function getConfig(cwd) {
  const db = openStore(cwd);
  try {
    return loadConfig(db, resolveWorktreeIdentity(cwd).worktreeId);
  } finally {
    db.close();
  }
}

function currentSessionOwner(db, sessionId) {
  return db.prepare("SELECT generation,detached_at FROM session_owners WHERE session_id=?").get(sessionId);
}

function jobGrantMatches(db, job, identity) {
  if (!job?.durable || !job.owner_session_id) return true;
  if (job.worktree_id !== identity.worktreeId || job.repository_id !== identity.repositoryId) return false;
  const grant = db.prepare(`SELECT permission_profile,generation FROM worktree_grants
    WHERE session_id=? AND worktree_id=? AND repository_id=? AND revoked_at IS NULL`).get(job.owner_session_id, identity.worktreeId, identity.repositoryId);
  if (!grant || Number(grant.generation) !== Number(job.grant_generation)) return false;
  return !job.writable || grant.permission_profile === "workspace-write";
}

function worktreeGrantShape(row) {
  if (!row) return null;
  const grant = {
    sessionId: row.session_id,
    repositoryId: row.repository_id,
    worktreeId: row.worktree_id,
    workspaceRoot: row.canonical_root,
    permissionProfile: row.permission_profile,
    grantGeneration: Number(row.generation),
    generation: Number(row.generation),
    grantedAt: row.granted_at,
    current: Boolean(row.current),
    revokedAt: row.revoked_at ?? null
  };
  return grant;
}

export function grantWorktree(cwd, sessionId, permissionProfile) {
  if (typeof sessionId !== "string" || !sessionId || !["read-only", "workspace-write"].includes(permissionProfile)) {
    throw new Error("An attached Claude session and a valid permission profile are required to grant a worktree.");
  }
  const db = openStore(cwd);
  const identity = resolveWorktreeIdentity(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    const owner = currentSessionOwner(db, sessionId);
    if (!owner || owner.detached_at != null) throw new Error(`Claude session ${sessionId} is not currently attached.`);
    const current = db.prepare("SELECT * FROM worktrees WHERE id=? AND current=1").get(identity.worktreeId);
    if (!current || current.repository_id !== identity.repositoryId || current.canonical_root !== identity.workspaceRoot || current.git_dir !== identity.gitDir) {
      throw new Error("The requested worktree incarnation is no longer current.");
    }
    const prior = db.prepare("SELECT * FROM worktree_grants WHERE session_id=? AND worktree_id=?").get(sessionId, identity.worktreeId);
    const same = prior && prior.revoked_at == null && prior.permission_profile === permissionProfile;
    const generation = same ? Number(prior.generation) : Number(prior?.generation ?? 0) + 1;
    const timestamp = nowIso();
    db.prepare(`INSERT INTO worktree_grants(session_id,worktree_id,repository_id,permission_profile,generation,granted_at,revoked_at)
      VALUES (?,?,?,?,?,?,NULL) ON CONFLICT(session_id,worktree_id) DO UPDATE SET repository_id=excluded.repository_id,
      permission_profile=excluded.permission_profile,generation=excluded.generation,granted_at=excluded.granted_at,revoked_at=NULL`)
      .run(sessionId, identity.worktreeId, identity.repositoryId, permissionProfile, generation, same ? prior.granted_at : timestamp);
    const grant = worktreeGrantShape(db.prepare(`SELECT g.*,w.canonical_root,w.current FROM worktree_grants g JOIN worktrees w ON w.id=g.worktree_id
      WHERE g.session_id=? AND g.worktree_id=?`).get(sessionId, identity.worktreeId));
    db.exec("COMMIT");
    return { granted: true, grant, worktreeId: identity.worktreeId, repositoryId: identity.repositoryId, workspaceRoot: identity.workspaceRoot };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function getWorktreeGrant(cwd, sessionId) {
  const db = openInstallationStore();
  const identity = resolveWorktreeIdentity(cwd);
  try {
    const row = db.prepare(`SELECT g.*,w.canonical_root,w.current FROM worktree_grants g JOIN worktrees w ON w.id=g.worktree_id
      WHERE g.session_id=? AND g.worktree_id=? AND g.revoked_at IS NULL`).get(sessionId, identity.worktreeId);
    if (!row || row.repository_id !== identity.repositoryId || !row.current) return null;
    return { grant: worktreeGrantShape(row), worktreeId: row.worktree_id, repositoryId: row.repository_id, workspaceRoot: row.canonical_root };
  } finally {
    db.close();
  }
}

function boundedLimit(limit) {
  return Math.max(1, Math.min(Number.isInteger(limit) ? limit : 25, 100));
}

function decodeCursor(cursor, shape) {
  if (cursor == null) return null;
  try {
    const value = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (!value || value.shape !== shape) throw new Error();
    return value;
  } catch {
    throw new Error("Coordinator pagination cursor is invalid or belongs to a different listing.");
  }
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function listWorktreeGrants(sessionId, { cursor = null, limit = 50 } = {}) {
  if (typeof sessionId !== "string" || !sessionId) throw new Error("A Claude session id is required.");
  const db = openInstallationStore();
  const pageSize = boundedLimit(limit);
  const after = decodeCursor(cursor, "grants");
  try {
    const owner = currentSessionOwner(db, sessionId);
    if (!owner || owner.detached_at != null) return { worktrees: [], nextCursor: null };
    const rows = db.prepare(`SELECT g.*,w.canonical_root,w.current,w.git_dir,w.root_identity,w.git_dir_identity,w.source_head
      FROM worktree_grants g JOIN worktrees w ON w.id=g.worktree_id WHERE g.session_id=? AND g.revoked_at IS NULL
      AND (? IS NULL OR w.id>?) ORDER BY w.id LIMIT ?`).all(sessionId, after?.lastId ?? null, after?.lastId ?? null, pageSize + 1);
    const page = rows.slice(0, pageSize).map((row) => {
      let current = Boolean(row.current);
      if (current) {
        try {
          const identity = resolveWorktreeIdentity(row.canonical_root);
          current = identity.worktreeId === row.worktree_id && identity.repositoryId === row.repository_id;
        } catch { current = false; }
      }
      return { ...worktreeGrantShape(row), current, sourceHead: row.source_head };
    });
    const nextCursor = rows.length > pageSize ? encodeCursor({ shape: "grants", lastId: page.at(-1)?.worktreeId }) : null;
    return { worktrees: page, nextCursor };
  } finally {
    db.close();
  }
}

function coordinatorJobFromRow(row) {
  const job = parseJobRow(row);
  job.workspaceRoot = row.canonical_root;
  job.worktreeRoot = row.canonical_root;
  job.repositoryRoot = row.repository_root;
  let current = Boolean(row.current);
  if (current) {
    try { current = resolveWorktreeIdentity(row.canonical_root).worktreeId === row.worktree_id; }
    catch { current = false; }
  }
  job.staleWorktreeIncarnation = !current;
  return job;
}

export function listCoordinatorJobs(sessionId, { cursor = null, limit = 25 } = {}) {
  if (typeof sessionId !== "string" || !sessionId) throw new Error("A Claude session id is required.");
  const db = openInstallationStore();
  const pageSize = boundedLimit(limit);
  const after = decodeCursor(cursor, "jobs");
  try {
    const owner = currentSessionOwner(db, sessionId);
    if (!owner || owner.detached_at != null) return { jobs: [], nextCursor: null };
    markStaleOwnersUnknown(db, "owner_session_id=?", [sessionId]);
    const priority = "CASE WHEN j.status IN ('queued','running','unknown') THEN 0 WHEN j.durable=1 AND j.acknowledged_at IS NULL THEN 1 ELSE 2 END";
    const afterSql = after ? `AND (${priority}>? OR (${priority}=? AND (j.created_at<? OR (j.created_at=? AND j.id<?))))` : "";
    const rows = db.prepare(`SELECT j.*,w.canonical_root,w.current FROM jobs j JOIN worktree_grants g ON g.worktree_id=j.worktree_id
      JOIN worktrees w ON w.id=j.worktree_id WHERE g.session_id=? AND g.revoked_at IS NULL AND j.coordinator_id=?
      ${afterSql} ORDER BY ${priority},j.created_at DESC,j.id DESC LIMIT ?`).all(...(after ? [sessionId, sessionId, after.priority, after.priority, after.createdAt, after.createdAt, after.id, pageSize + 1] : [sessionId, sessionId, pageSize + 1]));
    const page = rows.slice(0, pageSize).map(coordinatorJobFromRow);
    const last = rows.length > pageSize ? rows[page.length - 1] : null;
    const lastPriority = last ? (last.status === "queued" || last.status === "running" || last.status === "unknown" ? 0 : (last.durable && last.acknowledged_at == null ? 1 : 2)) : null;
    const nextCursor = last ? encodeCursor({ shape: "jobs", priority: lastPriority, createdAt: last.created_at, id: last.id }) : null;
    return { jobs: page, nextCursor };
  } finally {
    db.close();
  }
}

export function getCoordinatorJob(sessionId, jobId) {
  if (typeof sessionId !== "string" || !sessionId || typeof jobId !== "string" || !jobId) return null;
  const db = openInstallationStore();
  try {
    const owner = currentSessionOwner(db, sessionId);
    if (!owner || owner.detached_at != null) return null;
    markStaleOwnersUnknown(db, "id=? AND coordinator_id=?", [jobId, sessionId]);
    const row = db.prepare(`SELECT j.*,w.canonical_root,w.current FROM jobs j JOIN worktree_grants g ON g.worktree_id=j.worktree_id
      JOIN worktrees w ON w.id=j.worktree_id WHERE g.session_id=? AND g.revoked_at IS NULL AND j.coordinator_id=? AND j.id=?`).get(sessionId, sessionId, jobId);
    return row ? coordinatorJobFromRow(row) : null;
  } finally {
    db.close();
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function admitJob(cwd, admission) {
  const { requestId, repositoryRoot, worktreeRoot, taskKey } = admission ?? {};
  let { role, job, request } = admission ?? {};
  if (![requestId, taskKey, role].every((value) => typeof value === "string" && value.length > 0)) {
    throw new Error("Durable job admission requires requestId, taskKey and role.");
  }
  if (!job?.id) {
    throw new Error("Durable job admission requires a job record with an id.");
  }
  const ownerSessionId = admission.ownerSessionId ?? job.ownerSessionId ?? job.sessionId ?? null;
  const ownerSessionGeneration = admission.ownerSessionGeneration ?? job.ownerSessionGeneration ?? 0;
  const identity = resolveWorktreeIdentity(cwd);
  if ((repositoryRoot && path.resolve(repositoryRoot) !== path.resolve(identity.repositoryRoot)) || (worktreeRoot && path.resolve(worktreeRoot) !== path.resolve(identity.workspaceRoot)) || (job.workspaceRoot && path.resolve(job.workspaceRoot) !== path.resolve(identity.workspaceRoot))) {
    throw new Error("Durable job admission roots do not match the verified current worktree identity.");
  }
  if ((admission.repositoryId && admission.repositoryId !== identity.repositoryId) || (admission.worktreeId && admission.worktreeId !== identity.worktreeId)) {
    throw new Error("Durable job admission identity does not match the verified current repository/worktree incarnation.");
  }
  const coordinatorId = ownerSessionId ?? "manual-cli";
  const writable = Boolean(job.write || job.permissionProfile === "workspace-write" || request?.write);
  const fingerprintRequest = admission.fingerprintRequest ?? request;
  const fingerprint = createHash("sha256").update(canonicalJson({ repositoryId: identity.repositoryId, worktreeId: identity.worktreeId, taskKey, role, ownerSessionId, request: fingerprintRequest })).digest("hex");
  const db = openStore(cwd);
  const stateDir = resolveStateDir();
  try {
    db.exec("BEGIN IMMEDIATE");
    if (ownerSessionId) {
      const owner = db.prepare("SELECT generation,detached_at FROM session_owners WHERE session_id=?").get(ownerSessionId);
      if (!owner || owner.detached_at != null || Number(owner.generation) !== Number(ownerSessionGeneration)) {
        throw new Error(`Session owner generation is stale or detached for ${ownerSessionId}.`);
      }
      const grant = db.prepare("SELECT permission_profile,generation FROM worktree_grants WHERE session_id=? AND worktree_id=? AND revoked_at IS NULL").get(ownerSessionId, identity.worktreeId);
      if (!grant || Number(grant.generation) !== Number(admission.grantGeneration)) {
        throw new Error(`No current worktree grant matches session ${ownerSessionId} and generation ${admission.grantGeneration ?? "missing"}.`);
      }
      if (writable && grant.permission_profile !== "workspace-write") {
        throw new Error("The current worktree grant is read-only and cannot admit a writable execution.");
      }
    }
    const priorRequest = db.prepare("SELECT * FROM requests WHERE coordinator_id=? AND request_id=?").get(coordinatorId, requestId);
    if (priorRequest) {
      if (priorRequest.fingerprint !== fingerprint) {
        throw new Error(`Request id ${requestId} was reused with different task data.`);
      }
      db.exec("COMMIT");
      return { created: false, duplicate: true, job: getJobRow(db, priorRequest.job_id, identity.worktreeId) };
    }
    if (typeof admission.prepare === "function") {
      const prepared = admission.prepare({ role, job, request });
      if (prepared?.role) role = prepared.role;
      if (prepared?.job) job = { ...job, ...prepared.job };
      if (prepared?.request) request = { ...request, ...prepared.request };
    }
    const duplicateReadOnly = !writable ? db.prepare(`SELECT id FROM jobs WHERE worktree_id=? AND task_key=? AND role=? AND durable=1
      AND writable=0 AND status IN ('queued','running','unknown') LIMIT 1`).get(identity.worktreeId, taskKey, role) : null;
    if (duplicateReadOnly) {
      db.exec("COMMIT");
      return { created: false, duplicate: true, activeKey: true, job: getJobRow(db, duplicateReadOnly.id, identity.worktreeId) };
    }
    const duplicateTask = writable ? db.prepare(`SELECT * FROM jobs WHERE repository_id=? AND writable=1
      AND status IN ('queued','running','unknown') AND (worktree_id=? OR manual_uncorrelated=1 OR ?=1 OR task_key=?) LIMIT 1`)
      .get(identity.repositoryId, identity.worktreeId, taskKey ? 0 : 1, taskKey) : null;
    if (duplicateTask) {
      db.exec("COMMIT");
      return { created: false, duplicate: true, activeKey: true, job: duplicateTask.worktree_id === identity.worktreeId ? getJobRow(db, duplicateTask.id, identity.worktreeId) : null };
    }
    const countProtected = (sql, args) => Number(db.prepare(`SELECT COUNT(*) AS count FROM jobs WHERE ${sql} AND
      (status IN ('queued','running','unknown') OR (durable=1 AND acknowledged_at IS NULL))`).get(...args).count);
    if (countProtected("worktree_id=?", [identity.worktreeId]) >= MAX_RETAINED_PER_WORKTREE) {
      throw new Error(`Worktree job retention is full (${MAX_RETAINED_PER_WORKTREE} unresolved or unread jobs).`);
    }
    if (countProtected("repository_id=?", [identity.repositoryId]) >= MAX_RETAINED_PER_REPOSITORY) {
      throw new Error(`Repository job retention is full (${MAX_RETAINED_PER_REPOSITORY} unresolved or unread jobs).`);
    }
    if (countProtected("1=1", []) >= MAX_RETAINED_TOTAL) {
      throw new Error(`Installation job retention is full (${MAX_RETAINED_TOTAL} unresolved or unread jobs).`);
    }
    const requestCount = Number(db.prepare("SELECT COUNT(*) AS count FROM requests WHERE coordinator_id=?").get(coordinatorId).count);
    if (requestCount >= MAX_REQUEST_TOMBSTONES) {
      throw new Error(`Durable request retention is full (${MAX_REQUEST_TOMBSTONES} request identities); no new jobs will be admitted until the store is archived.`);
    }
    const timestamp = nowIso();
    const record = {
      ...job,
      id: job.id,
      status: "queued",
      phase: "queued",
      createdAt: job.createdAt ?? timestamp,
      updatedAt: timestamp,
      requestId,
      taskKey,
      role,
      durable: true,
      ownerSessionId,
      ownerSessionGeneration: Number(ownerSessionGeneration),
      grantGeneration: ownerSessionId ? Number(admission.grantGeneration) : null,
      repositoryId: identity.repositoryId,
      worktreeId: identity.worktreeId,
      repositoryRoot: identity.repositoryRoot,
      worktreeRoot: identity.workspaceRoot,
      sessionDetached: false,
      ownerId: null,
      ownerGeneration: 0,
      ownerDetached: false,
      ownerDetachedAt: null,
      ownerOutcome: null,
      acknowledgedAt: null,
      request
    };
    upsertJobInTransaction(db, record, identity);
    db.prepare("INSERT INTO requests(worktree_id,coordinator_id,request_id,job_id,fingerprint,created_at) VALUES (?, ?, ?, ?, ?, ?)").run(identity.worktreeId, coordinatorId, requestId, job.id, fingerprint, timestamp);
    pruneJobRows(db, stateDir);
    db.exec("COMMIT");
    drainLogCleanupIntents(db, stateDir);
    return { created: true, duplicate: false, job: getJobRow(db, job.id, identity.worktreeId) };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    if (String(error?.message ?? "").includes("jobs_active_writer") || String(error?.message ?? "").includes("Writable execution conflicts")) {
      return { created: false, duplicate: true, activeKey: true, job: null };
    }
    throw error;
  } finally {
    db.close();
  }
}

export function claimJob(cwd, jobId, ownerId) {
  if (typeof ownerId !== "string" || !ownerId) {
    throw new Error("A worker incarnation id is required to claim a job.");
  }
  const db = openStore(cwd);
  const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
  const identity = resolveWorktreeIdentity(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    markStaleOwnersUnknown(db, "id = ? AND worktree_id = ?", [jobId, worktreeId]);
    const row = db.prepare("SELECT * FROM jobs WHERE id = ? AND worktree_id = ?").get(jobId, worktreeId);
    if (!row || row.status !== "queued" || row.owner_id !== null) {
      db.exec("COMMIT");
      return { claimed: false, ownerGeneration: Number(row?.owner_generation ?? 0), job: parseJobRow(row) };
    }
    if (!jobGrantMatches(db, row, identity)) {
      const timestamp = nowIso();
      const payload = JSON.parse(String(row.payload_json));
      Object.assign(payload, { status: "cancelled", phase: "cancelled", ownerOutcome: "not-dispatched", errorMessage: "The worktree grant changed before the worker claimed this job.", completedAt: timestamp, updatedAt: timestamp });
      db.prepare("UPDATE jobs SET status='cancelled',updated_at=?,payload_json=?,owner_outcome='not-dispatched' WHERE id=? AND worktree_id=? AND status='queued'").run(timestamp, JSON.stringify(payload), jobId, worktreeId);
      db.exec("COMMIT");
      return { claimed: false, staleGrant: true, ownerGeneration: Number(row.owner_generation), job: parseJobRow(db.prepare("SELECT * FROM jobs WHERE id=? AND worktree_id=?").get(jobId, worktreeId)) };
    }
    const generation = Number(row.owner_generation) + 1;
    const now = nowIso();
    const payload = JSON.parse(String(row.payload_json));
    Object.assign(payload, { status: "running", phase: "starting", ownerId, ownerGeneration: generation, ownerDetached: false, ownerOutcome: null, startedAt: payload.startedAt ?? now, pid: process.pid });
    db.prepare(`UPDATE jobs SET status='running', updated_at=?, payload_json=?, owner_id=?, owner_generation=?, owner_detached=0, owner_outcome=NULL, heartbeat_at=? WHERE id=? AND worktree_id=? AND status='queued' AND owner_id IS NULL`).run(now, JSON.stringify(payload), ownerId, generation, Date.now(), jobId, worktreeId);
    const claimed = db.prepare("SELECT * FROM jobs WHERE id = ? AND worktree_id = ?").get(jobId, worktreeId);
    db.exec("COMMIT");
    return { claimed: true, ownerGeneration: generation, job: parseJobRow(claimed) };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {string} jobId @param {{ownerId: string, ownerGeneration: number}} owner */
export function heartbeatJob(cwd, jobId, { ownerId, ownerGeneration }) {
  const db = openStore(cwd);
  try {
    const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
    db.exec("BEGIN IMMEDIATE");
    markStaleOwnersUnknown(db, "id=? AND worktree_id=?", [jobId, worktreeId]);
    const result = db.prepare(`UPDATE jobs SET heartbeat_at=? WHERE id=? AND worktree_id=? AND owner_id=? AND owner_generation=? AND status='running' AND owner_detached=0`).run(Date.now(), jobId, worktreeId, ownerId, ownerGeneration);
    db.exec("COMMIT");
    return result.changes === 1;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {string} jobId @param {{ownerId: string, ownerGeneration: number}} owner */
export function authorizeJobDispatch(cwd, jobId, { ownerId, ownerGeneration }) {
  const db = openStore(cwd);
  const identity = resolveWorktreeIdentity(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    markStaleOwnersUnknown(db, "id=? AND worktree_id=?", [jobId, identity.worktreeId]);
    const row = db.prepare("SELECT * FROM jobs WHERE id=? AND worktree_id=?").get(jobId, identity.worktreeId);
    const job = parseJobRow(row);
    if (!row) {
      db.exec("COMMIT");
      return { authorized: false, reason: "not-found", job: null };
    }
    if (row.owner_id !== ownerId || Number(row.owner_generation) !== Number(ownerGeneration)) {
      db.exec("COMMIT");
      return { authorized: false, reason: "stale-owner", job };
    }
    if (row.status !== "running") {
      db.exec("COMMIT");
      return { authorized: false, reason: "not-running", job };
    }
    if (row.owner_detached) {
      db.exec("COMMIT");
      return { authorized: false, reason: "owner-detached", job };
    }
    if (row.cancel_requested_at) {
      db.exec("COMMIT");
      return { authorized: false, reason: "cancel-requested", job };
    }
    if (!jobGrantMatches(db, row, identity)) {
      db.exec("COMMIT");
      return { authorized: false, reason: "stale-grant", job };
    }
    db.exec("COMMIT");
    return { authorized: true, job };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {string} jobId @param {Record<string, any>} patch @param {{ownerId?: string, ownerGeneration?: number, authoritativeTerminal?: boolean}} owner */
export function updateJob(cwd, jobId, patch, { ownerId, ownerGeneration, authoritativeTerminal = false } = {}) {
  const db = openStore(cwd);
  const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
  const identity = resolveWorktreeIdentity(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    markStaleOwnersUnknown(db, "id=? AND worktree_id=?", [jobId, worktreeId]);
    const row = db.prepare("SELECT * FROM jobs WHERE id = ? AND worktree_id=?").get(jobId, worktreeId);
    if (!row) {
      db.exec("COMMIT");
      return { updated: false, job: null };
    }
    if ((row.durable || row.owner_id !== null) && (row.owner_id !== ownerId || Number(row.owner_generation) !== Number(ownerGeneration))) {
      db.exec("COMMIT");
      return { updated: false, staleOwner: true, job: parseJobRow(row) };
    }
    if (TERMINAL_JOB_STATUSES.has(String(row.status))) {
      db.exec("COMMIT");
      return { updated: false, terminal: true, job: parseJobRow(row) };
    }
    if (patch.phase === "starting" && !jobGrantMatches(db, row, identity)) {
      db.exec("COMMIT");
      return { updated: false, staleGrant: true, job: parseJobRow(row) };
    }
    const requestedStatus = typeof patch.status === "string" ? patch.status : null;
    const terminalUpdate = requestedStatus != null && WORKER_TERMINAL_JOB_STATUSES.has(requestedStatus);
    if (terminalUpdate && (!authoritativeTerminal || row.owner_id !== ownerId || Number(row.owner_generation) !== Number(ownerGeneration) || !["running", "unknown"].includes(String(row.status)))) {
      db.exec("COMMIT");
      return { updated: false, requiresAuthoritativeTerminal: true, job: parseJobRow(row) };
    }
    if (row.status === "unknown" && !terminalUpdate) {
      db.exec("COMMIT");
      return { updated: false, unknownOutcome: true, job: parseJobRow(row) };
    }
    if (requestedStatus != null && !terminalUpdate && requestedStatus !== "running" && requestedStatus !== "unknown") {
      db.exec("COMMIT");
      return { updated: false, invalidTransition: true, job: parseJobRow(row) };
    }
    const existing = parseJobRow(row);
    const next = { ...existing, ...patch, id: jobId, updatedAt: nowIso() };
    if (requestedStatus === "unknown") {
      Object.assign(next, { ownerDetached: true, ownerDetachedAt: next.updatedAt, ownerOutcome: "unknown" });
    } else if (terminalUpdate) {
      Object.assign(next, { ownerDetached: true, ownerDetachedAt: next.updatedAt, ownerOutcome: "terminal", ownerGeneration: Number(row.owner_generation) + 1 });
    }
    const status = next.status ?? row.status;
    const update = db.prepare(`UPDATE jobs SET status=?,updated_at=?,payload_json=?,owner_outcome=?,owner_detached=?,owner_detached_at=?,owner_generation=?,heartbeat_at=?
      WHERE id=? AND worktree_id=? AND owner_id IS ? AND owner_generation=? AND status=?`)
      .run(status, next.updatedAt, JSON.stringify(next), next.ownerOutcome ?? null, next.ownerDetached ? 1 : 0, next.ownerDetachedAt ?? null,
        Number(next.ownerGeneration ?? row.owner_generation), terminalUpdate || requestedStatus === "unknown" ? null : Date.now(),
        jobId, worktreeId, ownerId ?? null, ownerGeneration ?? Number(row.owner_generation), row.status);
    if (update.changes !== 1) {
      db.exec("COMMIT");
      return { updated: false, staleOwner: true, job: parseJobRow(db.prepare("SELECT * FROM jobs WHERE id=? AND worktree_id=?").get(jobId, worktreeId)) };
    }
    db.exec("COMMIT");
    return { updated: true, staleOwner: false, job: getJobRow(db, jobId, worktreeId) };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {string} jobId @param {{requestId?: string}} options */
export function acknowledgeJob(cwd, jobId, { requestId } = {}) {
  const db = openStore(cwd);
  const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
  const stateDir = resolveStateDir();
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM jobs WHERE id = ? AND worktree_id=?").get(jobId, worktreeId);
    if (!row) {
      db.exec("COMMIT");
      return { acknowledged: false, job: null };
    }
    if (row.durable && row.request_id !== requestId) {
      throw new Error(`Request identity does not match durable job ${jobId}.`);
    }
    const timestamp = nowIso();
    db.prepare("UPDATE jobs SET acknowledged_at=COALESCE(acknowledged_at,?),updated_at=? WHERE id=?").run(timestamp, timestamp, jobId);
    const job = getJobRow(db, jobId, worktreeId);
    pruneJobRows(db, stateDir);
    db.exec("COMMIT");
    drainLogCleanupIntents(db, stateDir);
    return { acknowledged: true, job };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function detachSession(cwd, sessionId) {
  if (!sessionId) {
    return { detachedJobs: 0 };
  }
  const db = openInstallationStore();
  try {
    const timestamp = nowIso();
    db.exec("BEGIN IMMEDIATE");
    const owner = db.prepare("SELECT generation FROM session_owners WHERE session_id=?").get(sessionId);
    const generation = Number(owner?.generation ?? 1);
    db.prepare(`INSERT INTO session_owners(session_id,generation,detached_at,attached_at) VALUES (?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET detached_at=excluded.detached_at`).run(sessionId, generation, timestamp, timestamp);
    const result = db.prepare("UPDATE jobs SET session_detached=1,updated_at=? WHERE owner_session_id=? AND owner_session_generation=? AND session_detached=0").run(timestamp, sessionId, generation);
    db.exec("COMMIT");
    return { detachedJobs: result.changes };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function attachSession(cwd, sessionId) {
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("A native session id is required to attach the owner.");
  }
  const db = openInstallationStore();
  try {
    db.exec("BEGIN IMMEDIATE");
    const existing = db.prepare("SELECT * FROM session_owners WHERE session_id=?").get(sessionId);
    const generation = existing ? Number(existing.generation) + (existing.detached_at == null ? 0 : 1) : 1;
    const timestamp = nowIso();
    db.prepare(`INSERT INTO session_owners(session_id,generation,detached_at,attached_at) VALUES (?,?,NULL,?)
      ON CONFLICT(session_id) DO UPDATE SET generation=excluded.generation,detached_at=NULL,attached_at=excluded.attached_at`).run(sessionId, generation, timestamp);
    db.exec("COMMIT");
    return { generation, detachedAt: null };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function getSessionOwner(cwd, sessionId) {
  const db = openInstallationStore();
  try {
    const owner = db.prepare("SELECT generation,detached_at FROM session_owners WHERE session_id=?").get(sessionId);
    return owner ? { generation: Number(owner.generation), detachedAt: owner.detached_at } : null;
  } finally {
    db.close();
  }
}

export function requestJobCancel(cwd, jobId, operationId) {
  if (typeof operationId !== "string" || !operationId) {
    throw new Error("A cancellation operation id is required.");
  }
  const db = openStore(cwd);
  const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM jobs WHERE id=? AND worktree_id=?").get(jobId, worktreeId);
    if (!row) {
      db.exec("COMMIT");
      return { accepted: false, queued: false, job: null };
    }
    const existingOperation = db.prepare("SELECT * FROM operations WHERE job_id=? AND operation_id=?").get(jobId, operationId);
    if (existingOperation && (existingOperation.job_id !== jobId || existingOperation.kind !== "cancel")) {
      throw new Error(`Operation id ${operationId} was reused for a different action.`);
    }
    if (existingOperation) {
      const job = parseJobRow(row);
      db.exec("COMMIT");
      return { accepted: false, started: false, queued: false, operation: getOperation(db, jobId, operationId), job };
    }
    if (row.cancel_operation_id && row.cancel_operation_id !== operationId) {
      const previous = getOperation(db, jobId, String(row.cancel_operation_id));
      const retryAfterNotAttempted = operationOutcomeStatus(previous?.outcome) === "not-attempted" &&
        typeof JSON.parse(String(row.payload_json)).threadId === "string" && typeof JSON.parse(String(row.payload_json)).turnId === "string";
      if (!retryAfterNotAttempted) {
        db.exec("COMMIT");
        return { accepted: false, started: false, queued: false, operation: previous, job: parseJobRow(row) };
      }
    }
    db.prepare("INSERT OR IGNORE INTO operations(operation_id,job_id,kind,status,created_at) VALUES (?,?,'cancel','pending',?)").run(operationId, jobId, nowIso());
    const queued = row.status === "queued";
    if (queued) {
      const timestamp = nowIso();
      const payload = JSON.parse(String(row.payload_json));
      Object.assign(payload, { status: "cancelled", phase: "cancelled", errorMessage: "Cancelled before the worker claimed the job.", completedAt: timestamp, cancelOperationId: operationId, cancelRequestedAt: timestamp, updatedAt: timestamp });
      db.prepare("UPDATE jobs SET status='cancelled',updated_at=?,payload_json=?,cancel_operation_id=?,cancel_requested_at=? WHERE id=? AND status='queued'").run(timestamp, JSON.stringify(payload), operationId, timestamp, jobId);
      db.prepare("UPDATE operations SET status='completed',outcome_json=?,completed_at=? WHERE job_id=? AND operation_id=? AND status='pending'").run(JSON.stringify("cancelled-before-start"), timestamp, jobId, operationId);
    } else if (row.status === "running" || row.status === "unknown") {
      const timestamp = nowIso();
      const payload = JSON.parse(String(row.payload_json));
      Object.assign(payload, { cancelOperationId: operationId, cancelRequestedAt: row.cancel_requested_at ?? timestamp, updatedAt: timestamp });
      db.prepare("UPDATE jobs SET updated_at=?,payload_json=?,cancel_operation_id=?,cancel_requested_at=COALESCE(cancel_requested_at,?) WHERE id=?").run(timestamp, JSON.stringify(payload), operationId, timestamp, jobId);
    }
    const job = parseJobRow(db.prepare("SELECT * FROM jobs WHERE id=? AND worktree_id=?").get(jobId, worktreeId));
    db.exec("COMMIT");
    return { accepted: ["queued", "running", "unknown"].includes(String(row.status)), started: queued || row.status === "running", queued, operation: getOperation(db, jobId, operationId), job };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

function operationOutcomeStatus(outcome) {
  return typeof outcome === "string" ? outcome : (typeof outcome?.status === "string" ? outcome.status : null);
}

function getOperation(db, jobId, operationId) {
  const row = db.prepare("SELECT * FROM operations WHERE job_id=? AND operation_id=?").get(jobId, operationId);
  const storedOutcome = row?.outcome_json ? JSON.parse(row.outcome_json) : null;
  return row ? { id: row.operation_id, jobId: row.job_id, kind: row.kind, fingerprint: row.fingerprint ?? null, status: row.status, outcome: operationOutcomeStatus(storedOutcome) ?? storedOutcome, createdAt: row.created_at, completedAt: row.completed_at } : null;
}

export function beginJobOperation(cwd, jobId, operationId, kind, fingerprint = null) {
  if (![jobId, operationId, kind].every((value) => typeof value === "string" && value)) {
    throw new Error("Job id, operation id and operation kind are required.");
  }
  const db = openStore(cwd);
  const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
  try {
    db.exec("BEGIN IMMEDIATE");
    const prior = db.prepare("SELECT * FROM operations WHERE job_id=? AND operation_id=?").get(jobId, operationId);
    const storedFingerprint = fingerprint == null ? null : createHash("sha256").update(String(fingerprint)).digest("hex");
    if (prior && (prior.job_id !== jobId || prior.kind !== kind || (storedFingerprint != null && prior.fingerprint !== storedFingerprint))) {
      throw new Error(`Operation id ${operationId} was reused for a different action.`);
    }
    const jobRow = db.prepare("SELECT * FROM jobs WHERE id=? AND worktree_id=?").get(jobId, worktreeId);
    if (!jobRow) {
      throw new Error(`No job exists for operation ${operationId}.`);
    }
    const job = parseJobRow(jobRow);
    if (prior) {
      const operation = getOperation(db, jobId, operationId);
      db.exec("COMMIT");
      return { started: false, operation, job };
    }
    if (kind === "steer" && (job.status !== "running" || !job.threadId || !job.turnId || job.cancelRequestedAt)) {
      db.exec("COMMIT");
      return { started: false, operation: null, job };
    }
    db.prepare("INSERT INTO operations(operation_id,job_id,kind,fingerprint,status,created_at) VALUES (?,?,?,?,'pending',?)").run(operationId, jobId, kind, storedFingerprint, nowIso());
    const operation = getOperation(db, jobId, operationId);
    db.exec("COMMIT");
    return { started: true, operation, job };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function completeJobOperation(cwd, jobId, operationId, outcome) {
  const db = openStore(cwd);
  const worktreeId = resolveWorktreeIdentity(cwd).worktreeId;
  try {
    db.exec("BEGIN IMMEDIATE");
    if (!db.prepare("SELECT 1 FROM jobs WHERE id=? AND worktree_id=?").get(jobId, worktreeId)) {
      throw new Error(`No job ${jobId} exists in this worktree.`);
    }
    const prior = db.prepare("SELECT * FROM operations WHERE job_id=? AND operation_id=?").get(jobId, operationId);
    if (!prior || prior.job_id !== jobId) {
      throw new Error(`No matching operation ${operationId} exists for job ${jobId}.`);
    }
    const canonicalOutcome = operationOutcomeStatus(outcome) ?? outcome;
    const encoded = JSON.stringify(canonicalOutcome);
    if (prior.status === "completed" && prior.outcome_json !== encoded) {
      throw new Error(`Operation ${operationId} already completed with a different outcome.`);
    }
    db.prepare("UPDATE operations SET status='completed',outcome_json=?,completed_at=COALESCE(completed_at,?) WHERE job_id=? AND operation_id=?").run(encoded, nowIso(), jobId, operationId);
    const operation = getOperation(db, jobId, operationId);
    db.exec("COMMIT");
    return { completed: true, operation };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

const MAX_SETTLEMENT_RESULT_BYTES = 192 * 1024;

export function settleUnknownJob(cwd, jobId, proof = {}) {
  if (typeof jobId !== "string" || !jobId) throw new Error("A job id is required for settlement.");
  const db = openInstallationStore();
  let identity = null;
  if (cwd) identity = resolveWorktreeIdentity(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId);
    if (!row || row.status !== "unknown") {
      db.exec("COMMIT");
      return { settled: false, job: parseJobRow(row), reason: "not-unknown" };
    }
    let status;
    let settlement;
    if (proof.disposition === "not-dispatched") {
      if (row.owner_id !== null) throw new Error("A job with a claimed worker cannot be settled as not-dispatched.");
      status = "abandoned";
      settlement = { disposition: "not-dispatched", recordedAt: nowIso(), evidence: "SQLite proves no worker generation claimed the job." };
    } else if (proof.disposition === "abandoned") {
      if (proof.confirmAbandon !== true || typeof proof.evidence !== "string" || !proof.evidence.trim()) {
        throw new Error("Explicit abandoned settlement requires confirmAbandon and operator evidence.");
      }
      if (row.owner_id !== null || Number(row.owner_generation) !== 0) throw new Error("A job with a claimed worker generation cannot be abandoned by operator prose; verify the exact native terminal turn or leave it unresolved.");
      status = "abandoned";
      settlement = { disposition: "abandoned", recordedAt: nowIso(), evidence: proof.evidence.trim().slice(0, 4000) };
    } else {
      const evidence = proof.evidence;
      const terminalStatuses = new Set(["completed", "failed", "interrupted", "cancelled"]);
      const currentJob = parseJobRow(row);
      if (!identity || row.worktree_id !== identity.worktreeId || row.repository_id !== identity.repositoryId) {
        throw new Error("Native terminal settlement requires the original current worktree incarnation.");
      }
      if (row.owner_id === null || !row.owner_detached || !currentJob.threadId || !currentJob.turnId ||
          proof.threadId !== currentJob.threadId || proof.turnId !== currentJob.turnId || !terminalStatuses.has(proof.terminalStatus)) {
        throw new Error("Native terminal settlement requires the exact persisted thread and turn of a detached unknown job.");
      }
      if (!evidence || evidence.method !== "thread/read" || evidence.threadId !== currentJob.threadId || evidence.turnId !== currentJob.turnId ||
          evidence.workspace !== identity.workspaceRoot || evidence.terminalStatus !== proof.terminalStatus ||
          typeof evidence.observedAt !== "string" || !Number.isFinite(Date.parse(evidence.observedAt))) {
        throw new Error("Native settlement evidence does not prove the exact thread, turn, workspace and terminal status.");
      }
      const encodedResult = JSON.stringify(proof.result ?? null);
      if (Buffer.byteLength(encodedResult) > MAX_SETTLEMENT_RESULT_BYTES) throw new Error("Settled result exceeds the stored result byte limit.");
      status = proof.terminalStatus;
      settlement = { disposition: "native-terminal", evidence, settledAt: nowIso() };
    }
    if ((proof.disposition === "not-dispatched" || proof.disposition === "abandoned") && Number(row.owner_generation) !== 0) {
      throw new Error("Ownerless settlement requires proof that no worker generation ever claimed the job.");
    }
    const payload = JSON.parse(String(row.payload_json));
    const revokedGeneration = Number(row.owner_generation) + 1;
    Object.assign(payload, { status, phase: status, ownerOutcome: settlement.disposition, settledAt: nowIso(), settlement, ownerDetached: true, ownerDetachedAt: nowIso(), ownerGeneration: revokedGeneration });
    if (Object.hasOwn(proof, "result") && proof.result != null) payload.result = proof.result;
    const timestamp = nowIso();
    const update = db.prepare(`UPDATE jobs SET status=?,updated_at=?,payload_json=?,owner_outcome=?,owner_generation=?,owner_detached=1,owner_detached_at=?,heartbeat_at=NULL
      WHERE id=? AND status='unknown' AND owner_id IS ? AND owner_generation=? AND owner_detached=?`)
      .run(status, timestamp, JSON.stringify(payload), settlement.disposition, revokedGeneration, timestamp, jobId, row.owner_id ?? null, Number(row.owner_generation), row.owner_detached ? 1 : 0);
    if (update.changes !== 1) throw new Error("Unknown job changed during settlement; re-read it before retrying.");
    const settled = parseJobRow(db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId));
    db.exec("COMMIT");
    return { settled: true, job: settled };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function acknowledgeCoordinatorJob(sessionId, jobId) {
  if (typeof sessionId !== "string" || !sessionId || typeof jobId !== "string" || !jobId) throw new Error("Session and job ids are required to acknowledge a coordinator result.");
  const db = openInstallationStore();
  try {
    db.exec("BEGIN IMMEDIATE");
    const owner = currentSessionOwner(db, sessionId);
    if (!owner || owner.detached_at != null) throw new Error(`Claude session ${sessionId} is not currently attached.`);
    const row = db.prepare(`SELECT j.* FROM jobs j JOIN worktree_grants g ON g.worktree_id=j.worktree_id
      WHERE j.id=? AND j.coordinator_id=? AND g.session_id=? AND g.revoked_at IS NULL`).get(jobId, sessionId, sessionId);
    if (!row) {
      db.exec("COMMIT");
      return { acknowledged: false, job: null };
    }
    if (["queued", "running", "unknown"].includes(String(row.status))) throw new Error("Unresolved jobs cannot be acknowledged.");
    const timestamp = nowIso();
    db.prepare("UPDATE jobs SET acknowledged_at=COALESCE(acknowledged_at,?),updated_at=? WHERE id=?").run(timestamp, timestamp, jobId);
    const acknowledged = parseJobRow(db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId));
    pruneJobRows(db, resolveStateDir());
    db.exec("COMMIT");
    drainLogCleanupIntents(db, resolveStateDir());
    return { acknowledged: true, job: acknowledged };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function resolveStoredJobLogFile(job) {
  if (!job || typeof job.worktreeId !== "string" || typeof job.id !== "string" || typeof job.logFile !== "string") return null;
  const expected = path.join(resolveStateDir(), JOBS_DIR_NAME, job.worktreeId, `${job.id}.log`);
  return safePrivateJobLog(resolveStateDir(), job.id, job.logFile) === expected ? expected : null;
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(String(jobId))) throw new Error("Job id is not a safe filename component.");
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export const DURABLE_JOB_HEARTBEAT_TIMEOUT_MS = HEARTBEAT_TIMEOUT_MS;
