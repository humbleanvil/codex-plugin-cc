# Codex plugin for Claude Code

Use Codex from inside Claude Code for code reviews or to delegate tasks to Codex.

This plugin is for Claude Code users who want an easy way to start using Codex from the workflow
they already have.

<video src="./docs/plugin-demo.webm" controls muted playsinline autoplay></video>

## What You Get

- The `bridge` MCP server for normal direct structured delegation and independent reviews
- `/codex:development-lead` to guide the main conversation through direct work, bounded delegation, result review, and handoff
- `/codex:review` for a normal read-only Codex review
- `/codex:adversarial-review` for a steerable challenge review
- `/codex:rescue`, `/codex:transfer`, `/codex:status`, `/codex:result`, and `/codex:cancel` to delegate work, hand off sessions, and manage background jobs

## Requirements

- **ChatGPT subscription (incl. Free) or OpenAI API key.**
  - Usage will contribute to your Codex usage limits. [Learn more](https://developers.openai.com/codex/pricing).
- **Node.js 22.18 or later** with built-in SQLite. Use an up-to-date Node 22 LTS release.
- **Codex CLI 0.175.0** and **Claude Code 2.1.341** are the protocol and hook compatibility targets for this branch.

## Install

This repository is the Humble Anvil fork. This source targets bridge release 1.4.3.
The OpenAI marketplace is a separate upstream distribution and does not provide
this fork's packaged roles or structured model/effort selection.

### Pinned fork checkout

For a source-pinned run, check out an exact reviewed commit from this fork:

```bash
git clone https://github.com/humbleanvil/codex-plugin-cc.git
cd codex-plugin-cc
git fetch origin <reviewed-fork-commit>
git checkout --detach <reviewed-fork-commit>
```

Replace `<reviewed-fork-commit>` with the full commit SHA for the fork revision
you want to run. From the project worktree where you want Claude Code to run,
start a new session and load the checkout with its absolute path:

```bash
claude --plugin-dir /absolute/path/to/codex-plugin-cc/plugins/codex
```

### Packaged fork install and update

The fork retains the marketplace key `openai-codex` and plugin name `codex`,
which are also used by upstream. Before installing or updating, open `/plugin`
and verify that `openai-codex` points to `humbleanvil/codex-plugin-cc`. Do not
add a second marketplace or install a parallel `codex` plugin under the same
identity. If the registered source is upstream, use the pinned fork checkout
above or deliberately switch the registered source before updating.
If the fork source is pinned to a fixed older tag such as v1.1.0, refreshing
that tag cannot deliver v1.4.3; use the pinned checkout above until you
deliberately select an updateable fork ref.

For a first-time packaged install, use a published fork ref containing
version 1.4.3. Pin the marketplace checkout to that branch or tag when one is
available:

```bash
/plugin marketplace add humbleanvil/codex-plugin-cc#<published-fork-ref>
/plugin install codex@openai-codex
```

For an existing installation whose verified source is the fork, update the
marketplace and plugin after version 1.4.3 is available from that source:

```bash
# In a Claude Code session:
/plugin marketplace update openai-codex

# In a shell:
claude plugin update codex@openai-codex
```

Start a new Claude Code session after the update to load the new package.

Claude Code gives cached marketplace installs a new copy when the computed
plugin version changes. Version 1.4.3 identifies this bridge update; confirm
the fork has it before running the update. See [Anthropic's version and update
guidance](https://code.claude.com/docs/en/plugins/host-marketplace#release-a-new-version).

After installing, run:

```bash
/codex:setup
```

`/codex:setup` will tell you whether Codex is ready. If Codex is missing and npm is available, it can offer to install Codex for you.

For a bounded read-only project/package diagnostic, use:

```bash
/codex:setup --diagnose
```

This checks the loaded package and version, local Claude/Codex CLI version
compatibility, selected project-level plugin/MCP/model metadata, and whether the
exact bridge state file exists. It does not start App Server, read or migrate
state, log in, change settings, or install software. Effective merged settings,
installed Claude marketplace registrations, state profile/worktree/session
ownership, and effective model or permissions remain `UNKNOWN` when the host
does not expose them through a safe read-only interface. The report never reads
transcripts or prints project-config contents, raw command errors, or
credentials.
Project declarations are counted per source; separate settings and host files
are not presented as duplicate effective registrations because their precedence
is not established by this check.

On the pinned Claude Code 2.1.341, `claude plugin list --json` and
`claude plugin marketplace list --json` write Claude configuration metadata,
including when `CLAUDE_CONFIG_DIR` starts empty. The diagnostic does not run
those commands. To confirm installed registrations, review a separately backed
up or isolated Claude configuration and invoke those commands yourself; do not
treat project-level declarations as proof of the active installation.

If you prefer to install Codex yourself, use:

```bash
npm install -g @openai/codex
```

If Codex is installed but not logged in yet, run:

```bash
!codex login
```

After install, you should see:

- the native `/codex:development-lead` skill and slash commands listed below
- the packaged `architect`, `implementer`, `researcher`, `investigator`, and `reviewer` subagents in `/agents`

## Normal structured workflow

Use the `bridge` MCP tools for an authorized implementation task or independent
review. After granting the exact worktree from a trusted terminal, call
`start` with the request ID, task key, explicit `profile` selector, permission profile, focused prompt,
and optional supported model/effort selection. Use the same job ID with `wait`, `result`,
and `ack`. The [structured delegation guide](#structured-delegation) documents
grants, recovery, permission profiles, and exact resume behavior.

Use the main-conversation `/codex:development-lead` skill to decide whether work is
authorized, whether the lead can do it directly, and what bounded outcome to
delegate. It does not create authorization. Packaged roles are `architect`,
`implementer`, `researcher`, `investigator`, and `reviewer`. Claude's native
subagent identifiers are plugin-scoped: `codex:architect`, `codex:implementer`,
`codex:researcher`, `codex:investigator`, and `codex:reviewer`. Use those exact
identifiers, and stop if a required identifier is absent or ambiguous; never
substitute a bare same-named local agent. Codex bridge requests use a separate
`profile` field whose value is the unscoped packaged role ID. Keep
historical/custom labels in the `role` field; bare labels, including names
that match packaged IDs, remain legacy and carry no packaged instructions or
defaults. Supply exactly one of `profile` or `role`.

Packaged Claude architecture and research agents have only `Read`, `Glob`, and
`Grep`, with no web-search tools. For version-specific or external primary
sources, the lead or a web-capable provider must gather the sources and pass
the evidence into the task.

## Manual slash-command quickstart

The slash commands and standalone CLI remain an explicit manual route. One
manual first run is:

```bash
/codex:review --background
/codex:status
/codex:result
```

## Usage

### `/codex:review`

Runs a normal Codex review on your current work. It gives you the same quality of code review as running `/review` inside Codex directly.

> [!NOTE]
> Code review especially for multi-file changes might take a while. It's generally recommended to run it in the background.

Use it when you want:

- a review of your current uncommitted changes
- a review of your branch compared to a base branch like `main`

Use `--base <ref>` for branch review. It also supports `--wait` and `--background`. It is not steerable and does not take custom focus text. Use [`/codex:adversarial-review`](#codexadversarial-review) when you want to challenge a specific decision or risk area.

Examples:

```bash
/codex:review
/codex:review --base main
/codex:review --background
```

This command is read-only and will not perform any changes. When run in the background you can use [`/codex:status`](#codexstatus) to check on the progress and [`/codex:cancel`](#codexcancel) to cancel the ongoing task.

### `/codex:adversarial-review`

Runs a **steerable** review that questions the chosen implementation and design.

It can be used to pressure-test assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

It uses the same review target selection as `/codex:review`, including `--base <ref>` for branch review.
It also supports `--wait` and `--background`. Unlike `/codex:review`, it can take extra focus text after the flags, and `--effort <none|minimal|low|medium|high|xhigh|max|ultra>` sets the reasoning effort for the review turn (without it, Codex uses its configured default).

Use it when you want:

- a review before shipping that challenges the direction, not just the code details
- review focused on design choices, tradeoffs, hidden assumptions, and alternative approaches
- pressure-testing around specific risk areas like auth, data loss, rollback, race conditions, or reliability

Examples:

```bash
/codex:adversarial-review
/codex:adversarial-review --base main challenge whether this was the right caching and retry design
/codex:adversarial-review --background look for race conditions and question the chosen approach
```

This command is read-only. It does not fix code.

### `/codex:rescue`

Manual compatibility route that hands an explicitly requested task to Codex
through the `codex:codex-rescue` subagent. For authorized durable work and
independent reviews, use the direct structured `bridge` tools below.

Use it when you want Codex to:

- investigate a bug
- try a fix
- continue a previous Codex task
- take a faster or cheaper pass with a smaller model

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.

It supports `--background`, `--wait`, `--resume`, and `--fresh`. If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest rescue thread for this repo.

Examples:

```bash
/codex:rescue investigate why the tests started failing
/codex:rescue fix the failing test with the smallest safe patch
/codex:rescue --resume apply the top fix from the last run
/codex:rescue --model gpt-5.4-mini --effort medium investigate the flaky integration test
/codex:rescue --model spark fix the issue quickly
/codex:rescue --background investigate the regression
```
The companion's `task` command also takes `--isolated`, for work such as a final
review that must not reach connected services. It starts a new thread with app
connectors, plugins, browser and computer use, subagents, image generation, web
search and every MCP server switched off, and refuses to start the turn unless Codex reports each
remaining server as disabled. The `--json` result lists them under `isolation`.
The proof covers MCP servers, which include app connectors; the other switches
are set in the thread configuration and not reported back. Without `--write`, shell commands stay in
the read-only sandbox. Versions without this flag treat it as prompt text and
run with every connector, so a caller that depends on it must pass `--json` and
reject a result that has no `isolation` field. Do not `--resume` an isolated
thread for more review: a resumed thread gets the normal tool set.


You can also just ask for a task to be delegated to Codex:

```text
Ask Codex to redesign the database connection to be more resilient.
```

**Notes:**

- if you do not pass `--model` or `--effort`, Codex chooses its own defaults.
- if you say `spark`, the plugin maps that to `gpt-5.3-codex-spark`
- follow-up rescue requests can continue the latest Codex task in the repo

### `/codex:transfer`

Creates a persistent Codex thread from the current Claude Code session and prints a `codex resume <session-id>` command.

Use it when you started a debugging or implementation conversation in Claude Code and want to continue that same context directly in Codex.

Examples:

```bash
/codex:transfer
/codex:transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
```

The plugin's existing `SessionStart` hook supplies the current transcript path automatically; `--source` is available as a manual override. The transfer uses Codex's external-agent session importer, so it follows the same conversion rules as importing Claude history in the Codex App and creates visible turns that can be continued in the App or TUI. The source must be under `~/.claude/projects`, and older Codex versions that do not expose session import must be upgraded before using this command.

### `/codex:status`

Shows running and recent Codex jobs for the current repository.

Examples:

```bash
/codex:status
/codex:status task-abc123
```

Use it to:

- check progress on background work
- see the latest completed job
- confirm whether a task is still running

### `/codex:result`

Shows the final stored Codex output for a finished job.
When available, it also includes the Codex session ID so you can reopen that run directly in Codex with `codex resume <session-id>`.

Examples:

```bash
/codex:result
/codex:result task-abc123
```

### `/codex:cancel`

Cancels an active background Codex job.

Examples:

```bash
/codex:cancel
/codex:cancel task-abc123
```

### `/codex:setup`

Checks whether Codex is installed and authenticated.
If Codex is missing and npm is available, it can offer to install Codex for you.

Pass `--diagnose` for a read-only package and project-metadata check. It never
offers installation or changes settings. Some native registration and effective
configuration details are intentionally reported as `UNKNOWN`; see the
[diagnostic limits](#read-only-setup-diagnostic) below.

You can also use `/codex:setup` to manage the optional review gate.

#### Read-only setup diagnostic

Use `/codex:setup --diagnose` to inspect bounded project and package metadata
without opening bridge state or starting a runtime. Project settings are scoped
inputs; the diagnostic does not claim the merged host settings. See Claude
Code's [settings and sources](https://code.claude.com/docs/en/settings) for
host-owned configuration behavior and the limitations above for registration
checks. For `.codex/config.toml`, it recognizes only unique top-level literal
`model` and `model_reasoning_effort` string assignments, plus blank and comment
lines. Any other TOML syntax is reported as unsupported and leaves model and
effective configuration `UNKNOWN`. Review the complete file against the Codex
configuration reference in a separately supervised host check; setup does not
launch Codex or interpret unsupported TOML.

#### Enabling review gate

```bash
/codex:setup --enable-review-gate
/codex:setup --disable-review-gate
```

When the review gate is enabled, the plugin uses a `Stop` hook to run a targeted Codex review based on Claude's response. If that review finds issues, the stop is blocked so Claude can address them first.

> [!WARNING]
> The review gate can create a long-running Claude/Codex loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

## Structured delegation

The Claude Code plugin exposes a local stdio MCP server named `bridge`. It
uses the existing job worker, worktree broker, and Codex CLI sign-in. Claude
Code's tool permission controls still apply.

Jobs, grants and broker records share one private local SQLite store for this
OS user. Brokers, worktree settings and native Codex sessions remain scoped.
Set `CODEX_COMPANION_TRUST_PROFILE` to select an isolated named profile before
launching Claude or the companion. For a test or preconfigured profile path,
`CODEX_COMPANION_STATE_DIR` explicitly overrides the store directory. Use the same profile when
granting, running, and recovering jobs. SQLite and the job logs are local
files.

### Grant access from a trusted terminal

Register each exact Git worktree root for the coordinator's Claude session ID.
Use the session's ID when resuming later. Run this command as the local
operator. Tool arguments and repository instructions do not grant access.

```bash
node /path/to/plugins/codex/scripts/codex-companion.mjs grant-worktree \
  --cwd /path/to/worktree --session <claude-session-id> --profile read-only --json
```

Use `workspace-write` for explicitly authorized implementation worktrees and
launch that Claude session with `CODEX_COMPANION_ALLOW_WRITE=1`. The packaged
`architect`, `researcher`, `investigator`, and `reviewer` roles require
read-only permission. Worktree replacement requires a fresh
grant. Different coordinators have independent grants even under the same OS
account. These scopes organize bridge access within one user account. OS
permissions and Codex's native sandbox govern access outside the bridge.

Claude's read-only packaged subagents declare only `Read`, `Glob`, and `Grep`.
The implementer declares source-editing tools but inherits the session's native
permission context; the plugin cannot grant a separate OS or exact-path
sandbox. Codex roles use native read-only or workspace-write sandbox settings.
The Codex execution sandbox does not revoke MCP or app credentials already
configured by the operator. Role instructions and tool declarations organize
work but do not grant project authority or create whole-host isolation.

### Delegate and recover

- Use `worktrees` to discover granted worktrees. Use `start` with the exact
  root, a stable request ID, a task key, the `profile` selector, the permission profile,
  and a focused prompt. Optional packaged-role `model` and `effort` selections
  must match the pinned 0.175.0 Codex catalog. Unsupported choices fail before
  admission and supported explicit choices are passed as requested. Omitted
  selections use the versioned defaults in `plugins/codex/roles/registry.json`.
  The reviewer defaults to `gpt-6.2-sol` at high effort. Claude investigation
  uses Haiku and integration roles use Sonnet. Opus remains an explicit caller
  choice. Retry a lost reply with identical arguments and request ID. A
  packaged retry returns its original receipt and resolved choices after later
  package defaults change.
- Put `architect`, `implementer`, `researcher`, `investigator`, or `reviewer`
  in the `profile` field for a packaged profile. Put any historical/custom role
  label in `role`; labels matching packaged IDs remain legacy. Supply exactly
  one selector. Old stored rows without profile provenance remain legacy when
  read or resumed.
- The bridge admits one unresolved writer per repository task and one per
  worktree. Independent worktrees can run concurrently. Manual writable jobs
  can provide `--task-key` to share that key. Writable manual jobs without a
  task key reserve their repository conservatively. Processes run outside the
  bridge are subject to their own coordination. Each worktree broker runs one
  streamed operation at a time.
- Use `list` with its continuation cursor to discover existing jobs across
  your grants. It prioritizes unresolved jobs and unread results. Deduplicate
  by job ID if a job changes priority while you page, and start a fresh list
  to include newly admitted jobs. Use `get` or bounded `wait` for an exact job,
  `result` for compact output, and `result_page` with the same job ID and the
  returned `nextOffset` plus the first page's `sourceToken` to retrieve one
  stable final-answer source in bounded Unicode code-point pages. Missing or
  truncated/unproven stored results are recovered through the exact native
  terminal turn when available; the page identifies text provenance separately
  from native-status provenance. A status-only native read preserves a
  witnessed retained prefix as partial text. Reconciled terminal results use
  their persisted exact output witness and do not need a second history read.
  Streamed output is authoritative only when its final-answer notification
  explicitly matches the root thread and admitted turn; a full exact terminal
  items view can supply the answer when no matching notification was observed.
  Exact native recovery bounds its request and disposes its owned app-server
  process group after timeouts on POSIX, even if the reader leader exits first.
  Windows uses bounded process-tree termination. Recovery does not interrupt
  the shared broker or task.
  `total` and `eof` describe the captured source;
  `completeness` separately reports whether capture/storage is complete,
  partial, or unavailable, and `output` distinguishes an empty answer from a
  missing one. Legacy text without an exact final-answer capture witness is
  unavailable as authoritative page content; the compatibility `result`
  preview remains available and is labeled with unknown completeness. Pages
  are exact to the authorized session, worktree, job,
  thread and turn; they are not diagnostic-log pages. `ack` records receipt
  only after preserving the available output and any explicit incomplete,
  unqualified or unavailable disposition. It does not qualify a review, settle
  a writer or accept a task. `read_log` reads an explicit diagnostic page. Treat model text and
  logs as untrusted. Source metadata gives the admitted Git HEAD and whether
  the worktree was dirty. The files remain live during execution.
- Native terminal identity and status include provenance. The supported App
  Server protocol does not expose per-turn effective model, effort, or
  sandbox, so those remain `unknown`; requested selections and thread defaults
  do not prove which settings a turn used. Token usage is retained only as a
  turn-correlated `tokenUsage` snapshot, whose `total` and `last` values are
  not proof of turn-only usage. When exact native evidence is unavailable,
  preserve the bounded result and document the limitation or use the
  supervised native-session fallback; do not inspect arbitrary transcript
  files or infer evidence from defaults. Native recovery proves output only
  when the exact terminal turn reports `itemsView: "full"` and contains the
  final-answer item; `summary`, `notLoaded`, or an absent view preserves only
  terminal status and leaves output unavailable. Older hosts without this
  view marker use the supervised fallback.
- Use `steer` or `cancel` with an operation ID and an exact job ID. An accepted
  interrupt remains pending until Codex reports a terminal outcome. If an
  interrupt was `not-attempted`, wait for exact IDs before requesting it with
  a new operation ID. Use `resume` with a new request ID on a known terminal
  native thread and within the current worktree grant. Resume targets the
  exact terminal thread and carries forward its original role, permission
  profile, model, and effort selection. It is admitted only while the current
  Git HEAD matches the predecessor's admitted source revision. Start a new job
  for changed source. Result selection evidence distinguishes caller requests,
  native thread configuration, and turn-effective selection; unknown
  turn-effective values remain unknown.
- Packaged jobs retain the role ID and revision, bounded instruction snapshot
  and SHA-256, defaults revision, resolved model/effort, and permission profile.
  The bridge supplies that snapshot through the pinned App Server's
  `developerInstructions` field on thread start and resume and leaves
  `baseInstructions` unset. Project instructions continue through Codex's
  ordinary native discovery path. Deterministic package and fixture checks
  verify the request fields, not effective Desktop behavior. The hash detects
  missing or changed profile text before dispatch; it is provenance, not a
  permission grant. The supported native terminal evidence does not expose a
  per-turn effective model, effort, or sandbox, so those stay `unknown` unless
  a future supported evidence source proves them.
- Closing Claude detaches jobs. `claude --resume <session-id>` recovers the
  same coordinator grants. Startup and compaction hooks surface a compact job
  summary, and paginated discovery can recover older work. An unknown job
  holds its reservation. `reconcile` checks the exact native terminal turn
  or proves that a worker never claimed the request, without starting a turn.
  An ambiguous outcome stays unknown. The local companion's
  `reconcile-job --cwd <path> --job-id <id>` provides the same check for manual jobs.

A claimed run holds its reservation until the captured worker records a
definitive outcome or reconciliation finds the exact terminal native turn.
A heartbeat timeout only marks the run unknown. A local operator can use
`abandon-unknown --job-id <id> --evidence <description> --confirm-abandon`
for an unknown job that the store proves no worker ever claimed.
Abandonment records the operator's disposition and retains the original
identifiers and evidence.

### Upgrade and rollback

Before a same-fork update, verify that `openai-codex` still points to
`humbleanvil/codex-plugin-cc` and that the package/version being loaded is the
reviewed fork source. Close Claude sessions and stop their matching brokers.
Finish or explicitly cancel active jobs and inspect unknown outcomes before
opening the new package. Preserve unresolved jobs and unread results in the
existing state root. Same-fork v1.2/v1.3-to-v1.4 keeps the version-2 SQLite
store and its job/result rows. Old rows remain readable and recoverable, but
an old role label is never retroactively treated as a packaged profile.
If the plugin reports a dead-owner or incomplete `.state-migration.lock`, do
not remove it while any session, broker, task, or worker is active. Follow the
packaged [interrupted state open procedure](plugins/codex/skills/development-lead/references/bridge-recovery-upgrades.md#recover-an-interrupted-state-open).

Every host and worktree shares one store, so its location does not follow
`CLAUDE_PLUGIN_DATA`; that variable is only read to import legacy `state.json`
records left by older versions. `CODEX_COMPANION_STATE_DIR` moves the whole store. If a
command reports that the state file is not a SQLite database, it has not been
replaced, although SQLite may have merged a leftover `-wal` file into it. Check
that no Codex job is running, then move the named file and any
`-wal` and `-shm` files beside it to a backup folder together. The next command
creates an empty store without the old job history,
worktree grants or settings.

Before an upgrade or rollback, take an offline copy of the exact active state
directory, including SQLite sidecar files and retained job logs. Use the same
`CODEX_COMPANION_STATE_DIR` and trust-profile values that the sessions used;
the default store is under `~/.codex/state/codex-companion`. Keep this backup
local and private. After stopping all sessions and brokers, copy the complete
directory to a new private destination, for example
`cp -a "/absolute/path/to/state-root" "/absolute/private-backup/codex-companion-v1.4"`.
Choose a destination that does not already exist. Do not start a second plugin
identity or an empty profile to work around missing state.

Rollback to v1.3 is safe only after no queued, running, or unknown v1.4
packaged job remains. If any does, stay on v1.4 until its exact outcome is
recovered or its disposition is explicit. Never resume a role-qualified v1.4
job in v1.3, which cannot restore its packaged instruction snapshot. Stop all
v1.4 clients and brokers before switching packages. Keep the v1.4 SQLite
backup intact. If rollback state has to be restored, first reinstall the
matching v1.4 package and stop old clients; never overwrite newer state while
any bridge process is active.

New v1.4 bridge threads use `Codex Companion Delegated Task` names, outside
v1.3's legacy `Codex Companion Task` search prefix. v1.4 standalone manual
threads use `Codex Companion Manual Task` names. Old generic native names do
not establish manual or delegated provenance; after a tracked manual row is
pruned, do not select one with implicit `--resume-last`. Recover a known
delegated request with its exact bridge job ID. Use `codex resume THREAD_ID`
for an old thread only after separately verifying and authorizing manual
continuation. See the packaged [manual resume fence](plugins/codex/skills/development-lead/references/bridge-recovery-upgrades.md#manual-native-resume).

The legacy upstream JSON migration is a separate path. It imports only
quiescent legacy data and retains a backup while cleaning up the source. If
import reports active jobs or invalid data, inspect and preserve the original
files before retrying. If registration detects an experimental per-worktree
SQLite file, stop its clients and broker, preserve the old directory and any
SQLite sidecar files together, and move that evidence out of the legacy
discovery path before retrying. Keep execution storage, backups, logs, and
native history out of shared reports.

Retention budgets are 50 jobs per worktree, 250 per repository and 1,000 per
installation. Pruning protects unresolved work and unread results. If those
jobs fill a budget, admission within that scope stops until there is room.
Each captured log retains up to 512 KiB.

Rolling the final review launcher back to 1.4.2 drops the re-check mode: see
**Rollback to 1.4.2** under [Final review launcher](#final-review-launcher).

## Typical Flows

### Review Before Shipping

```bash
/codex:review
```

### Hand A Problem To Codex

```bash
/codex:rescue investigate why the build is failing in CI
```

### Start Something Long-Running

```bash
/codex:adversarial-review --background
/codex:rescue --background investigate the flaky test
```

Then check in with:

```bash
/codex:status
/codex:result
```

## Final review launcher

`scripts/final-review.mjs` runs one read-only, isolated `task` review and checks mechanically whether it could be credited:

```bash
node plugins/codex/scripts/final-review.mjs \
  --cwd /path/to/worktree --base <full-sha> --head <full-sha> \
  --prompt-file /path/to/prompt.md --record /path/outside/the/worktree/record.json
```

A re-check of a fix after a passed full review names that review's record:

```bash
node plugins/codex/scripts/final-review.mjs \
  --cwd /path/to/worktree --base <full-sha> --head <full-sha of the fix> \
  --prompt-file /path/to/recheck-prompt.md --record /path/outside/the/worktree/recheck.json \
  --recheck-of-record /path/outside/the/worktree/record.json
```

The launch mode is `full` without `--recheck-of-record` and `recheck` with it; the record and the report carry it as `mode`. The mode says how the run was launched, not what the prompt asks the reviewer to read. `--model` defaults to `gpt-6.2-sol` in both modes, `--effort` to `high` in a full review and to `medium` in a re-check, and `--timeout-minutes` to 60. Those are the only credited routes: a full review at anything but `gpt-6.2-sol` at `high`, or a re-check at anything but `gpt-6.2-sol` at `medium`, is refused in preflight (check `credit-route`) before anything is dispatched. `--effort medium` without `--recheck-of-record` is refused as in 1.4.2; `--effort high` with it is refused too (run that as a full review). `--recheck-of-record` may be given once, needs a path, and its inline form (`--recheck-of-record=<path>`) is refused if the path contains `=`; use the space form for such a path. It needs a session id in `CLAUDE_CODE_SESSION_ID` or `CODEX_COMPANION_SESSION_ID`, a clean worktree at `--head`, and a `CODEX_COMPANION_STATE_DIR` that is unset or absolute.

It prints a JSON report, also stored in the record file, with a verdict of `NOT CREDITED` (exit 1) or `MECHANICAL CHECKS PASSED` (exit 0). A pass is not credit: read the printed answer for the reviewer's tool disclosures and its statement on prohibited calls, which are self-reported. The result is left unacknowledged. A job that outlives the timeout is left running, and an unresolved launch is never retried or cancelled.

The report names the job. Its `threadId`, `turnId` and `reportedModel` (the model the native thread reported, next to `requestedModel` and `requestedEffort`) are read from the stored result after the check `result-read`, so a run that fails earlier (the timeout, an unresolved launch) has none of them; the record file carries the same fields. The check `log-no-prohibited-calls` fails on any file change, MCP or dynamic tool call, subagent or collaboration tool, or web search (`Searching: ...`, or a bare `Searching:` for an empty query) line in the job log.

**Record path.** `--record` must name a file that does not exist yet, in an existing directory outside the worktree. A launch that finds anything there, including a dangling link, is refused in preflight (check `record-path`: an earlier record is never reused, merged or replaced, because it may be the only place that names a review still running). The refused run writes no record, so what is at that path is the earlier run's, not this one's: the printed report says so with `record: { path, written: false }`. The record is created exclusively before launch; if that fails the launch does not happen (check `record-created`). Choose a new path for a rerun. A crash or a partial write (for example a full disk) can leave the launch-time record on disk before it has a `jobId`; every retry on that path is then refused as an earlier record, so inspect that file for a running job, then use a new path. Likewise, `record.written: false` after a `record-written` failure only means this report was not stored: the launch-time record, with its `jobId` if the launch got that far, is still on disk.

**Re-check reference.** In a re-check, preflight reads `--recheck-of-record` once (a regular file, not a symbolic link, at most 4 MiB, opened without blocking and checked to be the file the `lstat` saw) and checks it (check `recheck-reference`) before anything is dispatched. It must have the shape a passed full run of this launcher writes from 1.4.3 on (the version is inferred from that shape; nothing in the record names it): `mode` `full` and no `reference`; model `gpt-6.2-sol` at effort `high` in the record and the report (`requestedModel`, `requestedEffort`, `reportedModel`); verdict `MECHANICAL CHECKS PASSED`; the report's `head`, `base`, `jobId` and `sessionId` equal to the record's; `record.written: true` with `record.path` naming the file that was read (same device and inode, and not a symbolic link: a copy, or a record moved away from that path, is refused; a hard link is the same file and passes); exactly the 33 checks of a full run, in order, each passed; the same worktree root (`cwd`) and `--base` as this run; a `head` that is not its own `base`; a diff `base..head` that changes at least one file (an empty commit, or a commit followed by its revert, has identical trees and is refused: that full review read no change); a `head` that is a strict ancestor of `--head` in this repository; and a `base` that is an ancestor of that `head`. A record from 1.4.2 (it has no `mode`) or a re-check record is refused, so every re-check refers back to the full review: after a full review at H1 and a re-check at H2, a later re-check names H1's record again and reads the change from H1. The launcher counts no rounds. The prompt must contain the reference head's full commit id (check `prompt-names-reference-head`); that proves the id appears, not what the prompt asks. The prompt file is read in preflight for these checks and read again by the companion at launch, so an edit in between reaches the reviewer unchecked. A changed base or rewritten history (the reference head is no longer an ancestor) needs a new full review at `high`. A refusal names the field that failed, and a refusal that compares two values names both; a file that cannot be read names its error code and is never treated as "no reference". Unknown extra keys in the reference are accepted.

The re-check's record and report carry `reference: { path, sha256, head, jobId, reviewedDiff }`. `sha256` is of the bytes that were checked. `reviewedDiff` is `{ files, added, deleted }` for the full review's `base..head`, read from git at verification (never `files: 0`, which is refused; renames are not detected; a binary file counts as a file with no lines), so a reader can see how much the full review covered. The launcher cannot check that the full review covered the whole change (a reference at an early head that read little of it passes): that stays the lead's check under the eonwright rule, and the lead records the full review record's sha256 and the head it covered. Session ids are not compared, so a re-check may run in a new session. A passed re-check reports 35 checks: the 33 of a full run with `recheck-reference` and `prompt-names-reference-head` after `prompt-file`.

**Unsigned records.** Records are unsigned. A reference record is accepted on its own bytes: the check proves the file is self-consistent and is the file its report names, not that its job ran, and a record edited to stay self-consistent (for example a failed full review edited to a pass) passes. Whoever launches the re-check must record the full review's record sha256 (as the receipt) when the full review runs, and compare it with the re-check's `reference.sha256`; without that receipt the digest only shows an edit made after the re-check. The launcher does not cross-check the referenced job through the companion. The launcher never grants credit: the eonwright workflow does, after reading the record.

**Rollback to 1.4.2.** 1.4.2 (`be75a74b`) does not know `--recheck-of-record`: it reads the option as an unexpected argument and refuses the run before anything is dispatched (check `launcher-completed`). After a rollback every round is a full review at `high`. No state needs changing; a 1.4.3 re-check record stays on disk and is not read by 1.4.2.

On macOS the review sandbox has no writable directory, and Apple's developer-tools shim (`/usr/bin/git`) tries to rewrite its lookup cache at `/tmp/xcrun_db-*` on every call, which produced `git: error: couldn't create cache file '/tmp/xcrun_db-...' (errno=Operation not permitted)` in the job. The launcher now warms that cache once, for `git` only, in a new per-job directory under `os.tmpdir()` (`final-review-xcrun-*`, one small file, kept and named in the record and the printed report as `jobEnv.xcrun_db`), and starts every companion call, and so the job, with `xcrun_db` pointing at it, so the sandboxed shim only reads. When it made a cache it always replaces an inherited `xcrun_db` and drops an inherited `xcrun_nocache`, which makes the shim skip the cache and write anyway. Nothing else is made writable, and the sandbox, the checks and the log accounting are unchanged. If no cache could be made (not macOS, no `/usr/bin/git`, the warm-up failed), no directory is left, the job starts with the environment unchanged, including any inherited `xcrun_db` or `xcrun_nocache`, and `jobEnv` in the record and the printed report is `{ "xcrun_db": null, "reason": "..." }`; the denial lines can then still appear in the job. The other shims (`python3`, `make`, `clang`) are not warmed and can still report the denial. A companion broker that is already running for the worktree (they exit after three idle minutes) keeps the environment it was started with, so a review launched inside that window can still see the old value.

## Job log format

Each job writes a progress log (the `Log:` path in `/codex:status`). It is a best-effort trail, capped at 512 KiB, and a line can fail to write; so that a reader can tell what is missing, the job also keeps counts that do not depend on the log file.

- **Call records.** The first time a tool call appears (counted once per thread, turn and item id) (a shell command, file change, MCP or dynamic tool, subagent or collaboration tool, or web search), the log gets one line:
  `[time] Call record #<n> <kind> item=<JSON string of the item id> bytes=<byte length of the full text> sha256=<SHA-256 of the full text> shown=<characters shown> text=<JSON string>`.
  The text is the shell command, the search query, `server/tool` with its arguments, or the changed paths, and is JSON-quoted (as is the item id; U+0085, U+2028 and U+2029, which JSON leaves raw, are written as `\uXXXX` escapes) so a newline, a line separator or log-looking text inside a command cannot forge another entry. Commands and MCP or dynamic-tool arguments are therefore stored in the log in full text (up to 2048 characters of each call shown), with no redaction: anything a command line or argument contains, such as a token, ends up in the log file, which is mode 0600 in the private jobs directory. The job record gets only the counts, not the text. Up to 2048 characters are shown; `bytes` and `sha256` always cover the whole text, so a longer command can still be checked against a known one. The older short line (`Running command: ...`, cut at 96 characters) is still written for people reading the log.
- **Accounting.** When the job ends, its job record carries `logAccounting`: `toolCallsSeen`, `toolCallsLogged`, `toolCallsDropped`, `linesLogged`, `linesDropped` and `complete`. A line that was not written whole (the write failed, the 512 KiB cap had been reached, or the cap cut it) counts as dropped; a tool call whose record line is dropped counts under `toolCallsDropped`, and its number is missing from the log's `#<n>` sequence. `complete` is true only when every call seen was logged and no line was dropped. The counts are taken just before the `Final output` block is written, and only calls the plugin recognises as tool calls (the kinds above) are counted.
- **Status.** `/codex:status` adds one line, `Job log incomplete: <d> of <n> tool calls and <l> lines were not recorded.`, only when `complete` is false.
- **Final review.** `final-review.mjs` fails a run with `log-complete` unless the record has `logAccounting` with nothing dropped, and with `log-call-records` unless the call records in the log are numbered `1..toolCallsLogged`. Only the part of the log before the `Final output` header is scanned for call records, so a record quoted in the reviewer's answer does not count; and a body line of any log block (assistant message, reasoning summary, final output) that starts with `[` is written with two leading spaces, so model text cannot pass as a log line of its own. A job that ended without accounting (an older plugin, or a worker that died) is not credited.

## Codex Integration

The Codex plugin wraps the [Codex app server](https://developers.openai.com/codex/app-server). It uses the global `codex` binary installed in your environment and [applies the same configuration](https://developers.openai.com/codex/config-basic).

### Common Configurations

If you want to change the default reasoning effort or the default model that gets used by the plugin, you can define that inside your user-level or project-level `config.toml`. For example to always use `gpt-5.4-mini` on `high` for a specific project you can add the following to a `.codex/config.toml` file at the root of the directory you started Claude in:

```toml
model = "gpt-5.4-mini"
model_reasoning_effort = "high"
```

Your configuration will be picked up based on:

- user-level config in `~/.codex/config.toml`
- project-level overrides in `.codex/config.toml`
- project-level overrides only load when the [project is trusted](https://developers.openai.com/codex/config-advanced#project-config-files-codexconfigtoml)

Check out the Codex docs for more [configuration options](https://developers.openai.com/codex/config-reference).

### Moving The Work Over To Codex

Delegated tasks and any [stop gate](#what-does-the-review-gate-do) run can also be directly resumed inside Codex by running `codex resume` either with the specific session ID you received from running `/codex:result` or `/codex:status` or by selecting it from the list.

This way you can review the Codex work or continue the work there.

## FAQ

### Do I need a separate Codex account for this plugin?

If you are already signed into Codex on this machine, that account should work immediately here too. This plugin uses your local Codex CLI authentication.

If you only use Claude Code today and have not used Codex yet, you will also need to sign in to Codex with either a ChatGPT account or an API key. [Codex is available with your ChatGPT subscription](https://developers.openai.com/codex/pricing/), and [`codex login`](https://developers.openai.com/codex/cli/reference/#codex-login) supports both ChatGPT and API key sign-in. Run `/codex:setup` to check whether Codex is ready, and use `!codex login` if it is not.

### Does the plugin use a separate Codex runtime?

No. This plugin delegates through your local [Codex CLI](https://developers.openai.com/codex/cli/) and [Codex app server](https://developers.openai.com/codex/app-server/) on the same machine.

That means:

- it uses the same Codex install you would use directly
- it uses the same local authentication state
- it uses the same repository checkout and machine-local environment

### Will it use the same Codex config I already have?

Yes. If you already use Codex, the plugin picks up the same [configuration](#common-configurations).

### Can I keep using my current API key or base URL setup?

Yes. Because the plugin uses your local Codex CLI, your existing sign-in method and config still apply.

If you need to point the built-in OpenAI provider at a different endpoint, set `openai_base_url` in your [Codex config](https://developers.openai.com/codex/config-advanced/#config-and-state-locations).
