# Changelog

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
