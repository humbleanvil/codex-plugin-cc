import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { roleRegistry } from "./role-profiles.mjs";
import { inspectSessionIdentity } from "./session-identity.mjs";
import { resolveStateDir } from "./state-paths.mjs";

const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PACKAGE_MANIFEST = path.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json");
const MAX_METADATA_BYTES = 64 * 1024;
const EXPECTED_CLAUDE_VERSION = "2.1.341";
const EXPECTED_CODEX_VERSION = roleRegistry.codexCliVersion;
const PROJECT_METADATA = [
  { id: "claude-settings", relativePath: ".claude/settings.json", kind: "claude-settings" },
  { id: "claude-local-settings", relativePath: ".claude/settings.local.json", kind: "claude-settings" },
  { id: "mcp-servers", relativePath: ".mcp.json", kind: "mcp-json" },
  { id: "codex-config", relativePath: ".codex/config.toml", kind: "codex-toml" }
];

function safeVersion(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 3000,
    maxBuffer: 64 * 1024,
    windowsHide: true
  });
  if (result.error?.code === "ENOENT") return { status: "missing", version: null };
  if (result.error || result.status !== 0) return { status: "unknown", version: null };
  const output = String(result.stdout ?? "").trim().split(/\r?\n/, 1)[0]?.slice(0, 128) ?? "";
  const version = output.match(/^(?:codex-cli\s+)?v?([0-9]+\.[0-9]+\.[0-9]+)(?:\s+\(Claude Code\))?$/i)?.[1] ?? null;
  return version ? { status: "observed", version } : { status: "unknown", version: null };
}

function safeHelp(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 3000,
    maxBuffer: 64 * 1024,
    windowsHide: true
  });
  if (result.error?.code === "ENOENT") return "missing";
  if (result.error || result.status !== 0) return "unknown";
  return "observed";
}

function inspectProjectFile(root, entry) {
  const result = (status, metadata = {}) => ({ id: entry.id, kind: entry.kind, status, ...metadata });
  const candidate = path.join(root, entry.relativePath);
  let realPath;
  let stat;
  try {
    realPath = fs.realpathSync(candidate);
    stat = fs.lstatSync(candidate);
  } catch (error) {
    if (error?.code === "ENOENT") return result("missing");
    return result("unknown");
  }
  if (stat.isSymbolicLink() || !stat.isFile() || !isWithin(root, realPath) || stat.size > MAX_METADATA_BYTES) {
    return result("unsupported");
  }
  try {
    const text = fs.readFileSync(realPath, "utf8");
    if (entry.kind === "codex-toml") {
      const summary = summarizeCodexConfig(text);
      return summary ? result("observed", summary) : result("unsupported");
    }
    const parsed = JSON.parse(text);
    const summary = summarizeJsonConfig(parsed, entry.kind);
    return summary ? result("observed", summary) : result("unsupported");
  } catch {
    return result("unsupported");
  }
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function summarizeJsonConfig(config, kind) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  const pluginEntries = [];
  const marketplaceEntries = [];
  const bridgeEntries = [];
  if (kind === "claude-settings") {
    const enabled = config.enabledPlugins;
    if (enabled && typeof enabled === "object" && !Array.isArray(enabled)) {
      for (const [name, value] of Object.entries(enabled)) {
        if (typeof value === "boolean" && /(^|[@:/])codex(?:$|[@:/-])/i.test(name)) pluginEntries.push(name.slice(0, 100));
      }
    }
    const marketplaces = config.extraKnownMarketplaces;
    if (marketplaces && typeof marketplaces === "object" && !Array.isArray(marketplaces)) {
      for (const name of Object.keys(marketplaces)) {
        if (/codex/i.test(name)) marketplaceEntries.push(name.slice(0, 100));
      }
    }
  }
  const servers = config.mcpServers;
  if (servers && typeof servers === "object" && !Array.isArray(servers)) {
    for (const name of Object.keys(servers)) {
      if (/^(bridge|codex(?:-bridge)?)$/i.test(name)) bridgeEntries.push(name.slice(0, 100));
    }
  }
  return { pluginEntries, marketplaceEntries, bridgeEntries };
}

