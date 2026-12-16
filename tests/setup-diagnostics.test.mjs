import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { initGitRepo, makeTempDir, run, writeExecutable } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");

function makeDiagnosticFixture({ codexVersion = "0.175.0", claudeVersion = "2.1.341", failCommands = false } = {}) {
  const root = makeTempDir("codex-setup-diagnostic-");
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state-do-not-create");
  const calls = path.join(root, "calls.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  initGitRepo(root);
  writeExecutable(path.join(bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.DIAG_CALLS, "codex " + process.argv.slice(2).join(" ") + "\\n");
if (${JSON.stringify(failCommands)}) { console.error("SECRET_DIAGNOSTIC_TOKEN"); process.exit(1); }
if (process.argv[2] === "--version") console.log("codex-cli ${codexVersion}");
else if (process.argv[2] === "app-server" && process.argv[3] === "--help") console.log("usage");
else { console.error("SECRET_DIAGNOSTIC_TOKEN"); process.exit(1); }
`);
  writeExecutable(path.join(bin, "claude"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.DIAG_CALLS, "claude " + process.argv.slice(2).join(" ") + "\\n");
if (${JSON.stringify(failCommands)}) { console.error("SECRET_DIAGNOSTIC_TOKEN"); process.exit(1); }
if (process.argv[2] === "--version") console.log("${claudeVersion} (Claude Code)");
else { console.error("SECRET_DIAGNOSTIC_TOKEN"); process.exit(1); }
`);
  const env = {
    ...process.env,
    PATH: bin,
    HOME: home,
    CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
    CODEX_COMPANION_STATE_DIR: stateDir,
    DIAG_CALLS: calls
  };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_COMPANION_SESSION_ID;
  return {
    root,
    stateDir,
    calls,
    env
  };
}

function runDiagnostic(fixture, extraArgs = []) {
  return run(process.execPath, [SCRIPT, "setup", "--diagnose", "--json", ...extraArgs], {
    cwd: fixture.root,
    env: fixture.env
  });
}

function cleanupFixture(testContext, fixture) {
  testContext.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
}

test("read-only setup diagnostic reports bounded package and host facts without creating state", (t) => {
  const fixture = makeDiagnosticFixture();
  cleanupFixture(t, fixture);
  const result = runDiagnostic(fixture);

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mode, "read-only-diagnostic");
  assert.equal(report.package.name, "codex");
  assert.equal(report.package.version, "1.4.3");
  assert.equal(report.package.loadedRoot, "match");
  assert.deepEqual(report.package.roleProfiles.sort(), ["architect", "implementer", "investigator", "researcher", "reviewer"]);
  assert.deepEqual(report.package.skills, ["codex:development-lead"]);
  assert.equal(report.package.skillNamespace, "codex");
  assert.deepEqual(report.package.packageRoleSkillNamespaceConflicts, []);
  assert.equal(report.package.skillNamespaceConflicts, "unknown-host-registrations-not-queried");
  assert.equal(report.hosts.claude.compatibility, "pinned");
  assert.equal(report.hosts.codex.compatibility, "pinned");
  assert.equal(report.hosts.codex.appServerHelp, "observed");
  assert.equal(report.nativeRegistrations.status, "unknown-not-queried");
  assert.equal(report.projectMetadata.effectiveConfiguration, "unknown-not-read-from-host");
  assert.equal(report.state.opened, false);
  assert.equal(report.state.location.status, "absent");
  assert.equal(report.state.sessionIdentity.status, "missing");
  assert.equal(fs.existsSync(fixture.stateDir), false);
  assert.deepEqual(fs.readFileSync(fixture.calls, "utf8").trim().split("\n"), [
    "claude --version",
    "codex --version",
    "codex app-server --help"
  ]);
});

