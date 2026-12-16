import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");

function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8");
}

test("review command uses AskUserQuestion and background Bash while staying review-only", () => {
  const source = read("commands/review.md");
  assert.match(source, /AskUserQuestion/);
  assert.match(source, /\bBash\(/);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /review-only/i);
  assert.match(source, /return Codex's output verbatim to the user/i);
  assert.match(source, /```bash/);
  assert.match(source, /```typescript/);
  assert.match(source, /review "\$ARGUMENTS"/);
  assert.match(source, /\[--scope auto\|working-tree\|branch\]/);
  assert.match(source, /run_in_background:\s*true/);
  assert.match(source, /command:\s*`node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/codex-companion\.mjs" review "\$ARGUMENTS"`/);
  assert.match(source, /description:\s*"Codex review"/);
  assert.match(source, /Do not call `BashOutput`/);
  assert.match(source, /Return the command stdout verbatim, exactly as-is/i);
  assert.match(source, /git status --short --untracked-files=all/);
  assert.match(source, /git diff --shortstat/);
  assert.match(source, /Treat untracked files or directories as reviewable work/i);
  assert.match(source, /Recommend waiting only when the review is clearly tiny, roughly 1-2 files total/i);
  assert.match(source, /In every other case, including unclear size, recommend background/i);
  assert.match(source, /The companion script parses `--wait` and `--background`/i);
  assert.match(source, /Claude Code's `Bash\(..., run_in_background: true\)` is what actually detaches the run/i);
  assert.match(source, /When in doubt, run the review/i);
  assert.match(source, /\(Recommended\)/);
  assert.match(source, /does not support staged-only review, unstaged-only review, or extra focus text/i);
});

test("adversarial review command uses AskUserQuestion and background Bash while staying review-only", () => {
  const source = read("commands/adversarial-review.md");
  assert.match(source, /AskUserQuestion/);
  assert.match(source, /\bBash\(/);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /review-only/i);
  assert.match(source, /return Codex's output verbatim to the user/i);
  assert.match(source, /```bash/);
  assert.match(source, /```typescript/);
  assert.match(source, /adversarial-review "\$ARGUMENTS"/);
  assert.match(source, /\[--scope auto\|working-tree\|branch\] \[--effort <level>\] \[focus \.\.\.\]/);
  assert.match(source, /run_in_background:\s*true/);
  assert.match(source, /command:\s*`node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/codex-companion\.mjs" adversarial-review "\$ARGUMENTS"`/);
  assert.match(source, /description:\s*"Codex adversarial review"/);
  assert.match(source, /Do not call `BashOutput`/);
  assert.match(source, /Return the command stdout verbatim, exactly as-is/i);
  assert.match(source, /git status --short --untracked-files=all/);
  assert.match(source, /git diff --shortstat/);
  assert.match(source, /Treat untracked files or directories as reviewable work/i);
  assert.match(source, /Recommend waiting only when the scoped review is clearly tiny, roughly 1-2 files total/i);
  assert.match(source, /In every other case, including unclear size, recommend background/i);
  assert.match(source, /The companion script parses `--wait` and `--background`/i);
  assert.match(source, /Claude Code's `Bash\(..., run_in_background: true\)` is what actually detaches the run/i);
  assert.match(source, /When in doubt, run the review/i);
  assert.match(source, /\(Recommended\)/);
  assert.match(source, /uses the same review target selection as `\/codex:review`/i);
  assert.match(source, /supports working-tree review, branch review, and `--base <ref>`/i);
  assert.match(source, /does not support `--scope staged` or `--scope unstaged`/i);
  assert.match(source, /can still take extra focus text after the flags/i);
});

test("continue is not exposed as a user-facing command", () => {
  const commandFiles = fs.readdirSync(path.join(PLUGIN_ROOT, "commands")).sort();
  assert.deepEqual(commandFiles, [
    "adversarial-review.md",
    "cancel.md",
    "rescue.md",
    "result.md",
    "review.md",
    "setup.md",
    "status.md",
    "transfer.md"
  ]);
});

test("rescue command absorbs continue semantics", () => {
  const rescue = read("commands/rescue.md");
  const agent = read("agents/codex-rescue.md");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const leadSkill = read("skills/development-lead/SKILL.md");
  const manualFallback = read("skills/development-lead/references/manual-cli-fallback.md");

  assert.match(rescue, /The final user-visible response must be Codex's output verbatim/i);
  assert.match(rescue, /allowed-tools:\s*Bash\(node:\*\),\s*AskUserQuestion,\s*Agent/);
  // Regression for #234: `Skill(codex:rescue)` from the main agent recursed
  // because rescue.md named the routing with ambiguous prose ("Route this
  // request to the `codex:codex-rescue` subagent") while running under
  // `context: fork` — forked general-purpose subagents do not expose the
  // `Agent` tool, so the fork fell back to `Skill` and re-entered this
  // command. Pin the explicit transport and the inline (no-fork) execution.
  assert.match(rescue, /subagent_type: "codex:codex-rescue"/);
  assert.match(rescue, /do not call `Skill\(codex:codex-rescue\)`/i);
  assert.doesNotMatch(rescue, /^context:\s*fork\b/m);
  assert.match(rescue, /--background\|--wait/);
  assert.match(rescue, /--resume\|--fresh/);
  assert.match(rescue, /--model <model\|spark>/);
  assert.match(rescue, /--effort <none\|minimal\|low\|medium\|high\|xhigh\|max\|ultra>/);
  assert.match(rescue, /task-resume-candidate --json/);
  assert.match(rescue, /AskUserQuestion/);
  assert.match(rescue, /Continue current Codex thread/);
  assert.match(rescue, /Start a new Codex thread/);
  assert.match(rescue, /run the `codex:codex-rescue` subagent in the background/i);
  assert.match(rescue, /default to foreground/i);
  assert.match(rescue, /Do not forward them to `task`/i);
  assert.match(rescue, /`--model` and `--effort` are runtime-selection flags/i);
  assert.match(rescue, /Leave `--effort` unset unless the user explicitly asks for a specific reasoning effort/i);
  assert.match(rescue, /If they ask for `spark`, map it to `gpt-5\.3-codex-spark`/i);
  assert.match(rescue, /If the request includes `--resume`, do not ask whether to continue/i);
  assert.match(rescue, /If the request includes `--fresh`, do not ask whether to continue/i);
  assert.match(rescue, /If the user chooses continue, add `--resume`/i);
  assert.match(rescue, /If the user chooses a new thread, add `--fresh`/i);
  assert.match(rescue, /thin forwarder only/i);
  assert.match(rescue, /Return the Codex companion stdout verbatim to the user/i);
  assert.match(rescue, /Do not paraphrase, summarize, rewrite, or add commentary before or after it/i);
  assert.match(rescue, /return that command's stdout as-is/i);
  assert.match(rescue, /Leave `--resume` and `--fresh` in the forwarded request/i);
  assert.match(agent, /--resume/);
  assert.match(agent, /--fresh/);
  assert.match(agent, /Run only when the user explicitly invokes/);
  assert.match(agent, /structured `bridge` tools are the normal direct interface/i);
  assert.doesNotMatch(agent, /Use this subagent proactively/i);
  assert.match(agent, /thin forwarding wrapper/i);
  assert.match(agent, /prefer foreground for a small, clearly bounded rescue request/i);
  assert.match(agent, /If the user did not explicitly choose `--background` or `--wait` and the task looks complicated, open-ended, multi-step, or likely to keep Codex running for a long time, prefer background execution/i);
  assert.match(agent, /Use exactly one `Bash` call/i);
  assert.match(agent, /Add `--write` only when the user explicitly requests implementation or file changes/i);
  assert.match(agent, /Without explicit `--resume`, forward the request as a fresh `task` run/i);
  assert.doesNotMatch(agent, /If the user is clearly asking to continue prior Codex work/i);
  assert.match(agent, /Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own/i);
  assert.match(agent, /Do not call `review`, `adversarial-review`, `status`, `result`, or `cancel`/i);
  assert.match(agent, /Leave `--effort` unset unless the user explicitly requests a specific reasoning effort/i);
  assert.match(agent, /Leave model unset by default/i);
  assert.match(agent, /If the user asks for `spark`, map that to `--model gpt-5\.3-codex-spark`/i);
  assert.match(agent, /If the user asks for a concrete model name such as `gpt-5\.4-mini`, pass it through with `--model`/i);
  assert.match(agent, /Return the stdout of the `codex-companion` command exactly as-is/i);
  assert.match(agent, /If the Bash call fails or Codex cannot be invoked, return nothing/i);
  assert.doesNotMatch(agent, /^skills:/m);
  assert.doesNotMatch(agent, /codex-cli-runtime|gpt-5-4-prompting/);
  assert.match(leadSkill, /^name: development-lead$/m);
  assert.match(leadSkill, /Read its root `AGENTS\.md` and `CLAUDE\.md`/);
  assert.match(leadSkill, /exact absolute paths/);
  assert.match(leadSkill, /separate Codex process does not inherit Claude's loaded conversation, instructions, or skills/i);
  assert.match(leadSkill, /manual CLI fallback procedure/);
  assert.match(leadSkill, /Acknowledge only after preserving the available output/i);
  assert.match(leadSkill, /output completeness and provenance distinct from review qualification/i);
  assert.match(manualFallback, /codex-companion\.mjs" task/);
  assert.match(manualFallback, /`--resume` means `task --resume-last`/);
  assert.match(manualFallback, /`--write` is forwarded only for an explicit request/i);
  assert.match(manualFallback, /returns that command's stdout unchanged/i);
  assert.match(readme, /`codex:codex-rescue` subagent/i);
  assert.match(readme, /if you do not pass `--model` or `--effort`, Codex chooses its own defaults/i);
  assert.match(readme, /--model gpt-5\.4-mini --effort medium/i);
  assert.match(readme, /`spark`, the plugin maps that to `gpt-5\.3-codex-spark`/i);
  assert.match(readme, /continue a previous Codex task/i);
  assert.match(readme, /Manual compatibility route that hands an explicitly requested task/i);
  assert.match(readme, /`\/codex:development-lead`/);
  assert.match(readme, /Result selection evidence distinguishes caller requests/i);
  assert.match(readme, /## Normal structured workflow/);
  assert.match(readme, /## Manual slash-command quickstart/);
  assert.ok(readme.indexOf("## Normal structured workflow") < readme.indexOf("## Manual slash-command quickstart"));
  assert.match(readme, /### Pinned fork checkout/);
  assert.match(readme, /git clone https:\/\/github\.com\/humbleanvil\/codex-plugin-cc\.git/);
  assert.match(readme, /From the project worktree where you want Claude Code to run/);
  assert.match(readme, /claude --plugin-dir \/absolute\/path\/to\/codex-plugin-cc\/plugins\/codex/);
  assert.match(readme, /### Packaged fork install and update/);
  assert.match(readme, /verify that `openai-codex` points to `humbleanvil\/codex-plugin-cc`/);
  assert.match(readme, /fixed older tag such as v1\.1\.0/);
  assert.match(readme, /refreshing\nthat tag cannot deliver v1\.4\.2/);
  assert.match(readme, /\/plugin marketplace update openai-codex/);
  assert.match(readme, /claude plugin update codex@openai-codex/);
  assert.match(readme, /Start a new Claude Code session after the update/);
  assert.doesNotMatch(readme, /\/plugin marketplace add openai\/codex-plugin-cc/);
  assert.match(readme, /### `\/codex:setup`/);
  assert.match(readme, /### `\/codex:review`/);
  assert.match(readme, /### `\/codex:adversarial-review`/);
  assert.match(readme, /uses the same review target selection as `\/codex:review`/i);
  assert.match(readme, /--base main challenge whether this was the right caching and retry design/);
  assert.match(readme, /### `\/codex:rescue`/);
  assert.match(readme, /### `\/codex:transfer`/);
  assert.match(readme, /### `\/codex:status`/);
  assert.match(readme, /### `\/codex:result`/);
  assert.match(readme, /### `\/codex:cancel`/);
  assert.doesNotMatch(readme, /\/codex:delegate/);
  for (const retired of ["delegate", "codex-cli-runtime", "gpt-5-4-prompting", "codex-result-handling"]) {
    assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "skills", retired, "SKILL.md")), false, `${retired} skill retired`);
  }
});

test("transfer, result, and cancel commands are exposed as deterministic runtime entrypoints", () => {
  const transfer = read("commands/transfer.md");
  const result = read("commands/result.md");
  const cancel = read("commands/cancel.md");
  const leadSkill = read("skills/development-lead/SKILL.md");

  assert.match(transfer, /disable-model-invocation:\s*true/);
  assert.match(transfer, /codex-companion\.mjs" transfer "\$ARGUMENTS"/);
  assert.match(transfer, /codex resume <session-id>/);
  assert.match(result, /disable-model-invocation:\s*true/);
  assert.match(result, /codex-companion\.mjs" result "\$ARGUMENTS"/);
  assert.match(cancel, /disable-model-invocation:\s*true/);
  assert.match(cancel, /codex-companion\.mjs" cancel "\$ARGUMENTS"/);
  assert.match(leadSkill, /If Codex did not run, or returned incomplete or malformed output, report that state instead of inventing a substitute result/i);
  assert.match(leadSkill, /Acknowledge only after preserving the available output/i);
});

test("provider skill routes canonical repository guidance to Claude and Codex roles", () => {
  const leadSkill = read("skills/development-lead/SKILL.md");
  const roles = JSON.parse(read("roles/registry.json"));
  const roleSource = fs.readFileSync(path.join(PLUGIN_ROOT, "scripts/lib/role-profiles.mjs"), "utf8");
  assert.match(leadSkill, /\.agents\/skills\//);
  assert.match(leadSkill, /\.claude\/skills\//);
  assert.match(leadSkill, /exact absolute paths/);
  assert.match(roleSource, /roleRegistry\.sharedInstructions/);
  assert.match(roles.sharedInstructions, /Claude-loaded instructions and skills do not transfer to Codex/i);
  assert.match(roles.sharedInstructions, /read the exact canonical repository instruction and skill paths supplied with the task/i);
});

test("Claude role routing uses scoped native IDs when same-named local agents collide", () => {
  const skill = read("skills/development-lead/SKILL.md");
  const roles = Object.keys(JSON.parse(read("roles/registry.json")).profiles);
  const discoveredAgents = new Set([...roles, ...roles.map((id) => `codex:${id}`)]);
  for (const id of roles) {
    const scopedId = `codex:${id}`;
    assert.equal(discoveredAgents.has(id), true, `fixture must include same-named local agent ${id}`);
    assert.equal(discoveredAgents.has(scopedId), true, `fixture must include packaged agent ${scopedId}`);
    assert.ok(skill.includes(`\`${scopedId}\``), `lead routing must select exact native id ${scopedId}`);
  }
  assert.match(skill, /stop if a required `codex:<id>` is unavailable or ambiguous/i);
  assert.match(skill, /never substitute a bare same-named local agent/i);
  assert.match(skill, /Codex bridge `profile` field whose value is/i);
  assert.match(skill, /do not have `WebSearch` or `WebFetch`/i);
  assert.match(skill, /lead or a provider with read-only web access must gather/i);
  for (const id of ["architect", "researcher"]) {
    const source = read(`agents/${id}.md`);
    assert.match(source, /tools: Read, Glob, Grep/);
    assert.doesNotMatch(source, /tools:.*WebSearch|tools:.*WebFetch/);
  }
});

test("development-lead recovery guide resolves from a plugin-only skill package", (t) => {
  const skillRoot = path.join(PLUGIN_ROOT, "skills", "development-lead");
  const skill = fs.readFileSync(path.join(skillRoot, "SKILL.md"), "utf8");
  const packageRoot = makeTempDir("codex-skill-only-package-");
  t.after(() => fs.rmSync(packageRoot, { recursive: true, force: true }));
  const installedSkillRoot = path.join(packageRoot, "skills", "development-lead");
  fs.mkdirSync(path.dirname(installedSkillRoot), { recursive: true });
  fs.cpSync(skillRoot, installedSkillRoot, { recursive: true });

  const reference = skill.match(/\[bridge recovery and upgrade procedure\]\(([^)]+)\)/i)?.[1];
  assert.equal(reference, "references/bridge-recovery-upgrades.md");
  assert.equal(skill.includes("../../../README.md"), false);
  const guidePath = path.resolve(installedSkillRoot, reference);
  assert.equal(fs.existsSync(guidePath), true);
  assert.equal(fs.existsSync(path.join(packageRoot, "README.md")), false);
  const guide = fs.readFileSync(guidePath, "utf8");
  assert.match(guide, /result_page/);
  assert.match(guide, /sourceToken/);
  assert.match(guide, /unknown outcome/i);
  assert.match(guide, /roll back to v1\.3/i);
});

test("hooks keep session detach, compaction recovery and stop gating enabled", () => {
  const source = read("hooks/hooks.json");
  assert.match(source, /SessionStart/);
  assert.match(source, /SessionEnd/);
  assert.match(source, /PreCompact/);
  assert.match(source, /stop-review-gate-hook\.mjs/);
  assert.match(source, /session-lifecycle-hook\.mjs/);
});

test("setup command can offer Codex install and still points users to codex login", () => {
  const setup = read("commands/setup.md");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");

  assert.match(setup, /argument-hint:\s*'\[--diagnose\|--enable-review-gate\|--disable-review-gate\]'/);
  assert.match(setup, /If the arguments contain `--diagnose`/);
  assert.match(setup, /Do not offer installation, sign-in, review-gate changes/);
  assert.match(setup, /setup --diagnose --json \$ARGUMENTS/);
  assert.match(setup, /AskUserQuestion/);
  assert.match(setup, /npm install -g @openai\/codex/);
  assert.match(setup, /codex-companion\.mjs" setup --json \$ARGUMENTS/);
  assert.match(readme, /!codex login/);
  assert.match(readme, /offer to install Codex for you/i);
  assert.match(readme, /\/codex:setup --diagnose/);
  assert.match(readme, /effective model or permissions remain `UNKNOWN`/);
  assert.match(readme, /does not run\s+those commands/);
  assert.match(readme, /\/codex:setup --enable-review-gate/);
  assert.match(readme, /\/codex:setup --disable-review-gate/);
});
