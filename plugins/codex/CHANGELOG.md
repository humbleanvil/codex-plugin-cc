# Changelog

## 1.4.3

- Add a re-check mode to `final-review.mjs`: with `--recheck-of-record <full-review record>`, a run of `gpt-6.2-sol` at effort `medium` can pass the mechanical checks, only against a reference with the shape of a passed full-review record written from 1.4.3 on (inferred from the record) for a range of at least one commit whose diff changes at least one file, ending at an earlier head of the same worktree and base, whose full commit id the prompt names. The launcher grants no credit; the workflow that reads the record does. A full review stays `gpt-6.2-sol` at `high`. Records and reports gain `mode`, and a re-check's also `reference` (path, sha256, head, jobId, and `reviewedDiff`, the size of the full review's base..head). Records are unsigned: the launcher of the re-check records the full review's record sha256 when the full review runs.

## 1.4.2

- Count job-log calls per thread, turn and item, keep model text out of log lines, and quote item ids and escape line separators in call records.
- Tear down only the broker a job recorded, and clean its own temp directories.
- Give a job a warmed git-shim cache it only has to read, disclose a missing shim cache, and strip inherited values only when a cache was made.

## 1.4.1

- Add `task --isolated`: a new thread with app connectors, plugins, browser and computer use, subagents, image generation, web search and MCP servers switched off. Older releases treat the flag as prompt text.
- Add `--effort` to `adversarial-review`.
- Report a state file that is not a SQLite database with its path and repair steps, and keep tests out of the real state store.

## 1.4.0

- Package versioned Claude and Codex delegation roles with exact instruction provenance and explicit model defaults.
- Consolidate Claude lead, result handoff, and explicit manual fallback guidance in `codex:development-lead`; remove duplicated helper and model-specific prompt skills.
- Require packaged roles to read exact repository instruction and skill paths supplied with the task.
- Preserve legacy role rows without retroactive profile qualification and document same-fork upgrade and rollback.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
