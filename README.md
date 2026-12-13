# Codex plugin for Claude Code

Use Codex from inside Claude Code for code reviews or to delegate tasks to Codex.

This plugin is for Claude Code users who want an easy way to start using Codex from the workflow
they already have.

<video src="./docs/plugin-demo.webm" controls muted playsinline autoplay></video>

## What You Get

- The `bridge` MCP server for normal direct structured delegation and independent reviews
- `/codex:review` for a normal read-only Codex review
- `/codex:adversarial-review` for a steerable challenge review
- `/codex:rescue`, `/codex:transfer`, `/codex:status`, `/codex:result`, and `/codex:cancel` to delegate work, hand off sessions, and manage background jobs

## Requirements

- **ChatGPT subscription (incl. Free) or OpenAI API key.**
  - Usage will contribute to your Codex usage limits. [Learn more](https://developers.openai.com/codex/pricing).
- **Node.js 22.18 or later** with built-in SQLite. Use an up-to-date Node 22 LTS release.
- **Codex CLI 0.175.0** and **Claude Code 2.1.341** are the protocol and hook compatibility targets for this branch.

## Install

This repository is the Humble Anvil fork. Its bridge release is version 1.2.0.
The OpenAI marketplace is a separate upstream distribution and does not provide
this fork's structured model/effort selection.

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
that tag cannot deliver v1.2.0; use the pinned checkout above until you
deliberately select an updateable fork ref.

For a first-time packaged install, use a published fork ref containing
version 1.2.0. Pin the marketplace checkout to that branch or tag when one is
available:

```bash
/plugin marketplace add humbleanvil/codex-plugin-cc#<published-fork-ref>
/plugin install codex@openai-codex
```

For an existing installation whose verified source is the fork, update the
marketplace and plugin after version 1.2.0 is available from that source:

```bash
# In a Claude Code session:
/plugin marketplace update openai-codex

# In a shell:
claude plugin update codex@openai-codex
```

Start a new Claude Code session after the update to load the new package.

Claude Code gives cached marketplace installs a new copy when the computed
plugin version changes. Version 1.2.0 identifies this bridge update; confirm
the fork has it before running the update. See [Anthropic's version and update
guidance](https://code.claude.com/docs/en/plugins/host-marketplace#release-a-new-version).

After installing, run:

```bash
/codex:setup
```

`/codex:setup` will tell you whether Codex is ready. If Codex is missing and npm is available, it can offer to install Codex for you.

If you prefer to install Codex yourself, use:

```bash
npm install -g @openai/codex
```

If Codex is installed but not logged in yet, run:

```bash
!codex login
```

After install, you should see:

- the slash commands listed below
- the `codex:codex-rescue` subagent in `/agents`

## Normal structured workflow

Use the `bridge` MCP tools for an authorized implementation task or independent
review. After granting the exact worktree from a trusted terminal, call
`start` with the request ID, task key, role, permission profile, focused prompt,
and optional model/effort selection. Use the same job ID with `wait`, `result`,
and `ack`. The [structured delegation guide](#structured-delegation) documents
grants, recovery, permission profiles, and exact resume behavior.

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
It also supports `--wait` and `--background`. Unlike `/codex:review`, it can take extra focus text after the flags.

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

You can also use `/codex:setup` to manage the optional review gate.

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
launch that Claude session with `CODEX_COMPANION_ALLOW_WRITE=1`. The
`reviewer` role requires read-only. Worktree replacement requires a fresh
grant. Different coordinators have independent grants even under the same OS
account. These scopes organize bridge access within one user account. OS
permissions and Codex's native sandbox govern access outside the bridge.

### Delegate and recover

- Use `worktrees` to discover granted worktrees. Use `start` with the exact
  root, a stable request ID, a task key, a role, the permission profile and
  a focused prompt. Optional `model` and `effort` selections accept the same
  native values as the companion CLI; `spark` normalizes to
  `gpt-5.3-codex-spark`, and effort is case-normalized from `none`, `minimal`,
  `low`, `medium`, `high`, or `xhigh`. Retry a lost reply using identical
  arguments and request ID. Omitted selections keep the native defaults and
  the v1.1 request identity.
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

Close old sessions, finish or explicitly cancel old background jobs, and stop
old brokers before opening the new plugin. The bridge imports quiescent
upstream JSON into the registered worktree's rows and keeps a local backup.
If cleanup is interrupted after the import commits, the next access verifies
the surviving source files against the committed backup and resumes cleanup.
Keep any changed or newly discovered files for manual inspection.
An isolated profile searches its own legacy layout. To import from a separate
legacy location into that profile, explicitly set `CODEX_COMPANION_LEGACY_STATE_DIR`
to the old state root during registration.
If import reports active jobs or invalid legacy data, inspect the original
files before retrying. If registration detects an experimental per-worktree
SQLite file, stop its clients and broker, preserve the old directory and any
SQLite sidecar files together, and move that evidence out of the legacy
discovery path before retrying. The bridge leaves the candidate files intact.
Keep execution storage, backups, logs and native history out of shared reports.

Retention budgets are 50 jobs per worktree, 250 per repository and 1,000 per
installation. Pruning protects unresolved work and unread results. If those
jobs fill a budget, admission within that scope stops until there is room.
Each captured log retains up to 512 KiB. To roll back, first finish or cancel bridge jobs, close
clients and preserve current results and IDs. Restore the backed-up upstream
JSON for the relevant worktrees before switching to the old plugin. SQLite
results created after cutover and native thread histories remain separate.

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
