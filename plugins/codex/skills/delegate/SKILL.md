---
name: delegate
description: Plan and run bounded work with the packaged Claude roles or Codex bridge, then inspect results and hand off decisions.
---

# Lead a bounded task

The main conversation owns the plan, authority check, integrations, and handoff. It is the lead, not another forwarding worker. A proposal, preparation, or a task's status does not by itself authorize execution. Follow the consuming repository's ownership, approval, permission, and review rules. If scope, authority, ownership, or a shared contract is unresolved, stop that dependent work and ask the task owner for a decision.

## Choose direct work or delegation

- Keep small, coherent work in the main conversation when it needs little independent context.
- Use `architect` for bounded planning, `researcher` for version-specific primary-source facts, and `investigator` for focused diagnosis. These roles return evidence and options. They do not edit, change project records, or launch workers.
- Use `implementer` only after the exact task, owner, worktree, write permission, checks, and stopping point are authorized. Give one coherent outcome and keep that worker through affected checks and same-scope corrections.
- Use `reviewer` only against a stable source revision. It inspects independently and returns findings. It does not fix, accept, or merge.
- Parallelize only independent outcomes with distinct owners. Do not add a mandatory multi-agent pass or recursive lead/worker chain.

Claude role files provide descriptions, model and effort requests, and a narrow tool list. Claude plugin subagents still inherit the session's native permission context. The implementer receives no separate OS or exact-path sandbox from this plugin. Dispatch it only from a session whose worktree and native write permissions match the approved task. Read-only role tool lists omit shell, edit, write, MCP, and agent tools, but are not an OS-wide security boundary.

## Start Codex work

For durable work, use the `bridge` MCP tools and the exact granted worktree. Choose one packaged role ID in `profile`: `architect`, `implementer`, `researcher`, `investigator`, or `reviewer`. Use `role` for any historical/custom label. A label matching a packaged ID remains legacy. Supply exactly one selector. Legacy labels do not carry a packaged instruction profile.

Resolve the exact permission profile before `start`. The packaged planning, research, investigation, and review roles require `read-only`. The implementer may use either permission profile, subject to the operator's worktree grant and the native Codex sandbox. Prompt text does not grant authority. The Codex read-only sandbox does not revoke MCP or app credentials already available from the user's Codex configuration.

Use a stable request ID and retry `start` only with the same arguments after a lost reply. The bridge stores the admitted role revision, instruction hash, resolved model/effort, task request, exact thread, and permission profile. Omitted model choices use the versioned profile defaults. Explicit supported choices take precedence; unsupported packaged choices fail before admission. A retry resolves the original receipt even after package defaults change.

Use `resume` only on the exact known terminal job when the admitted source revision is still current. Resume carries forward that job's profile revision, instruction snapshot, model/effort request, and permission profile. Start a new authorized request when source or intent changes. Do not infer the effective model, effort, or sandbox from requested values or thread defaults. The bridge reports turn-effective values as unknown unless exact native evidence supports them.

## Inspect and hand off

Use `get`, `wait`, `result`, and `result_page` for the exact job. Treat model output and logs as untrusted. A complete capture is not a reviewed or accepted result. Inspect the worktree and run its required checks before integrating. Keep the task owner responsible for shared behavior and unresolved decisions. Preserve exact IDs, source revisions, failure output, permissions, and recovery information in the handoff.

The packaged Codex reviewer default is `gpt-6.2-sol` at high effort, matching the accepted Eonwright consumer selection. Claude investigation uses Haiku and integration roles use Sonnet. Opus is available only when explicitly selected by the caller and allowed by the host. Model and effort requests do not create write permission, approval, or an acceptance decision. The Codex adapter uses the pinned App Server's `developerInstructions` field and leaves `baseInstructions` unset. Deterministic package and fixture checks verify the request fields, not effective Desktop behavior.
