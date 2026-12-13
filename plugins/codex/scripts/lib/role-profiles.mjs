import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const registryPath = fileURLToPath(new URL("../../roles/registry.json", import.meta.url));
export const roleRegistry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
const pluginVersion = JSON.parse(fs.readFileSync(new URL("../../.claude-plugin/plugin.json", import.meta.url), "utf8")).version;
const ROLE_IDS = new Set(Object.keys(roleRegistry.profiles));
const LEGACY_ROLE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const CODEX_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

function normalizedEffort(value) {
  if (value == null) return undefined;
  const effort = String(value).trim().toLowerCase();
  if (!CODEX_EFFORTS.has(effort)) throw new Error(`Unsupported reasoning effort "${value}".`);
  return effort;
}

export function fingerprintRequest(input) {
  return {
    cwd: input.worktreeRoot,
    prompt: input.prompt,
    write: input.permissionProfile === "workspace-write",
    resumeThreadId: input.resumeThreadId ?? null,
    delegated: true,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {})
  };
}

function packagedInstructions(profileId, profile) {
  return `Packaged role: ${profileId}\nRole revision: ${profile.revision}\n\n${profile.instructions}\n\n${roleRegistry.sharedInstructions}`;
}

export function resolveDelegatedRole(input) {
  const role = String(input.role ?? "");
  if (input.profile !== undefined) {
    const profileId = String(input.profile);
    const profile = Object.hasOwn(roleRegistry.profiles, profileId) ? roleRegistry.profiles[profileId] : undefined;
    if (!profile) throw new Error(`Unknown packaged role profile "${profileId}".`);
    if (!profile.permissions.includes(input.permissionProfile)) {
      throw new Error(`The ${profileId} role does not allow the ${input.permissionProfile} permission profile.`);
    }
    const model = input.model === undefined ? profile.codex.model : String(input.model).trim();
    const effort = input.effort === undefined ? profile.codex.effort : normalizedEffort(input.effort);
    if (!model) throw new Error("Model selection must not be blank.");
    const supportedEfforts = Object.hasOwn(roleRegistry.codexModels, model) ? roleRegistry.codexModels[model] : undefined;
    if (!supportedEfforts) {
      throw new Error(`Unsupported Codex model "${model}" for the pinned ${roleRegistry.codexCliVersion} profile catalog.`);
    }
    if (effort !== undefined && !supportedEfforts.includes(effort)) {
      throw new Error(`Codex model "${model}" does not support reasoning effort "${effort}" in the pinned ${roleRegistry.codexCliVersion} profile catalog.`);
    }
    const instructions = packagedInstructions(profileId, profile);
    const instructionsSha256 = createHash("sha256").update(instructions).digest("hex");
    const modelSource = input.model === undefined ? "profile-default" : "request";
    const effortSource = input.effort === undefined ? "profile-default" : "request";
    return {
      roleProfile: {
        id: profileId,
        revision: profile.revision,
        instructionsSha256,
        defaultsRevision: roleRegistry.defaultsRevision,
        packageVersion: pluginVersion,
        allowedPermissionProfiles: profile.permissions,
        resolvedModel: model,
        resolvedEffort: effort ?? null
      },
      instructions,
      model,
      effort,
      selection: {
        requested: { model: input.model ?? null, effort: input.effort ?? null },
        resolved: { model, effort: effort ?? null, modelSource, effortSource }
      },
      fingerprintRequest: fingerprintRequest({ ...input, profile: profileId })
    };
  }

  if (!LEGACY_ROLE.test(role)) {
    throw new Error("Legacy role labels must begin with a letter or digit and use letters, digits, dot, underscore, colon or hyphen.");
  }
  if (role === "reviewer" && input.permissionProfile !== "read-only") {
    throw new Error("The reviewer role requires read-only permission.");
  }
  const model = input.model === undefined ? undefined : String(input.model).trim();
  const effort = normalizedEffort(input.effort);
  if (input.model !== undefined && !model) throw new Error("Model selection must not be blank.");
  return {
    roleProfile: null,
    instructions: null,
    model,
    effort,
    selection: null,
    fingerprintRequest: null
  };
}

export function validatePersistedRole(job, request) {
  if (!job?.roleProfile) {
    if (request?.developerInstructions != null) {
      throw new Error("Legacy job contains role instructions without profile provenance.");
    }
    return;
  }
  const profile = job.roleProfile;
  const instructions = request?.developerInstructions;
  if (!ROLE_IDS.has(profile.id) || `profile:${profile.id}` !== job.role ||
      !Array.isArray(profile.allowedPermissionProfiles) || !profile.allowedPermissionProfiles.includes(job.permissionProfile) ||
      typeof profile.revision !== "string" ||
      !/^[a-f0-9]{64}$/.test(profile.instructionsSha256 ?? "") ||
      typeof instructions !== "string" ||
      createHash("sha256").update(instructions).digest("hex") !== profile.instructionsSha256 ||
      request.model !== profile.resolvedModel || (request.effort ?? null) !== profile.resolvedEffort ||
      request.model !== request.selection?.resolved?.model ||
      (request.effort ?? null) !== (request.selection?.resolved?.effort ?? null)) {
    throw new Error("Admitted packaged role provenance is missing or corrupt; refusing native dispatch.");
  }
}

export function generatedClaudeAgent(profileId) {
  const profile = Object.hasOwn(roleRegistry.profiles, profileId) ? roleRegistry.profiles[profileId] : undefined;
  if (!profile) throw new Error(`Unknown packaged role ${profileId}.`);
  return [
    "---",
    `name: ${profileId}`,
    `description: ${profile.description}`,
    `model: ${profile.claude.model}`,
    `effort: ${profile.claude.effort}`,
    `tools: ${profile.claude.tools.join(", ")}`,
    "---",
    "",
    `Packaged role ${profileId} revision ${profile.revision}.`,
    "",
    profile.instructions,
    "",
    roleRegistry.sharedInstructions,
    ""
  ].join("\n");
}

export function roleAgentPath(profileId) {
  return path.join(path.dirname(registryPath), "..", "agents", `${profileId}.md`);
}
