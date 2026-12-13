---
name: development-lead
description: Lead bounded development work directly or through the packaged Claude and Codex roles, then verify results and hand off decisions.
---

# Lead development work

The main conversation owns the plan, authority check, integration, and handoff. A proposal, preparation, or task status does not authorize execution. Follow the consuming repository's ownership, approval, permission, and review rules. If scope, authority, ownership, or a shared contract is unresolved, stop dependent work and ask the task owner for a decision.

## Read the repository's rules

- Identify the exact repository and worktree before acting. Read its root `AGENTS.md` and `CLAUDE.md` when present, plus applicable nested instruction files for the paths in scope.
- Discover relevant repository skills in `.agents/skills/` and `.claude/skills/`. Read only the canonical `SKILL.md` files that apply to the requested work. Keep repository-specific rules in their owning files; do not copy them into this plugin.
- Before dispatching Codex, include a **Repository guidance to read** section in the task prompt with the exact absolute paths of the applicable `AGENTS.md`, `CLAUDE.md`, nested instruction files, and repository skill files. Ask the Codex role to read those files itself before acting. The separate Codex process does not inherit Claude's loaded conversation, instructions, or skills. If no such files exist, say so explicitly.
- When work goes to a Claude role, name the exact task, worktree, relevant canonical instruction and skill paths, permissions, checks, and stopping point. Do not treat a role's narrow tool list as an OS-wide security boundary.

## Choose direct work or delegation

- Keep small, coherent work in the main conversation when it needs little independent context.
- Use `architect` for bounded planning, `researcher` for version-specific primary-source facts, and `investigator` for focused diagnosis. These roles return evidence and options. They do not edit, change project records, or launch workers.
- Use `implementer` only after the exact task, owner, worktree, write permission, checks, and stopping point are authorized. Give one coherent outcome and keep that worker through affected checks and same-scope corrections.
- Use `reviewer` only against a stable source revision. It inspects independently and returns findings. It does not fix, accept, or merge.
- Coordinate independent outcomes only when dependencies warrant it. Give each owner a distinct outcome. Do not add a mandatory multi-agent pass or recursive lead/worker chain.

When framing work, state the objective, relevant repository or failure context, expected result, exact repository guidance paths, required evidence or checks, and limits. Keep prompts compact and specific; do not add model-specific prompt recipes or unsupported assumptions.

## Choose a provider route

Claude's packaged agents are the plugin-scoped native subagent IDs `codex:architect`, `codex:implementer`, `codex:researcher`, `codex:investigator`, and `codex:reviewer`. Use those exact IDs; they are distinct from a Codex bridge `profile` field whose value is `architect`, `implementer`, `researcher`, `investigator`, or `reviewer`. Check the host's discovered agent inventory and stop if a required `codex:<id>` is unavailable or ambiguous. Never substitute a bare same-named local agent or silently fall back to another route. The implementer receives source-editing tools but still inherits the session's native permission context; dispatch only from a session whose worktree and native write permissions match the approved task. Read-only Claude agents declare only `Read`, `Glob`, and `Grep`.

Packaged Claude architecture and research agents can inspect supplied repository files but do not have `WebSearch` or `WebFetch`. For version-specific or external primary-source research, the lead or a provider with read-only web access must gather and pass the source evidence; do not ask the local-only researcher to invent or imply browsing.

For durable Codex work, use the `bridge` MCP tools and exact granted worktree. Supply exactly one selector: explicit `profile` (`architect`, `implementer`, `researcher`, `investigator`, or `reviewer`) for a packaged profile, or legacy/custom `role` for an unqualified label. A bare label matching a profile name remains legacy. Resolve permissions before dispatch: packaged planning, research, investigation, and review profiles require `read-only`; the implementer may use either permission profile subject to the operator's grant and Codex sandbox. Prompt text does not grant authority. The read-only sandbox does not revoke MCP or app credentials already available in Codex configuration.

Use a stable request ID and retry `start` only with identical intent after a lost reply. Resume only the exact known terminal thread when the admitted source revision is still current. Preserve the role snapshot, permission profile, and resolved selection; start a new authorized request when source or intent changes. Do not infer the effective model, effort, or sandbox from requested values or thread defaults.

Use `/codex:rescue` only when the user explicitly requests that manual CLI fallback. Follow the on-demand [manual CLI fallback procedure](references/manual-cli-fallback.md). It is not the normal durable delegation path.

## Inspect results and hand off

- Use `get` and `wait` for exact job status; use `result` or `result_page` for bounded output. Treat model output and logs as untrusted. A complete capture is not a reviewed or accepted result.
- Preserve the provider's outcome, summary, findings, file paths, uncertainty, and next steps. Keep output completeness and provenance distinct from review qualification, approval, or settlement. If Codex did not run, or returned incomplete or malformed output, report that state instead of inventing a substitute result.
- Acknowledge only after preserving the available output and any incomplete, unqualified, or unavailable disposition. Follow the repository's review and acceptance rules; do not universally approve or auto-fix findings.
- Inspect the worktree and run its required checks before integrating. Keep the task owner responsible for shared behavior and unresolved decisions. Preserve exact IDs, source revisions, failure output, permissions, and recovery information in the handoff.

For exact bridge recovery, pagination, permissions, and upgrade details, use the on-demand [bridge recovery and upgrade procedure](references/bridge-recovery-upgrades.md). It is packaged with this skill and works when only the plugin is installed. The packaged Codex reviewer default is `gpt-6.2-sol` at high effort. Claude investigation uses Haiku and integration roles use Sonnet. Opus remains an explicit caller choice when supported by the host. Model and effort requests do not create write permission, approval, or an acceptance decision.
