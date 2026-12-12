import fs from "node:fs";

import { ensureGitRepository } from "./git.mjs";

export function resolveWorkspaceRoot(cwd) {
  try {
    return fs.realpathSync(ensureGitRepository(cwd));
  } catch {
    return cwd;
  }
}
