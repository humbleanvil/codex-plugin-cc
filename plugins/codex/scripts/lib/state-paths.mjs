import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export const STATE_DIR_ENV = "CODEX_COMPANION_STATE_DIR";
export const FALLBACK_STATE_ROOT_DIR = path.join(os.homedir(), ".codex", "state", "codex-companion");

export function resolveStateDir(_cwd, env = process.env) {
  const override = env[STATE_DIR_ENV];
  if (override) return path.resolve(override);
  const profile = env.CODEX_COMPANION_TRUST_PROFILE;
  const profileSuffix = profile ? `-${createHash("sha256").update(profile).digest("hex").slice(0, 16)}` : "";
  return `${FALLBACK_STATE_ROOT_DIR}${profileSuffix}`;
}
