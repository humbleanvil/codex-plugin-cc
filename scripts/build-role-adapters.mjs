#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generatedClaudeAgent, roleAgentPath, roleRegistry } from "../plugins/codex/scripts/lib/role-profiles.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const expected = new Set();
for (const id of Object.keys(roleRegistry.profiles)) {
  const target = roleAgentPath(id);
  expected.add(path.resolve(target));
  const content = generatedClaudeAgent(id);
  if (check) {
    if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== content) {
      console.error(`Generated Claude role adapter is stale: ${path.relative(root, target)}`);
      process.exitCode = 1;
    }
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}
if (check) {
  const agentsDir = path.resolve(root, "plugins/codex/agents");
  for (const file of fs.readdirSync(agentsDir, { withFileTypes: true })) {
    if (file.isFile() && file.name.endsWith(".md") && file.name !== "codex-rescue.md" &&
        !expected.has(path.join(agentsDir, file.name))) {
      console.error(`Unexpected generated role adapter: plugins/codex/agents/${file.name}`);
      process.exitCode = 1;
    }
  }
}
