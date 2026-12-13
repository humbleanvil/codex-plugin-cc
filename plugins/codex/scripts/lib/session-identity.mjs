import process from "node:process";

export const CLAUDE_CODE_SESSION_ID_ENV = "CLAUDE_CODE_SESSION_ID";
export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

export function resolveSessionId(env = process.env) {
  return env[CLAUDE_CODE_SESSION_ID_ENV] ?? env[SESSION_ID_ENV] ?? null;
}

export function inspectSessionIdentity(env = process.env) {
  const claudeConfigured = env[CLAUDE_CODE_SESSION_ID_ENV] != null;
  const companionConfigured = env[SESSION_ID_ENV] != null;
  const matches = claudeConfigured && companionConfigured &&
    env[CLAUDE_CODE_SESSION_ID_ENV] === env[SESSION_ID_ENV];
  const status = claudeConfigured && companionConfigured
    ? matches ? "consistent" : "mismatch"
    : claudeConfigured ? "claude-code-only" : companionConfigured ? "companion-only" : "missing";
  return {
    status,
    source: claudeConfigured ? CLAUDE_CODE_SESSION_ID_ENV : companionConfigured ? SESSION_ID_ENV : null,
    configured: claudeConfigured || companionConfigured
  };
}
