---
description: Check whether the local Codex CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--diagnose|--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(node:*), Bash(npm:*), AskUserQuestion
---

If the arguments contain `--diagnose`, run the explicitly read-only diagnostic once:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --diagnose --json $ARGUMENTS
```

For `--diagnose`:
- Do not offer installation, sign-in, review-gate changes, or any other repair.
- Present observed facts, conflicts, UNKNOWN gaps, and manual next steps as reported.
- Explain that it does not inspect installed Claude plugin/marketplace registrations because the pinned listing commands write Claude configuration metadata.
- If a host check is needed, ask the user to run it separately in an isolated or explicitly backed-up Claude configuration and report the result.

Otherwise, run the normal setup check:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json $ARGUMENTS
```

If the result says Codex is unavailable and npm is available:
- Use `AskUserQuestion` exactly once to ask whether Claude should install Codex now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Codex (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @openai/codex
```

- Then rerun the normal setup check using the command above.

If Codex is already installed or npm is unavailable:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user.
- If installation was skipped, present the original setup output.
- If Codex is installed but not authenticated, preserve the guidance to run `!codex login`.