test("read-only setup diagnostic identifies project conflicts and incompatible configured model without echoing values", (t) => {
  const fixture = makeDiagnosticFixture();
  cleanupFixture(t, fixture);
  const settingsPath = path.join(fixture.root, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({
    enabledPlugins: { "codex@openai-codex": true, "codex@other-marketplace": true },
    extraKnownMarketplaces: { "openai-codex": {}, "codex-mirror": {} },
    apiKey: "SECRET_DIAGNOSTIC_TOKEN sk-live-PRIVATESECRET"
  }, null, 2));
  fs.writeFileSync(path.join(fixture.root, ".mcp.json"), JSON.stringify({ mcpServers: { bridge: { command: "hidden-value" } } }));
  fs.mkdirSync(path.join(fixture.root, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(fixture.root, ".codex", "config.toml"), 'model = "constructor"\n');
  const before = [settingsPath, path.join(fixture.root, ".mcp.json"), path.join(fixture.root, ".codex", "config.toml")]
    .map((file) => fs.readFileSync(file));

  const result = runDiagnostic(fixture);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "needs-attention");
  assert.equal(report.conflicts.includes("multiple-project-plugin-registrations"), false);
  assert.equal(report.conflicts.includes("multiple-project-marketplace-registrations"), false);
  assert.equal(report.conflicts.includes("multiple-project-bridge-registrations"), false);
  assert.ok(report.conflicts.includes("project-model-selection-incompatible"));
  assert.equal(report.projectMetadata.modelSelection.configured.model, "unsupported-configured-value");
  assert.equal(report.projectMetadata.declarationScope, "per-file-configured-facts-not-effective-registrations");
  const claudeSettings = report.projectMetadata.sources.find((source) => source.id === "claude-settings");
  const claudeMcp = report.projectMetadata.sources.find((source) => source.id === "mcp-servers");
  const codexConfig = report.projectMetadata.sources.find((source) => source.id === "codex-config");
  assert.equal(codexConfig.status, "observed");
  assert.equal(claudeSettings.pluginDeclarations, 2);
  assert.equal(claudeSettings.marketplaceDeclarations, 2);
  assert.equal(claudeMcp.claudeBridgeDeclarations, 1);
  assert.equal(codexConfig.codexBridgeDeclarations, 0);
  assert.equal(report.projectMetadata.modelSelection.effective, "unknown");
  assert.equal(result.stdout.includes("SECRET_DIAGNOSTIC_TOKEN"), false);
  assert.equal(result.stdout.includes("PRIVATESECRET"), false);
  assert.equal(result.stdout.includes("hidden-value"), false);
  assert.deepEqual([settingsPath, path.join(fixture.root, ".mcp.json"), path.join(fixture.root, ".codex", "config.toml")]
    .map((file) => fs.readFileSync(file)), before);
  assert.equal(fs.existsSync(fixture.stateDir), false);
});

test("read-only setup diagnostic marks unsupported host and metadata unknown without leaking raw errors", (t) => {
  const fixture = makeDiagnosticFixture({ codexVersion: "0.174.0", claudeVersion: "2.1.340" });
  cleanupFixture(t, fixture);
  const settingsPath = path.join(fixture.root, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, '{ "token": "SECRET_DIAGNOSTIC_TOKEN" ');
  const result = runDiagnostic(fixture);

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.hosts.claude.compatibility, "unqualified");
  assert.equal(report.hosts.codex.compatibility, "unqualified");
  assert.equal(report.projectMetadata.sources.find((source) => source.id === "claude-settings").status, "unsupported");
  assert.equal(report.conflicts.includes("claude-version-unqualified"), true);
  assert.equal(report.conflicts.includes("codex-version-unqualified"), true);
  assert.equal(report.conflicts.includes("project-metadata-incomplete"), false);
  assert.equal(report.conflicts.includes("project-model-selection-incompatible"), false);
  assert.equal(result.stdout.includes("SECRET_DIAGNOSTIC_TOKEN"), false);

  const failed = makeDiagnosticFixture({ failCommands: true });
  cleanupFixture(t, failed);
  const failedResult = runDiagnostic(failed);
  assert.equal(failedResult.status, 0, failedResult.stderr);
  const failedReport = JSON.parse(failedResult.stdout);
  assert.equal(failedReport.hosts.claude.compatibility, "unknown");
  assert.equal(failedReport.hosts.codex.compatibility, "unknown");
  assert.equal(failedResult.stdout.includes("SECRET_DIAGNOSTIC_TOKEN"), false);
});

