# Bridge recovery and package upgrades

Use this procedure when durable delegation state or a plugin update needs recovery. It is included in the plugin package so it remains available when the repository README is not installed.

## Recover jobs and results

- Use `list` with its continuation cursor to find jobs across the current session's grants. Deduplicate by job ID while paging; start a fresh list to include newly admitted jobs.
- Use `get` or bounded `wait` for one job. Use `result` for the compact view, or `result_page` with the same job ID, returned `nextOffset`, and the first page's `sourceToken` for stable bounded answer pages.
- Preserve completeness and provenance separately from review qualification, approval, and settlement. `ack` records receipt only after preserving the available output and any incomplete, unqualified, or unavailable disposition; it does not accept the task or settle a writer.
- A missing or truncated result can be recovered only from the exact admitted native thread and turn. Use `reconcile` for that exact terminal outcome or to prove the worker never claimed the request. An ambiguous outcome remains unknown and keeps its reservation.
- Do not scan arbitrary transcripts or infer effective model, effort, or sandbox from requested values or thread defaults. If exact native evidence is unavailable, preserve the bounded result and state the gap; use only the separately supervised native-session fallback.
- Resume only an exact known terminal thread when the admitted source revision is still current and the worktree remains granted. Preserve the original role, permission profile, resolved selection, and instruction provenance. Start a newly authorized request when source or intent changes.

## Manual native resume

- Standalone `task --resume-last` first resumes an eligible tracked manual task by its exact stored thread ID. Without a session ID, native discovery is limited to `Codex Companion Manual Task` names and excludes every retained thread ID attached to a request-ID-bearing delegated job.
- New durable bridge tasks use `Codex Companion Delegated Task` names. Both new name families are outside the v1.3 `Codex Companion Task` search prefix, so a v1.3 rollback cannot pick up v1.4 work through its legacy name search. The plugin does not migrate native thread history.
- Historical `Codex Companion Task` names are ambiguous after their tracking row is pruned; the native name alone cannot establish whether the thread was a manual task or a delegated request. Do not select one with implicit `--resume-last`. For a known delegated request, use its exact bridge job ID and provenance fence. For a separately authorized manual recovery, verify the exact native thread/session with the operator and use `codex resume <thread-id>` directly.
- v1.3 cannot enforce v1.4 packaged role provenance. Follow the rollback restrictions below; after rollback, do not use v1.3 implicit resume on ambiguous historical generic task threads. Stop the older client and use the exact operator-verified native thread route only when manual continuation is intended.

## Recover an interrupted state open

- The first store open creates `.state-migration.lock` and publishes its owner metadata. A contender treats the file's presence as authoritative and waits; incomplete metadata is never removed automatically. After a bounded wait, a dead-PID or incomplete-owner error requires operator recovery.
- Stop all Claude sessions, matching brokers, standalone tasks, and workers using this exact state root. Preserve the full state directory, SQLite sidecars, and job logs in a private offline backup before recovery. Confirm no state operation is active; if owner metadata names a PID, verify the actual process rather than assuming a reused PID is the old owner.
- Remove only the exact `.state-migration.lock` file after confirming all plugin processes using the state root have stopped. Keep `state.sqlite`, `state.sqlite-wal`, `state.sqlite-shm`, legacy inputs, backups, and job logs intact. Retry the original operation and verify the imported job count and migration receipt.

## Upgrade and rollback

- Before same-fork updates, verify `openai-codex` points to `humbleanvil/codex-plugin-cc` and confirm the loaded package version. Close Claude sessions and stop their matching brokers. Finish or explicitly cancel active jobs; recover unknown outcomes before changing versions.
- Preserve unresolved jobs and unread results in the existing state root. Same-fork v1.2/v1.3 to v1.4 preserves the version-2 SQLite store and its rows; old role labels remain legacy and are never retroactively qualified as packaged profiles.
- Before upgrading or rolling back, take a private offline copy of the exact active state directory, including SQLite sidecar files and retained job logs. Use the same `CODEX_COMPANION_STATE_DIR` and trust-profile values used by the sessions. Do not start a second plugin identity or an empty profile to work around missing state.
- Roll back to v1.3 only when no queued, running, or unknown v1.4 packaged job remains. Never resume a role-qualified v1.4 job in v1.3. Stop all v1.4 clients and brokers before switching packages and retain the v1.4 backup. If state must be restored, first reinstall the matching v1.4 package and stop old clients; never overwrite newer state while any bridge process is active.
