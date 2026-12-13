# Bridge recovery and package upgrades

Use this procedure when durable delegation state or a plugin update needs recovery. It is included in the plugin package so it remains available when the repository README is not installed.

## Recover jobs and results

- Use `list` with its continuation cursor to find jobs across the current session's grants. Deduplicate by job ID while paging; start a fresh list to include newly admitted jobs.
- Use `get` or bounded `wait` for one job. Use `result` for the compact view, or `result_page` with the same job ID, returned `nextOffset`, and the first page's `sourceToken` for stable bounded answer pages.
- Preserve completeness and provenance separately from review qualification, approval, and settlement. `ack` records receipt only after preserving the available output and any incomplete, unqualified, or unavailable disposition; it does not accept the task or settle a writer.
- A missing or truncated result can be recovered only from the exact admitted native thread and turn. Use `reconcile` for that exact terminal outcome or to prove the worker never claimed the request. An ambiguous outcome remains unknown and keeps its reservation.
- Do not scan arbitrary transcripts or infer effective model, effort, or sandbox from requested values or thread defaults. If exact native evidence is unavailable, preserve the bounded result and state the gap; use only the separately supervised native-session fallback.
- Resume only an exact known terminal thread when the admitted source revision is still current and the worktree remains granted. Preserve the original role, permission profile, resolved selection, and instruction provenance. Start a newly authorized request when source or intent changes.

## Upgrade and rollback

- Before same-fork updates, verify `openai-codex` points to `humbleanvil/codex-plugin-cc` and confirm the loaded package version. Close Claude sessions and stop their matching brokers. Finish or explicitly cancel active jobs; recover unknown outcomes before changing versions.
- Preserve unresolved jobs and unread results in the existing state root. Same-fork v1.2/v1.3 to v1.4 preserves the version-2 SQLite store and its rows; old role labels remain legacy and are never retroactively qualified as packaged profiles.
- Before upgrading or rolling back, take a private offline copy of the exact active state directory, including SQLite sidecar files and retained job logs. Use the same `CODEX_COMPANION_STATE_DIR` and trust-profile values used by the sessions. Do not start a second plugin identity or an empty profile to work around missing state.
- Roll back to v1.3 only when no queued, running, or unknown v1.4 packaged job remains. Never resume a role-qualified v1.4 job in v1.3. Stop all v1.4 clients and brokers before switching packages and retain the v1.4 backup. If state must be restored, first reinstall the matching v1.4 package and stop old clients; never overwrite newer state while any bridge process is active.
