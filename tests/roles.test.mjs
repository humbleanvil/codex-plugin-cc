import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { generatedClaudeAgent, resolveDelegatedRole, roleRegistry, validatePersistedRole } from "../plugins/codex/scripts/lib/role-profiles.mjs";
import { run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("versioned role defaults match generated Claude adapters and pinned Codex catalog", () => {
  const generated = run(process.execPath, ["scripts/build-role-adapters.mjs", "--check"], { cwd: ROOT });
  assert.equal(generated.status, 0, generated.stderr);
  assert.equal(roleRegistry.codexCliVersion, "0.175.0");
  assert.equal(roleRegistry.codexCatalogSource, "codex debug models --bundled");
  for (const [id, profile] of Object.entries(roleRegistry.profiles)) {
    const adapter = fs.readFileSync(path.join(ROOT, "plugins/codex/agents", `${id}.md`), "utf8");
    assert.equal(adapter, generatedClaudeAgent(id));
    assert.match(adapter, /read the exact canonical repository instruction and skill paths supplied with the task/i);
    assert.ok(roleRegistry.codexModels[profile.codex.model]);
    assert.ok(roleRegistry.codexModels[profile.codex.model].includes(profile.codex.effort));
    assert.match(profile.revision, /^\d+\.\d+\.\d+$/);
  }
  assert.equal(roleRegistry.profiles.reviewer.codex.model, "gpt-6.2-sol");
  assert.equal(roleRegistry.profiles.reviewer.codex.effort, "high");
  assert.equal(roleRegistry.profiles.implementer.codex.model, "gpt-6.2-sol");
  assert.equal(roleRegistry.profiles.implementer.codex.effort, "medium");
  assert.equal(roleRegistry.profiles.researcher.codex.model, "gpt-6-luna");
  assert.equal(roleRegistry.profiles.architect.claude.model, "sonnet");
  assert.equal(roleRegistry.profiles.researcher.claude.model, "haiku");
});

test("packaged profile resolution honors explicit supported choices and rejects unsupported ones", () => {
  const common = { profile: "reviewer", permissionProfile: "read-only", worktreeRoot: "/tmp/work", prompt: "Review", taskKey: "review", requestId: "one" };
  const defaulted = resolveDelegatedRole(common);
  assert.equal(defaulted.model, "gpt-6.2-sol");
  assert.equal(defaulted.effort, "high");
  assert.equal(Object.hasOwn(defaulted.fingerprintRequest, "model"), false);
  assert.equal(Object.hasOwn(defaulted.fingerprintRequest, "effort"), false);
  assert.equal(defaulted.selection.resolved.modelSource, "profile-default");
  assert.match(defaulted.instructions, /Claude-loaded instructions and skills do not transfer to Codex/i);
  assert.equal(defaulted.roleProfile.revision, "1.1.0");
  assert.equal(defaulted.fingerprintRequest.profile, "reviewer");
  assert.equal(defaulted.roleProfile.packageVersion, "1.4.1");

  const explicit = resolveDelegatedRole({ ...common, model: "gpt-6.1-sol", effort: "medium" });
  assert.equal(explicit.model, "gpt-6.1-sol");
  assert.equal(explicit.effort, "medium");
  assert.equal(explicit.selection.resolved.modelSource, "request");
  assert.equal(explicit.fingerprintRequest.model, "gpt-6.1-sol");
  assert.equal(explicit.fingerprintRequest.effort, "medium");
  assert.throws(() => resolveDelegatedRole({ ...common, model: "gpt-99-unknown" }), /Unsupported Codex model/);
  for (const model of ["constructor", "toString"]) {
    assert.throws(() => resolveDelegatedRole({ ...common, model }), /Unsupported Codex model/);
  }
  assert.throws(() => resolveDelegatedRole({ ...common, model: "gpt-6-luna", effort: "ultra" }), /does not support reasoning effort/);
  assert.throws(() => resolveDelegatedRole({ ...common, permissionProfile: "workspace-write" }), /does not allow/);
  assert.throws(() => resolveDelegatedRole({ ...common, profile: "missing" }), /Unknown packaged role profile/);
  for (const profile of ["constructor", "toString"]) {
    assert.throws(() => resolveDelegatedRole({ ...common, profile }), /Unknown packaged role profile/);
    assert.throws(() => generatedClaudeAgent(profile), /Unknown packaged role/);
  }

  for (const role of ["reviewer", "architect", "implementer", "arbitrary:old-label"]) {
    const legacy = resolveDelegatedRole({ role, permissionProfile: role === "reviewer" ? "read-only" : "workspace-write" });
    assert.equal(legacy.roleProfile, null, `${role} remains an unqualified legacy label`);
    assert.equal(legacy.fingerprintRequest, null);
  }
});

test("persisted packaged provenance is checked before native dispatch and legacy requests stay unqualified", () => {
  const resolved = resolveDelegatedRole({
    profile: "investigator", permissionProfile: "read-only", worktreeRoot: "/tmp/work", prompt: "Trace", taskKey: "investigate", requestId: "two"
  });
  const job = { role: "profile:investigator", permissionProfile: "read-only", roleProfile: resolved.roleProfile };
  const request = { model: resolved.model, effort: resolved.effort, selection: resolved.selection, developerInstructions: resolved.instructions };
  assert.doesNotThrow(() => validatePersistedRole(job, request));
  assert.throws(() => validatePersistedRole(job, { ...request, developerInstructions: "changed" }), /missing or corrupt/);
  assert.throws(() => validatePersistedRole(job, { ...request, developerInstructions: undefined }), /missing or corrupt/);
  assert.throws(() => validatePersistedRole(job, {
    ...request, model: "gpt-6.2-sol", selection: { ...request.selection, resolved: { ...request.selection.resolved, model: "gpt-6.2-sol" } }
  }), /missing or corrupt/);
  assert.doesNotThrow(() => validatePersistedRole({ role: "old-custom" }, { prompt: "Old request" }));
  assert.throws(() => validatePersistedRole({ role: "old-custom" }, { developerInstructions: "unqualified text" }), /without profile provenance/);
});
