import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 2;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const FALLBACK_STATE_ROOT_DIR = path.join(os.homedir(), ".codex", "state", "codex-companion");
const STATE_FILE_NAME = "state.sqlite";
const LEGACY_STATE_FILE_NAME = "state.json";
const LEGACY_BROKER_FILE_NAME = "broker.json";
const JOBS_DIR_NAME = "jobs";
const MAX_RETAINED_JOBS = 50;
const MAX_REQUEST_TOMBSTONES = 10_000;
const HEARTBEAT_TIMEOUT_MS = 30_000;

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

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const pluginDataDir = process.env[PLUGIN_DATA_ENV];
  const stateRoot = pluginDataDir ? path.join(pluginDataDir, "state") : FALLBACK_STATE_ROOT_DIR;
  return path.join(stateRoot, `${slug}-${hash}`);
}

function legacyTempStateDir(stateDir) {
  return path.join(os.tmpdir(), "codex-companion", path.basename(stateDir));
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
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

function readLegacyState(stateDir) {
  const candidates = [...new Set([stateDir, legacyTempStateDir(stateDir)])];
  const found = [];
  for (const candidate of candidates) {
    let stat;
    try { stat = fs.lstatSync(candidate); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Legacy state directory is not a regular directory: ${candidate}`);
    if (regularFileOrMissing(path.join(candidate, LEGACY_STATE_FILE_NAME)) || regularFileOrMissing(path.join(candidate, LEGACY_BROKER_FILE_NAME))) found.push(candidate);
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

function backupLegacyState(stateDir, legacy) {
  if (!legacy) return null;
  const backupDir = path.join(stateDir, "state-json-backup");
  const stagingDir = path.join(stateDir, ".state-json-backup-staging");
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
    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      durable INTEGER NOT NULL DEFAULT 0,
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
    CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_task_key
      ON jobs(repository_root, worktree_root, task_key, role)
      WHERE durable = 1 AND status IN ('queued', 'running', 'unknown');
    CREATE INDEX IF NOT EXISTS jobs_updated_at ON jobs(updated_at DESC);
    CREATE TABLE IF NOT EXISTS requests (
      request_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operations (
      operation_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      fingerprint TEXT,
      status TEXT NOT NULL,
      outcome_json TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT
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
    CREATE TABLE IF NOT EXISTS broker_session (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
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
  db.prepare("INSERT OR IGNORE INTO config(key, value_json) VALUES (?, ?)").run("stopReviewGate", "false");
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
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      return () => {
        fs.closeSync(fd);
        fs.rmSync(lockFile, { force: true });
      };
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      try {
        const stat = fs.lstatSync(lockFile);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`State migration lock is not a regular file: ${lockFile}`);
      } catch (statError) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
      }
      let owner = null;
      try {
        owner = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      } catch {}
      if (owner && isProcessAlive(owner.pid)) {
        Atomics.wait(sleeper, 0, 0, 10);
        continue;
      }
      fs.rmSync(lockFile, { force: true });
    }
  }
  throw new Error("Timed out waiting for state migration to finish; retry the operation.");
}

function importLegacyState(db, legacy) {
  if (!legacy) return;
  const config = { ...defaultState().config, ...(legacy.parsed?.config ?? {}) };
  const putConfig = db.prepare("INSERT INTO config(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json");
  for (const [key, value] of Object.entries(config)) {
    putConfig.run(key, JSON.stringify(value));
  }
  const jobFileById = new Map((legacy.jobFiles ?? []).map(({ value }) => [value.id, value]));
  const insertJob = db.prepare(`
    INSERT OR IGNORE INTO jobs(id, created_at, updated_at, status, payload_json, durable, owner_session_id, owner_session_generation)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?)
  `);
  const indexById = new Map((legacy.parsed?.jobs ?? []).map((job) => [job.id, job]));
  const ids = new Set([...indexById.keys(), ...jobFileById.keys()]);
  for (const id of ids) {
    const indexRecord = indexById.get(id) ?? {};
    const job = { ...indexRecord, ...(jobFileById.get(id) ?? {}) };
    const createdAt = job.createdAt ?? nowIso();
    const updatedAt = job.updatedAt ?? createdAt;
    const logFile = legacy.logFilesByJobId?.get(job.id) ?? job.logFile ?? null;
    insertJob.run(job.id, createdAt, updatedAt, job.status ?? "unknown", JSON.stringify({ ...job, ...(logFile ? { logFile } : {}), createdAt, updatedAt }), job.ownerSessionId ?? job.sessionId ?? null, Number(job.ownerSessionGeneration ?? 0));
  }
  if (legacy.broker) {
    const timestamp = nowIso();
    db.prepare(`INSERT OR IGNORE INTO broker_session(singleton,state,epoch,generation,owner_id,lease_until,endpoint,pid_file,log_file,session_dir,pid,updated_at)
      VALUES (1,'legacy',?,?,NULL,0,?,?,?,?,?,?)`).run(
      legacy.broker.epoch ?? randomUUID(), 0, legacy.broker.endpoint ?? null, legacy.broker.pidFile ?? null,
      legacy.broker.logFile ?? null, legacy.broker.sessionDir ?? null, Number.isInteger(legacy.broker.pid) ? legacy.broker.pid : null, timestamp
    );
  }
  db.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES ('legacy_imported','1')").run();
}

function cleanupLegacyJson(legacy) {
  if (!legacy) return;
  if (legacy.legacyStateFile) fs.rmSync(legacy.legacyStateFile, { force: true });
  for (const entry of legacy.jobFiles ?? []) fs.rmSync(entry.file, { force: true });
  if (legacy.brokerFile) fs.rmSync(legacy.brokerFile, { force: true });
}

function migrateLegacyLogs(stateDir, legacy) {
  if (!legacy) return;
  if (!legacy.legacyLogs?.size || path.resolve(legacy.sourceDir) === path.resolve(stateDir)) {
    legacy.logFilesByJobId = legacy.legacyLogs ?? new Map();
    return;
  }
  const jobsDir = path.join(stateDir, JOBS_DIR_NAME);
  const stagingDir = path.join(stateDir, ".state-log-migration-staging");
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
  const backupDir = backupLegacyState(stateDir, legacy);
  migrateLegacyLogs(stateDir, legacy);
  db.exec("BEGIN IMMEDIATE");
  try {
    createSchema(db);
    importLegacyState(db, legacy);
    db.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES ('schema_version','1')").run();
    db.exec("PRAGMA user_version = 1");
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
  if (backupDir && !fs.existsSync(path.join(backupDir, "migration-complete"))) {
    fs.writeFileSync(path.join(backupDir, "migration-complete"), `${nowIso()}\n`, { mode: 0o600, flag: "wx" });
  }
  cleanupLegacyJson(legacy);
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
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;");
  const mode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
  if (mode !== "wal") db.exec("PRAGMA journal_mode = WAL");
  const integrity = db.prepare("PRAGMA quick_check").get()?.quick_check;
  if (integrity !== "ok") {
    db.close();
    throw new Error(`State database integrity check failed (${integrity ?? "unknown"}); refusing to continue.`);
  }
  return db;
}

function initializeStoreLocked(stateDir, dbPath) {
  const releaseLock = takeMigrationLock(stateDir);
  let db;
  try {
    db = openDatabase(dbPath);
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (schemaVersion > 1) throw new Error(`State database version ${schemaVersion} is newer than this plugin supports.`);
    if (schemaVersion === 0) {
      const applicationTables = Number(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().count);
      if (applicationTables > 0) throw new Error("State database has no committed schema version but contains tables; refusing to guess or import.");
      const legacy = readLegacyState(stateDir);
      initializeStore(db, stateDir, legacy);
      fs.chmodSync(dbPath, 0o600);
    } else {
      const marker = db.prepare("SELECT value FROM metadata WHERE key='legacy_imported'").get();
      const legacy = marker?.value === "1" ? readLegacyState(stateDir) : null;
      const backupDir = path.join(stateDir, "state-json-backup");
      if (legacy && fs.existsSync(path.join(backupDir, "backup-complete"))) {
        if (!fs.existsSync(path.join(backupDir, "migration-complete"))) {
          fs.writeFileSync(path.join(backupDir, "migration-complete"), `${nowIso()}\n`, { mode: 0o600, flag: "wx" });
        }
        cleanupLegacyJson(legacy);
      }
    }
  } finally {
    db?.close();
    releaseLock();
  }
}

function openStoreDir(stateDir) {
  ensurePrivateStateDir(stateDir);
  const dbPath = statePathForDir(stateDir);
  if (!verifyStorePath(dbPath)) initializeStoreLocked(stateDir, dbPath);
  let db = openDatabase(dbPath);
  try {
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (schemaVersion === 0) {
      db.close();
      db = null;
      initializeStoreLocked(stateDir, dbPath);
      db = openDatabase(dbPath);
    }
    if (schemaVersion > 1) throw new Error(`State database version ${schemaVersion} is newer than this plugin supports.`);
    const committedVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (committedVersion !== 1) throw new Error(`State database has no supported committed schema version (${committedVersion}).`);
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") throw new Error("State database is not in WAL mode; refusing to continue.");
    db.exec("CREATE TABLE IF NOT EXISTS log_cleanup_intents (job_id TEXT PRIMARY KEY, path TEXT NOT NULL)");
    drainLogCleanupIntents(db, stateDir);
    return db;
  } catch (error) {
    db?.close();
    throw error;
  }
}

function openStore(cwd) {
  return openStoreDir(resolveStateDir(cwd));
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
    return brokerSessionFromRow(db.prepare("SELECT * FROM broker_session WHERE singleton=1").get());
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {{ownerId?: string, leaseMs?: number}} options */
export function beginBrokerStartup(cwd, { ownerId = randomUUID(), leaseMs = 30_000 } = {}) {
  if (typeof ownerId !== "string" || !ownerId) throw new Error("A broker startup owner id is required.");
  const lease = Math.max(5_000, Math.min(Number(leaseMs) || 30_000, 120_000));
  const db = openStore(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    const current = db.prepare("SELECT * FROM broker_session WHERE singleton=1").get();
    const now = Date.now();
    if (current && ["starting", "running"].includes(String(current.state)) && Number(current.lease_until) > now) {
      const session = brokerSessionFromRow(current);
      db.exec("COMMIT");
      return { claimed: false, ...session };
    }
    const generation = Number(current?.generation ?? 0) + 1;
    const epoch = randomUUID();
    db.prepare(`INSERT INTO broker_session(singleton,state,epoch,generation,owner_id,lease_until,endpoint,pid_file,log_file,session_dir,pid,updated_at)
      VALUES (1,'starting',?,?,?, ?,NULL,NULL,NULL,NULL,NULL,?)
      ON CONFLICT(singleton) DO UPDATE SET state='starting',epoch=excluded.epoch,generation=excluded.generation,owner_id=excluded.owner_id,
        lease_until=excluded.lease_until,endpoint=NULL,pid_file=NULL,log_file=NULL,session_dir=NULL,pid=NULL,updated_at=excluded.updated_at`).run(
      epoch, generation, ownerId, now + lease, nowIso()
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
    const updated = db.prepare(`UPDATE broker_session SET state='running',lease_until=?,endpoint=?,pid_file=?,log_file=?,session_dir=?,pid=?,updated_at=?
      WHERE singleton=1 AND state='starting' AND owner_id=? AND epoch=? AND generation=?`).run(
      Date.now() + lease, session.endpoint, session.pidFile ?? null, session.logFile ?? null, session.sessionDir ?? null,
      Number.isInteger(session.pid) ? session.pid : null, nowIso(), ownerId, epoch, generation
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
    const updated = db.prepare(`UPDATE broker_session SET lease_until=?,updated_at=?
      WHERE singleton=1 AND state='running' AND owner_id=? AND epoch=? AND generation=?`).run(Date.now() + lease, nowIso(), ownerId, epoch, generation);
    return updated.changes === 1;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {{ownerId?: string, epoch?: string, generation?: number}} input */
export function abandonBrokerStartup(cwd, { ownerId, epoch, generation } = {}) {
  const db = openStore(cwd);
  try {
    const updated = db.prepare(`UPDATE broker_session SET state='failed',lease_until=0,updated_at=?
      WHERE singleton=1 AND state='starting' AND owner_id=? AND epoch=? AND generation=?`).run(nowIso(), ownerId, epoch, generation);
    return updated.changes === 1;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {{ownerId?: string, epoch?: string, generation?: number}} input */
export function clearBrokerSession(cwd, { ownerId, epoch, generation } = {}) {
  const db = openStore(cwd);
  try {
    const deleted = db.prepare("DELETE FROM broker_session WHERE singleton=1 AND owner_id=? AND epoch=? AND generation=?").run(ownerId, epoch, generation);
    return deleted.changes === 1;
  } finally {
    db.close();
  }
}

function ensureStateDir(cwd) {
  ensurePrivateStateDir(resolveStateDir(cwd));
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

function loadConfig(db) {
  const config = { ...defaultState().config };
  for (const row of db.prepare("SELECT key, value_json FROM config").all()) {
    config[row.key] = JSON.parse(row.value_json);
  }
  return config;
}

function safePrivateJobLog(stateDir, jobId, candidate) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(String(jobId))) return null;
  const jobsDir = path.join(stateDir, JOBS_DIR_NAME);
  const expected = path.resolve(jobsDir, `${jobId}.log`);
  if (typeof candidate !== "string" || path.resolve(candidate) !== expected) return null;
  try {
    const dirStat = fs.lstatSync(jobsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error(`Job log directory is not a regular directory: ${jobsDir}`);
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
  const protectedCount = Number(db.prepare(`
    SELECT COUNT(*) AS count FROM jobs
    WHERE status IN ('queued', 'running', 'unknown')
       OR (durable = 1 AND acknowledged_at IS NULL)
  `).get().count);
  const keepTerminal = Math.max(0, MAX_RETAINED_JOBS - Math.min(MAX_RETAINED_JOBS, protectedCount));
  const eligible = db.prepare(`
    SELECT id FROM jobs
    WHERE status NOT IN ('queued', 'running', 'unknown')
      AND (durable = 0 OR acknowledged_at IS NOT NULL)
    ORDER BY updated_at DESC
  `).all();
  const addIntent = db.prepare("INSERT OR IGNORE INTO log_cleanup_intents(job_id,path) VALUES (?,?)");
  for (const { id } of eligible.slice(keepTerminal)) {
    const row = db.prepare("SELECT payload_json FROM jobs WHERE id=?").get(id);
    let payload;
    try { payload = JSON.parse(String(row?.payload_json ?? "{}")); } catch { payload = {}; }
    const logPath = typeof payload.logFile === "string" ? safePrivateJobLog(stateDir, id, payload.logFile) : null;
    if (logPath) addIntent.run(id, logPath);
    db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
  }
}

function getJobRow(db, jobId) {
  markStaleOwnersUnknown(db, "id = ?", [jobId]);
  return parseJobRow(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId));
}

export function generateJobId(prefix = "job") {
  return `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

function upsertJobInTransaction(db, jobPatch) {
  if (!jobPatch?.id) {
    throw new Error("A job id is required to persist a job.");
  }
  const timestamp = nowIso();
  const existingRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobPatch.id);
  const existing = parseJobRow(existingRow);
  if (existing?.ownerId && (jobPatch.ownerId !== existing.ownerId || Number(jobPatch.ownerGeneration) !== Number(existing.ownerGeneration))) {
    throw new Error(`Durable job ${jobPatch.id} must be updated by its current owner generation.`);
  }
  const next = {
    ...(existing ?? { createdAt: timestamp }),
    ...jobPatch,
    id: jobPatch.id,
    createdAt: existing?.createdAt ?? jobPatch.createdAt ?? timestamp,
    updatedAt: jobPatch.updatedAt ?? timestamp
  };
  db.prepare(`
      INSERT INTO jobs(id, created_at, updated_at, status, payload_json, durable, request_id,
      repository_root, worktree_root, task_key, role, owner_session_id, session_detached,
      owner_session_generation, owner_id, owner_generation, owner_detached, owner_detached_at, owner_outcome, heartbeat_at, acknowledged_at,
      cancel_operation_id, cancel_requested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at, updated_at=excluded.updated_at,
      status=excluded.status, payload_json=excluded.payload_json
  `).run(
    next.id, next.createdAt, next.updatedAt, next.status ?? "queued", JSON.stringify(next),
    next.durable ? 1 : 0, next.requestId ?? null, next.repositoryRoot ?? null, next.worktreeRoot ?? null,
    next.taskKey ?? null, next.role ?? null, next.ownerSessionId ?? next.sessionId ?? null,
    next.sessionDetached ? 1 : 0, Number(next.ownerSessionGeneration ?? 0), next.ownerId ?? null, Number(next.ownerGeneration ?? 0),
    next.ownerDetached ? 1 : 0, next.ownerDetachedAt ?? null, next.ownerOutcome ?? null, next.heartbeatAt ?? null,
    next.acknowledgedAt ?? null, next.cancelOperationId ?? null, next.cancelRequestedAt ?? null
  );
  return next;
}

export function upsertJob(cwd, jobPatch) {
  const db = openStore(cwd);
  const stateDir = resolveStateDir(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    const next = upsertJobInTransaction(db, jobPatch);
    pruneJobRows(db, stateDir);
    db.exec("COMMIT");
    drainLogCleanupIntents(db, stateDir);
    return { ...defaultState(), config: loadConfig(db), jobs: db.prepare("SELECT * FROM jobs ORDER BY updated_at DESC").all().map(parseJobRow), job: next };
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
    return getJobRow(db, jobId);
  } finally {
    db.close();
  }
}

export function listJobs(cwd) {
  const db = openStore(cwd);
  try {
    markStaleOwnersUnknown(db);
    return db.prepare("SELECT * FROM jobs ORDER BY updated_at DESC").all().map(parseJobRow);
  } finally {
    db.close();
  }
}

export function setConfig(cwd, key, value) {
  const db = openStore(cwd);
  try {
    db.prepare("INSERT INTO config(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json").run(key, JSON.stringify(value));
    return { ...defaultState(), config: loadConfig(db), jobs: db.prepare("SELECT * FROM jobs ORDER BY updated_at DESC").all().map(parseJobRow) };
  } finally {
    db.close();
  }
}

export function getConfig(cwd) {
  const db = openStore(cwd);
  try {
    return loadConfig(db);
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
  const { requestId, repositoryRoot, worktreeRoot, taskKey, role, job, request } = admission ?? {};
  if (![requestId, repositoryRoot, worktreeRoot, taskKey, role].every((value) => typeof value === "string" && value.length > 0)) {
    throw new Error("Durable job admission requires requestId, repositoryRoot, worktreeRoot, taskKey and role.");
  }
  if (!job?.id) {
    throw new Error("Durable job admission requires a job record with an id.");
  }
  const ownerSessionId = admission.ownerSessionId ?? job.ownerSessionId ?? job.sessionId ?? null;
  const ownerSessionGeneration = admission.ownerSessionGeneration ?? job.ownerSessionGeneration ?? 0;
  const fingerprint = createHash("sha256").update(canonicalJson({ repositoryRoot, worktreeRoot, taskKey, role, ownerSessionId, request })).digest("hex");
  const db = openStore(cwd);
  const stateDir = resolveStateDir(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    if (admission.ownerSessionId && admission.ownerSessionGeneration != null) {
      const owner = db.prepare("SELECT generation,detached_at FROM session_owners WHERE session_id=?").get(admission.ownerSessionId);
      if (!owner || owner.detached_at != null || Number(owner.generation) !== Number(admission.ownerSessionGeneration)) {
        throw new Error(`Session owner generation is stale or detached for ${admission.ownerSessionId}.`);
      }
    }
    const priorRequest = db.prepare("SELECT * FROM requests WHERE request_id = ?").get(requestId);
    if (priorRequest) {
      if (priorRequest.fingerprint !== fingerprint) {
        throw new Error(`Request id ${requestId} was reused with different task data.`);
      }
      db.exec("COMMIT");
      return { created: false, duplicate: true, job: getJobRow(db, priorRequest.job_id) };
    }
    const duplicateTask = db.prepare(`
      SELECT * FROM jobs WHERE repository_root = ? AND worktree_root = ? AND task_key = ? AND role = ?
        AND status IN ('queued', 'running', 'unknown') LIMIT 1
    `).get(repositoryRoot, worktreeRoot, taskKey, role);
    if (duplicateTask) {
      db.exec("COMMIT");
      return { created: false, duplicate: true, activeKey: true, job: getJobRow(db, duplicateTask.id) };
    }
    const protectedCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM jobs
      WHERE status IN ('queued', 'running', 'unknown') OR (durable = 1 AND acknowledged_at IS NULL)`).get().count);
    if (protectedCount >= MAX_RETAINED_JOBS) {
      throw new Error(`Durable job retention is full (${MAX_RETAINED_JOBS} unresolved or unacknowledged jobs); acknowledge or settle retained jobs before admitting another.`);
    }
    const requestCount = Number(db.prepare("SELECT COUNT(*) AS count FROM requests").get().count);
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
      repositoryRoot,
      worktreeRoot,
      taskKey,
      role,
      durable: true,
      ownerSessionId,
      ownerSessionGeneration: Number(ownerSessionGeneration),
      sessionDetached: false,
      ownerId: null,
      ownerGeneration: 0,
      ownerDetached: false,
      ownerDetachedAt: null,
      ownerOutcome: null,
      acknowledgedAt: null,
      request
    };
    upsertJobInTransaction(db, record);
    db.prepare("INSERT INTO requests(request_id, job_id, fingerprint, created_at) VALUES (?, ?, ?, ?)").run(requestId, job.id, fingerprint, timestamp);
    pruneJobRows(db, stateDir);
    db.exec("COMMIT");
    drainLogCleanupIntents(db, stateDir);
    return { created: true, duplicate: false, job: getJobRow(db, job.id) };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    if (String(error?.message ?? "").includes("jobs_active_task_key")) {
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
  try {
    db.exec("BEGIN IMMEDIATE");
    markStaleOwnersUnknown(db, "id = ?", [jobId]);
    const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
    if (!row || row.status !== "queued" || row.owner_id !== null) {
      db.exec("COMMIT");
      return { claimed: false, ownerGeneration: Number(row?.owner_generation ?? 0), job: parseJobRow(row) };
    }
    const generation = Number(row.owner_generation) + 1;
    const now = nowIso();
    const payload = JSON.parse(String(row.payload_json));
    Object.assign(payload, { status: "running", phase: "starting", ownerId, ownerGeneration: generation, ownerDetached: false, ownerOutcome: null, startedAt: payload.startedAt ?? now, pid: process.pid });
    db.prepare(`UPDATE jobs SET status='running', updated_at=?, payload_json=?, owner_id=?, owner_generation=?, owner_detached=0, owner_outcome=NULL, heartbeat_at=? WHERE id=? AND status='queued' AND owner_id IS NULL`).run(now, JSON.stringify(payload), ownerId, generation, Date.now(), jobId);
    const claimed = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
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
    const result = db.prepare(`UPDATE jobs SET heartbeat_at=? WHERE id=? AND owner_id=? AND owner_generation=? AND status IN ('running','unknown')`).run(Date.now(), jobId, ownerId, ownerGeneration);
    return result.changes === 1;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {string} jobId @param {Record<string, any>} patch @param {{ownerId?: string, ownerGeneration?: number}} owner */
export function updateJob(cwd, jobId, patch, { ownerId, ownerGeneration } = {}) {
  const db = openStore(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
    if (!row) {
      db.exec("COMMIT");
      return { updated: false, job: null };
    }
    if ((row.durable || row.owner_id !== null) && (row.owner_id !== ownerId || Number(row.owner_generation) !== Number(ownerGeneration))) {
      db.exec("COMMIT");
      return { updated: false, staleOwner: true, job: parseJobRow(row) };
    }
    const existing = parseJobRow(row);
    const next = { ...existing, ...patch, id: jobId, updatedAt: nowIso() };
    if (row.status === "unknown" && !["completed", "failed", "cancelled", "interrupted"].includes(patch.status)) {
      next.status = "unknown";
      next.ownerOutcome = "unknown";
    }
    const status = next.status ?? row.status;
    db.prepare("UPDATE jobs SET status=?, updated_at=?, payload_json=?, owner_outcome=?, heartbeat_at=? WHERE id=?").run(status, next.updatedAt, JSON.stringify(next), next.ownerOutcome ?? null, Date.now(), jobId);
    db.exec("COMMIT");
    return { updated: true, staleOwner: false, job: getJobRow(db, jobId) };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

/** @param {string} cwd @param {string} jobId @param {{ownerId?: string, ownerGeneration?: number, outcome?: string}} owner */
export function markOwnerDetached(cwd, jobId, { ownerId, ownerGeneration, outcome = "detached" } = {}) {
  const db = openStore(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
    if (!row || row.owner_id !== ownerId || Number(row.owner_generation) !== Number(ownerGeneration)) {
      db.exec("COMMIT");
      return { updated: false, job: parseJobRow(row) };
    }
    const nextStatus = outcome === "unknown" ? "unknown" : row.status;
    const payload = JSON.parse(String(row.payload_json));
    Object.assign(payload, { status: nextStatus, ownerDetached: true, ownerOutcome: outcome, updatedAt: nowIso() });
    db.prepare("UPDATE jobs SET status=?, updated_at=?, payload_json=?, owner_detached=1, owner_outcome=? WHERE id=? AND owner_id=? AND owner_generation=?").run(nextStatus, payload.updatedAt, JSON.stringify(payload), outcome, jobId, ownerId, ownerGeneration);
    db.exec("COMMIT");
    return { updated: true, job: getJobRow(db, jobId) };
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
  const stateDir = resolveStateDir(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
    if (!row) {
      db.exec("COMMIT");
      return { acknowledged: false, job: null };
    }
    if (row.durable && row.request_id !== requestId) {
      throw new Error(`Request identity does not match durable job ${jobId}.`);
    }
    const timestamp = nowIso();
    db.prepare("UPDATE jobs SET acknowledged_at=COALESCE(acknowledged_at,?),updated_at=? WHERE id=?").run(timestamp, timestamp, jobId);
    const job = getJobRow(db, jobId);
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
  const db = openStore(cwd);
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
  const db = openStore(cwd);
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
  const db = openStore(cwd);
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
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId);
    if (!row) {
      db.exec("COMMIT");
      return { accepted: false, queued: false, job: null };
    }
    const existingOperation = db.prepare("SELECT * FROM operations WHERE operation_id=?").get(operationId);
    if (existingOperation && (existingOperation.job_id !== jobId || existingOperation.kind !== "cancel")) {
      throw new Error(`Operation id ${operationId} was reused for a different action.`);
    }
    if (existingOperation) {
      const job = parseJobRow(row);
      db.exec("COMMIT");
      return { accepted: false, started: false, queued: false, operation: getOperation(db, operationId), job };
    }
    if (row.cancel_operation_id && row.cancel_operation_id !== operationId) {
      const previous = getOperation(db, String(row.cancel_operation_id));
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
      db.prepare("UPDATE operations SET status='completed',outcome_json=?,completed_at=? WHERE operation_id=? AND status='pending'").run(JSON.stringify("cancelled-before-start"), timestamp, operationId);
    } else if (row.status === "running" || row.status === "unknown") {
      const timestamp = nowIso();
      const payload = JSON.parse(String(row.payload_json));
      Object.assign(payload, { cancelOperationId: operationId, cancelRequestedAt: row.cancel_requested_at ?? timestamp, updatedAt: timestamp });
      db.prepare("UPDATE jobs SET updated_at=?,payload_json=?,cancel_operation_id=?,cancel_requested_at=COALESCE(cancel_requested_at,?) WHERE id=?").run(timestamp, JSON.stringify(payload), operationId, timestamp, jobId);
    }
    const job = parseJobRow(db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId));
    db.exec("COMMIT");
    return { accepted: ["queued", "running", "unknown"].includes(String(row.status)), started: ["queued", "running", "unknown"].includes(String(row.status)), queued, operation: getOperation(db, operationId), job };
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

function getOperation(db, operationId) {
  const row = db.prepare("SELECT * FROM operations WHERE operation_id=?").get(operationId);
  const storedOutcome = row?.outcome_json ? JSON.parse(row.outcome_json) : null;
  return row ? { id: row.operation_id, jobId: row.job_id, kind: row.kind, fingerprint: row.fingerprint ?? null, status: row.status, outcome: operationOutcomeStatus(storedOutcome) ?? storedOutcome, createdAt: row.created_at, completedAt: row.completed_at } : null;
}

export function beginJobOperation(cwd, jobId, operationId, kind, fingerprint = null) {
  if (![jobId, operationId, kind].every((value) => typeof value === "string" && value)) {
    throw new Error("Job id, operation id and operation kind are required.");
  }
  const db = openStore(cwd);
  try {
    db.exec("BEGIN IMMEDIATE");
    const prior = db.prepare("SELECT * FROM operations WHERE operation_id=?").get(operationId);
    const storedFingerprint = fingerprint == null ? null : createHash("sha256").update(String(fingerprint)).digest("hex");
    if (prior && (prior.job_id !== jobId || prior.kind !== kind || (storedFingerprint != null && prior.fingerprint !== storedFingerprint))) {
      throw new Error(`Operation id ${operationId} was reused for a different action.`);
    }
    const jobRow = db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId);
    if (!jobRow) {
      throw new Error(`No job exists for operation ${operationId}.`);
    }
    const job = parseJobRow(jobRow);
    if (prior) {
      const operation = getOperation(db, operationId);
      db.exec("COMMIT");
      return { started: false, operation, job };
    }
    if (kind === "steer" && (job.status !== "running" || !job.threadId || !job.turnId || job.cancelRequestedAt)) {
      db.exec("COMMIT");
      return { started: false, operation: null, job };
    }
    db.prepare("INSERT INTO operations(operation_id,job_id,kind,fingerprint,status,created_at) VALUES (?,?,?,?,'pending',?)").run(operationId, jobId, kind, storedFingerprint, nowIso());
    const operation = getOperation(db, operationId);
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
  try {
    db.exec("BEGIN IMMEDIATE");
    const prior = db.prepare("SELECT * FROM operations WHERE operation_id=?").get(operationId);
    if (!prior || prior.job_id !== jobId) {
      throw new Error(`No matching operation ${operationId} exists for job ${jobId}.`);
    }
    const canonicalOutcome = operationOutcomeStatus(outcome) ?? outcome;
    const encoded = JSON.stringify(canonicalOutcome);
    if (prior.status === "completed" && prior.outcome_json !== encoded) {
      throw new Error(`Operation ${operationId} already completed with a different outcome.`);
    }
    db.prepare("UPDATE operations SET status='completed',outcome_json=?,completed_at=COALESCE(completed_at,?) WHERE operation_id=?").run(encoded, nowIso(), operationId);
    const operation = getOperation(db, operationId);
    db.exec("COMMIT");
    return { completed: true, operation };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(String(jobId))) throw new Error("Job id is not a safe filename component.");
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export const DURABLE_JOB_HEARTBEAT_TIMEOUT_MS = HEARTBEAT_TIMEOUT_MS;
