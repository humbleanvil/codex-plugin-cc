#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { attachSession, detachSession, listJobs } from "./lib/state.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

function appendEnvVar(name, value) {
  if (!process.env.CLAUDE_ENV_FILE || !value) return;
  const escaped = String(value).replace(/'/g, "'\"'\"'");
  fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `export ${name}='${escaped}'\n`, "utf8");
}

function safeIdentity(value) {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(value);
}

function recoveryContext(workspaceRoot, sessionId) {
  const relevant = listJobs(workspaceRoot)
    .filter((job) => job.sessionId === sessionId && !job.acknowledgedAt)
    .filter((job) => safeIdentity(job.id) && safeIdentity(job.status))
    .slice(0, 6);
  if (!relevant.length) return "";
  const identities = relevant.map((job) => `${job.id} (${job.status})`).join(", ");
  return `Existing Codex jobs for this session: ${identities}. Use the bridge or /codex:status with the existing job ID to recover.`;
}

function main() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) return;
  const input = JSON.parse(raw);
  const event = process.argv[2] ?? input.hook_event_name;
  if (!safeIdentity(input.session_id)) return;

  if (event === "SessionStart") {
    appendEnvVar(SESSION_ID_ENV, input.session_id);
    appendEnvVar(TRANSCRIPT_PATH_ENV, input.transcript_path);
    appendEnvVar("CLAUDE_PLUGIN_DATA", process.env.CLAUDE_PLUGIN_DATA);
  }

  const workspaceRoot = resolveWorkspaceRoot(input.cwd || process.cwd());
  if (event === "SessionStart") attachSession(workspaceRoot, input.session_id);
  if (event === "SessionEnd") {
    detachSession(workspaceRoot, input.session_id);
    return;
  }
  if (event !== "SessionStart" && event !== "PreCompact") return;

  const context = recoveryContext(workspaceRoot, input.session_id);
  if (!context) return;
  if (event === "PreCompact") {
    process.stdout.write(`Preserve these durable job references in the compacted summary. ${context}\n`);
    return;
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context }
  }) + "\n");
}

try {
  main();
} catch {
  process.stderr.write("Codex bridge could not read or update local session state. Inspect local status.\n");
  process.exitCode = 1;
}
