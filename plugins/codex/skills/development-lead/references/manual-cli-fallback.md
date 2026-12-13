# Manual Codex CLI fallback

This procedure applies only when the user explicitly invokes `/codex:rescue` or directly requests that standalone CLI route. For authorized durable work, review, recovery, and result tracking, use the structured `bridge` tools instead.

The rescue command invokes the `codex:codex-rescue` agent, which forwards one `task` request to the packaged companion. Preserve the user's task text. Parse only the documented route flags:

- `--background` and `--wait` choose Claude-side delivery; do not pass them to `task`.
- `--model` and `--effort` are optional runtime selections. Leave them unset unless explicitly requested. Map `spark` to `gpt-5.3-codex-spark`; accepted effort names are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`.
- `--write` is forwarded only for an explicit request to implement or change files. Otherwise remain read-only.
- `--resume` means `task --resume-last`; `--fresh` means a fresh `task`. Never infer continuation from wording or repository history. If neither was given, use the rescue command's existing same-session resume choice before dispatch.

Implicit CLI resume is fenced to an eligible tracked manual task for the current session, or to a positively identified `Codex Companion Manual Task` thread when no session is available. Retained thread IDs from delegated jobs are excluded. Historical `Codex Companion Task` threads are ambiguous after their tracking row is pruned and are not selected implicitly. Use the exact bridge job ID for known delegated recovery; use direct `codex resume <thread-id>` only after separate operator authorization and verification of an intended manual thread.

The rescue agent makes exactly one call to:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task [supported flags] "<user task>"
```

It returns that command's stdout unchanged and does no repository inspection, polling, result fetching, cancellation, summarization, or follow-up work. If Codex cannot be invoked, it returns no substitute answer. If setup or authentication is required, use `/codex:setup`; do not improvise another auth route.

Keep task requests clear and bounded. State the task and relevant context, the expected answer or work, and any evidence or verification needed. Do not use a model-specific prompt library or rewrite a user's request beyond removing documented routing flags and applying their explicit model/effort choices.
