import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { sendBrokerShutdown } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";

// A test that starts the shared app-server broker must stop it, pass or fail.
// The broker is detached, so nothing else ends it before its idle timeout. The
// state store lists every broker a test started (endpoint, epoch, pid); this
// stops exactly those, never a process found by name.

const STATE_FILE = "state.sqlite";
const EXIT_WAIT_MS = 5_000;

// The real path of the deepest part of dir that exists (the directory may already be gone).
function realTmp(dir) {
  const resolved = path.resolve(dir);
  try { return fs.realpathSync(resolved); } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realTmp(parent), path.basename(resolved));
  }
}

function startedBrokers(stateDir) {
  const file = path.join(stateDir, STATE_FILE);
  if (!fs.existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT endpoint, epoch, pid FROM broker_sessions WHERE endpoint IS NOT NULL AND state IN ('running','starting')").all();
  } catch (error) {
    // The store exists but has no broker table yet: nothing was started.
    if (/no such table/i.test(error?.message ?? "")) return [];
    throw error;
  } finally {
    db.close();
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

// True only for the broker this test started: its script name and its own endpoint are both in the
// process arguments, so a pid reused by another session's broker (a different endpoint) is never signalled.
export function isBrokerProcess(pid, endpoint) {
  if (process.platform === "win32" || !endpoint) return false;
  const result = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8" });
  return result.status === 0 && /app-server-broker\.mjs/.test(result.stdout) &&
    result.stdout.split(/\s+/).includes(endpoint) && /--endpoint\s/.test(result.stdout);
}

async function waitForExit(pid) {
  const deadline = Date.now() + EXIT_WAIT_MS;
  while (alive(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
  return true;
}

async function stopBroker({ endpoint, epoch, pid }) {
  let acknowledged = false;
  try { acknowledged = await sendBrokerShutdown(endpoint, epoch); } catch {}
  if (!Number.isInteger(pid) || pid <= 0) return acknowledged ? null : `broker ${endpoint} did not acknowledge shutdown and has no recorded pid`;
  if (await waitForExit(pid)) return null;
  // The recorded pid may have been reused after a crash: signal it only while it still is a broker.
  if (!isBrokerProcess(pid, endpoint)) return null;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    try { process.kill(pid, signal); } catch {}
    if (await waitForExit(pid)) return null;
  }
  return `broker pid ${pid} (${endpoint}) survived shutdown, SIGTERM and SIGKILL`;
}

// Stops every broker recorded in the given state directories. Throws one error naming
// every broker that could not be stopped, after trying all of them.
export async function stopBrokersIn(stateDirs) {
  const tmp = realTmp(os.tmpdir());
  const problems = [];
  for (const dir of new Set(stateDirs)) {
    const stateDir = path.resolve(dir);
    if (!realTmp(stateDir).startsWith(`${tmp}${path.sep}`)) {
      problems.push(`refusing to touch ${stateDir}: not under the temporary directory`);
      continue;
    }
    let brokers;
    try { brokers = startedBrokers(stateDir); } catch (error) {
      problems.push(`cannot read broker sessions in ${stateDir}: ${error.message}`);
      continue;
    }
    for (const broker of brokers) {
      const problem = await stopBroker(broker);
      if (problem) problems.push(problem);
    }
  }
  if (problems.length) throw new Error(`Test left brokers running:\n${problems.join("\n")}`);
}