test("Codex TOML diagnostic only interprets supported top-level scalar syntax", (t) => {
  const supported = makeDiagnosticFixture();
  cleanupFixture(t, supported);
  fs.mkdirSync(path.join(supported.root, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(supported.root, ".codex", "config.toml"), '# only this exact top-level subset is interpreted\n\nmodel = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"\n');
  const supportedResult = runDiagnostic(supported);
  assert.equal(supportedResult.status, 0, supportedResult.stderr);
  const supportedReport = JSON.parse(supportedResult.stdout);
  assert.equal(supportedReport.projectMetadata.sources.find((source) => source.id === "codex-config").status, "observed");
  assert.deepEqual(supportedReport.projectMetadata.modelSelection.configured, { model: "gpt-6.2-sol", effort: "high" });
  assert.equal(supportedReport.projectMetadata.modelSelection.compatibility, "compatible-with-packaged-catalog");
  assert.equal(supportedReport.conflicts.includes("project-model-selection-incompatible"), false);

  const unsupportedConfigs = [
    '[profiles."unused"]\nmodel = "gpt-99-unused"\n',
    'model = """gpt-99-unused\n"""\n',
    'model = "gpt-99-unused"\nthis is malformed\n',
    'model = "gpt-99-unused"\nx = 01\n',
    'x = "first"\nx = "second"\n',
    'model = "gpt-99-unused"\nmodel = "gpt-6.2-sol"\n',
    'x = "\\q"\n',
    'model = "gpt-99-unused"\r',
    '[mcp_servers.bridge]\ncommand = "codex"\n'
  ];
  for (const [index, toml] of unsupportedConfigs.entries()) {
    const fixture = makeDiagnosticFixture();
    cleanupFixture(t, fixture);
    fs.mkdirSync(path.join(fixture.root, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(fixture.root, ".codex", "config.toml"), toml);
    const result = runDiagnostic(fixture);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.projectMetadata.sources.find((source) => source.id === "codex-config").status, "unsupported", `fixture ${index}`);
    assert.equal(report.projectMetadata.sources.find((source) => source.id === "codex-config").codexBridgeDeclarations, null, `fixture ${index}`);
    assert.equal(report.projectMetadata.modelSelection.source, "not-observed", `fixture ${index}`);
    assert.equal(report.projectMetadata.modelSelection.compatibility, "unknown", `fixture ${index}`);
    assert.equal(report.status, "incomplete", `fixture ${index}`);
    assert.equal(report.conflicts.includes("project-model-selection-incompatible"), false, `fixture ${index}`);
    assert.ok(report.nextSteps.some((step) => /separately supervised host check/i.test(step)), `fixture ${index}`);
  }
});

test("read-only diagnostic refuses simultaneous review-gate mutation flags", (t) => {
  const fixture = makeDiagnosticFixture();
  cleanupFixture(t, fixture);
  const result = runDiagnostic(fixture, ["--enable-review-gate"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot be combined with review-gate changes/i);
  assert.equal(fs.existsSync(fixture.stateDir), false);
});

test("read-only setup diagnostic reports configured state and session metadata without opening or exposing it", (t) => {
  const fixture = makeDiagnosticFixture();
  cleanupFixture(t, fixture);
  fs.mkdirSync(fixture.stateDir, { recursive: true });
  const stateFile = path.join(fixture.stateDir, "state.sqlite");
  fs.writeFileSync(stateFile, "synthetic-state-bytes");
  fixture.env.CODEX_COMPANION_TRUST_PROFILE = "synthetic-private-profile-name";
  fixture.env.CODEX_COMPANION_APP_SERVER_ENDPOINT = "/synthetic/private/socket-path";
  fixture.env.CLAUDE_CODE_SESSION_ID = "synthetic-private-session-id";
  fixture.env.CODEX_COMPANION_SESSION_ID = "synthetic-private-session-id";
  const before = fs.readFileSync(stateFile);

  const result = runDiagnostic(fixture);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.state.location.status, "present");
  assert.equal(report.state.location.inspected, "path-only");
  assert.equal(report.state.profileMatch, "unknown-not-read");
  assert.equal(report.state.workspaceRegistration, "unknown-not-read");
  assert.equal(report.state.sessionOwner, "shared-endpoint-configured-unverified");
  assert.equal(report.state.sessionIdConfigured, true);
  assert.equal(report.state.sessionIdentity.status, "consistent");
  assert.deepEqual(fs.readFileSync(stateFile), before);
  assert.equal(fs.readdirSync(fixture.stateDir).join(","), "state.sqlite");
  assert.equal(result.stdout.includes("synthetic-private-profile-name"), false);
  assert.equal(result.stdout.includes("synthetic/private/socket-path"), false);
  assert.equal(result.stdout.includes("synthetic-private-session-id"), false);
});

test("read-only setup diagnostic detects mismatched native session identity without exposing IDs", (t) => {
  const fixture = makeDiagnosticFixture();
  cleanupFixture(t, fixture);
  fixture.env.CLAUDE_CODE_SESSION_ID = "synthetic-claude-session";
  fixture.env.CODEX_COMPANION_SESSION_ID = "synthetic-stale-session";
  const result = runDiagnostic(fixture);

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.state.sessionIdentity.status, "mismatch");
  assert.equal(report.state.sessionIdentity.source, "CLAUDE_CODE_SESSION_ID");
  assert.ok(report.conflicts.includes("session-environment-mismatch"));
  assert.equal(result.stdout.includes("synthetic-claude-session"), false);
  assert.equal(result.stdout.includes("synthetic-stale-session"), false);
});
