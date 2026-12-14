import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import process from "node:process";

export const STATE_DIR_ENV = "CODEX_COMPANION_STATE_DIR";
export const FALLBACK_STATE_ROOT_DIR = path.join(os.homedir(), ".codex", "state", "codex-companion");

// A test run once wrote into the user's real store because this module briefly
// ignored the override. Read the process environment and the password database
// here, so neither a wrong argument nor a changed HOME can disable the check.
function refuseRealStoreUnderTest(stateDir) {
  if (!process.env.NODE_TEST_CONTEXT) return stateDir;
  const realStateRoot = path.join(os.userInfo().homedir, ".codex", "state", "codex-companion");
  if (stateDir.startsWith(realStateRoot)) {
    throw new Error(`Tests must not use the real bridge state at ${stateDir}. Set ${STATE_DIR_ENV} or HOME to a temporary directory.`);
  }
  return stateDir;
}

export function resolveStateDir(_cwd, env = process.env) {
  const override = env[STATE_DIR_ENV];
  if (override) return refuseRealStoreUnderTest(path.resolve(override));
  const profile = env.CODEX_COMPANION_TRUST_PROFILE;
  const profileSuffix = profile ? `-${createHash("sha256").update(profile).digest("hex").slice(0, 16)}` : "";
  return refuseRealStoreUnderTest(`${FALLBACK_STATE_ROOT_DIR}${profileSuffix}`);
}