function summarizeCodexConfig(text) {
  const bridgeEntries = [];
  let section = null;
  let model = null;
  let effort = null;
  const seenFields = new Set();
  const seenTables = new Set();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const table = trimmed.match(/^\[\s*([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\s*\]\s*(?:#.*)?$/);
    if (table) {
      section = table[1];
      const mcp = section.match(/^mcp_servers\.([A-Za-z0-9_-]+)$/i);
      if (section !== "mcp_servers" && !mcp) return null;
      if (seenTables.has(section)) return null;
      seenTables.add(section);
      if (mcp && /^(bridge|codex(?:-bridge)?)$/i.test(mcp[1])) bridgeEntries.push(mcp[1]);
      continue;
    }
    if (trimmed.startsWith("[")) return null;
    const assignment = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!assignment) return null;
    const [, key, value] = assignment;
    if (section === null && (key === "model" || key === "model_reasoning_effort")) {
      if (seenFields.has(key)) return null;
      seenFields.add(key);
      const scalar = value.match(/^(?:"([A-Za-z0-9._:-]{1,128})"|'([A-Za-z0-9._:-]{1,128})')(?:\s+#.*)?$/);
      if (!scalar) return null;
      const configured = scalar[1] ?? scalar[2];
      if (key === "model") model = configured;
      else effort = configured;
      continue;
    }
    if (!isSimpleTomlScalar(value)) return null;
  }
  return { bridgeEntries, configuredModel: model, configuredEffort: effort };
}

function isSimpleTomlScalar(value) {
  return /^(?:"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|true|false|-?[0-9]+(?:\.[0-9]+)?)(?:\s+#.*)?$/.test(value);
}

function versionCompatibility(observed, expected) {
  if (observed.status === "missing") return "missing";
  if (observed.status !== "observed") return "unknown";
  return observed.version === expected ? "pinned" : "unqualified";
}

function inspectStateLocation(env) {
  const directory = resolveStateDir(undefined, env);
  const file = path.join(directory, "state.sqlite");
  let dirStat;
  try {
    dirStat = fs.lstatSync(directory);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "absent", inspected: "path-only", profileMatch: "unknown", workspaceRegistration: "unknown", sessionOwner: "unknown" };
    return { status: "unknown", inspected: "path-only", profileMatch: "unknown", workspaceRegistration: "unknown", sessionOwner: "unknown" };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { status: "unsupported", inspected: "path-only", profileMatch: "unknown", workspaceRegistration: "unknown", sessionOwner: "unknown" };
  }
  try {
    const fileStat = fs.lstatSync(file);
    const status = fileStat.isFile() && !fileStat.isSymbolicLink() ? "present" : "unsupported";
    return { status, inspected: "path-only", profileMatch: "unknown", workspaceRegistration: "unknown", sessionOwner: "unknown" };
  } catch (error) {
    return { status: error?.code === "ENOENT" ? "absent" : "unknown", inspected: "path-only", profileMatch: "unknown", workspaceRegistration: "unknown", sessionOwner: "unknown" };
  }
}

function selectionCompatibility(model, effort) {
  const supported = Object.hasOwn(roleRegistry.codexModels, model) ? roleRegistry.codexModels[model] : undefined;
  if (!supported) return "unsupported-by-packaged-catalog";
  if (effort && !supported.includes(effort)) return "unsupported-effort-by-packaged-catalog";
  return "compatible-with-packaged-catalog";
}

function packagedSkills() {
  const skillsRoot = path.join(PLUGIN_ROOT, "skills");
  try {
    return fs.readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => {
        if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
        try {
          const skillFile = path.join(skillsRoot, entry.name, "SKILL.md");
          const stat = fs.lstatSync(skillFile);
          return stat.isFile() && !stat.isSymbolicLink();
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export function buildReadOnlySetupDiagnostic(cwd, env = process.env) {
  const root = fs.realpathSync(cwd);
  const claude = safeVersion("claude", ["--version"], root);
  const codex = safeVersion("codex", ["--version"], root);
  const codexAppServer = codex.status === "observed" ? safeHelp("codex", ["app-server", "--help"], root) : "unknown";
  const packageManifest = JSON.parse(fs.readFileSync(PACKAGE_MANIFEST, "utf8"));
  const configuredRoot = env.CLAUDE_PLUGIN_ROOT;
  let loadedRootMatch = "unknown";
  if (configuredRoot) {
    try {
      loadedRootMatch = fs.realpathSync(configuredRoot) === fs.realpathSync(PLUGIN_ROOT) ? "match" : "mismatch";
    } catch {
      loadedRootMatch = "mismatch";
    }
  }

  const projectFiles = PROJECT_METADATA.map((entry) => inspectProjectFile(root, entry));
  const skills = packagedSkills();
  const codexConfig = projectFiles.find((entry) => entry.id === "codex-config");
  const sessionIdentity = inspectSessionIdentity(env);
  const claudeCompatibility = versionCompatibility(claude, EXPECTED_CLAUDE_VERSION);
  const codexCompatibility = versionCompatibility(codex, EXPECTED_CODEX_VERSION);
  const rawModel = codexConfig?.configuredModel;
  const rawEffort = codexConfig?.configuredEffort;
  const modelSelection = rawModel
    ? {
        source: "project-codex-config",
        configured: {
          model: Object.hasOwn(roleRegistry.codexModels, rawModel) ? rawModel : "unsupported-configured-value",
          effort: Object.values(roleRegistry.codexModels).some((efforts) => efforts.includes(rawEffort)) ? rawEffort : rawEffort ? "unsupported-configured-value" : null
        },
        compatibility: selectionCompatibility(rawModel, rawEffort),
        effective: "unknown"
      }
    : { source: "not-observed", configured: null, compatibility: "unknown", effective: "unknown" };

  const conflicts = [];
  if (loadedRootMatch === "mismatch") conflicts.push("loaded-plugin-root-mismatch");
  if (sessionIdentity.status === "mismatch") conflicts.push("session-environment-mismatch");
  if (claudeCompatibility === "unqualified") conflicts.push("claude-version-unqualified");
  if (codexCompatibility === "unqualified") conflicts.push("codex-version-unqualified");
  if (codexAppServer === "missing") conflicts.push("codex-app-server-unavailable");
  if (codexAppServer === "unknown") conflicts.push("codex-app-server-compatibility-unknown");
  if (modelSelection.compatibility.startsWith("unsupported")) conflicts.push("project-model-selection-incompatible");
  const incomplete = claudeCompatibility === "unknown" || codexCompatibility === "unknown" || codexAppServer === "unknown" ||
    projectFiles.some((entry) => entry.status === "unsupported" || entry.status === "unknown") ||
    modelSelection.effective === "unknown";
  const actions = [];
  if (conflicts.length) actions.push("Resolve each reported project metadata conflict manually; this command does not change settings.");
  if (claudeCompatibility !== "pinned") actions.push(`Verify Claude Code ${EXPECTED_CLAUDE_VERSION} in a separately supervised host check; do not run plugin-list commands as part of this diagnostic.`);
  if (codexCompatibility !== "pinned" || codexAppServer !== "observed") actions.push(`Verify Codex CLI ${EXPECTED_CODEX_VERSION} and its App Server command in a separately supervised check.`);
  actions.push("For installed registrations, separately run `claude plugin list --json` and `claude plugin marketplace list --json` only in an isolated or explicitly backed-up Claude configuration; on pinned 2.1.341 these commands write `.claude.json` and backups.");
  if (projectFiles.some((entry) => [entry.pluginEntries, entry.marketplaceEntries, entry.bridgeEntries].some((declarations) => declarations?.length > 1))) {
    actions.push("Multiple declarations appear within an individual listed project source; precedence and active registrations are unknown, so inspect those sources manually.");
  }
  if (sessionIdentity.status === "mismatch") actions.push("Align `CLAUDE_CODE_SESSION_ID` and `CODEX_COMPANION_SESSION_ID` or remove the stale value before using session-scoped bridge commands; the diagnostic does not print either ID.");
  if (modelSelection.effective === "unknown") actions.push("Treat effective Codex model, permissions and merged configuration as UNKNOWN; the diagnostic does not start App Server or read user configuration.");
  if (modelSelection.compatibility.startsWith("unsupported")) actions.push("Select a model and effort listed in the packaged catalog or obtain a separately reviewed profile update; no value is substituted.");
  if (projectFiles.some((entry) => entry.status === "unsupported" || entry.status === "unknown")) actions.push("Review unsupported project metadata manually; report output intentionally omits file contents and parser errors.");

  return {
    mode: "read-only-diagnostic",
    status: conflicts.length ? "needs-attention" : incomplete ? "incomplete" : "observed-compatible",
    package: {
      name: packageManifest.name,
      version: packageManifest.version,
      source: "loaded-script-package",
      path: PLUGIN_ROOT,
      loadedRoot: configuredRoot ? loadedRootMatch : "not-provided",
      roleProfiles: Object.keys(roleRegistry.profiles),
      skillNamespace: packageManifest.name,
      skills: skills.map((id) => `${packageManifest.name}:${id}`),
      packageSkillNamespaceDuplicates: skills.length !== new Set(skills).size,
      packageRoleSkillNamespaceConflicts: Object.keys(roleRegistry.profiles).filter((id) => skills.includes(id)),
      profileDefaults: Object.entries(roleRegistry.profiles).map(([id, profile]) => ({
        id,
        model: profile.codex.model,
        effort: profile.codex.effort,
        packageCatalogCompatibility: selectionCompatibility(profile.codex.model, profile.codex.effort)
      })),
      roleNamespaceConflicts: "unknown-host-registrations-not-queried",
      skillNamespaceConflicts: "unknown-host-registrations-not-queried"
    },
    hosts: {
      claude: { ...claude, expectedVersion: EXPECTED_CLAUDE_VERSION, compatibility: claudeCompatibility },
      codex: { ...codex, expectedVersion: EXPECTED_CODEX_VERSION, compatibility: codexCompatibility, appServerHelp: codexAppServer }
    },
    projectMetadata: {
      sources: projectFiles.map((entry) => ({
        id: entry.id,
        status: entry.status,
        pluginDeclarations: entry.pluginEntries?.length ?? (entry.status === "missing" ? 0 : null),
        marketplaceDeclarations: entry.marketplaceEntries?.length ?? (entry.status === "missing" ? 0 : null),
        claudeBridgeDeclarations: entry.kind === "codex-toml" ? 0 : entry.bridgeEntries?.length ?? (entry.status === "missing" ? 0 : null),
        codexBridgeDeclarations: entry.kind === "codex-toml" ? entry.bridgeEntries?.length ?? (entry.status === "missing" ? 0 : null) : 0
      })),
      declarationScope: "per-file-configured-facts-not-effective-registrations",
      modelSelection,
      effectiveConfiguration: "unknown-not-read-from-host"
    },
    nativeRegistrations: {
      status: "unknown-not-queried",
      reason: "The pinned Claude plugin-list commands write Claude configuration metadata, so read-only setup does not invoke them."
    },
    state: {
      location: inspectStateLocation(env),
      trustProfileConfigured: Boolean(env.CODEX_COMPANION_TRUST_PROFILE),
      profileMatch: "unknown-not-read",
      workspaceRegistration: "unknown-not-read",
      sessionOwner: env.CODEX_COMPANION_APP_SERVER_ENDPOINT ? "shared-endpoint-configured-unverified" : "unknown-not-read",
      sessionIdConfigured: sessionIdentity.configured,
      sessionIdentity,
      opened: false
    },
    conflicts,
    nextSteps: [...new Set(actions)]
  };
}
