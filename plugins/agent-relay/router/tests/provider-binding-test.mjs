import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveDelegation } from "../src/config.mjs";
const base = realpathSync.native(mkdtempSync(join(tmpdir(), "relay-provider-binding-")));
const root = join(base, "project"), policy = join(base, "policy"), path = join(policy, "config.json");
mkdirSync(root); mkdirSync(policy, { mode: 0o700 });
const codex = { id: "engineer", target: "codex", role: "Engineer", can_write: true, model: "gpt-6.2-astra", auth_method: "chatgpt" };
function load(agent) {
  writeFileSync(path, JSON.stringify({ version: 2, projects: [{ id: "fixture", root, agents: [agent] }] }), { mode: 0o600 });
  return loadConfig(path);
}
try {
  for (const invalid of [{ ...codex, auth_method: "claude.ai" }, { ...codex, model: "other-provider" }]) assert.throws(() => load(invalid));
  const bound = resolveDelegation(load(codex), "codex", { project_id: "fixture", agent_id: "engineer" });
  assert.equal(bound.model, "gpt-6.2-astra"); assert.equal(bound.authMethod, "chatgpt");
  assert.equal(resolveDelegation(load({ id: "reviewer", target: "claude", role: "Reviewer", can_write: false }), "claude", { project_id: "fixture", agent_id: "reviewer" }).authMethod, undefined);
  assert.equal(resolveDelegation(load({ id: "reviewer", target: "claude", role: "Reviewer", can_write: false, auth_method: "claude.ai" }), "claude", { project_id: "fixture", agent_id: "reviewer" }).authMethod, "claude.ai");
  const otherRoot = join(base, "other"); mkdirSync(otherRoot);
  const before = { version: 2, cli_paths: { claude: "/bin/true" }, projects: [
    { id: "fixture", root, agents: [{ id: "reviewer", target: "claude", role: "Reviewer", can_write: false }, { id: "engineer", target: "codex", role: "Engineer", can_write: true }] },
    { id: "other", root: otherRoot, agents: [{ id: "engineer", target: "codex", role: "Coordinator", can_write: false }] }
  ] };
  writeFileSync(path, JSON.stringify(before, null, 2), { mode: 0o600 });
  const backup = join(policy, "backup.json"); copyFileSync(path, backup);
  const bindings = [
    ["engineer", "codex", { auth_method: "chatgpt", model: "gpt-6.2-astra" }],
    ["reviewer", "claude", { auth_method: "claude.ai" }]
  ];
  for (const [agentId, target, fields] of bindings) {
    const edited = JSON.parse(readFileSync(backup, "utf8"));
    const project = edited.projects.find(project => project.id === "fixture");
    Object.assign(project.agents.find(agent => agent.id === agentId), fields);
    writeFileSync(path, JSON.stringify(edited, null, 2));

    const resolved = resolveDelegation(loadConfig(path), target, { project_id: "fixture", agent_id: agentId });
    assert.equal(resolved.authMethod, fields.auth_method);
    if (fields.model) assert.equal(resolved.model, fields.model);

    const saved = JSON.parse(readFileSync(path, "utf8"));
    const identity = saved.projects[0].agents.find(agent => agent.id === agentId);
    for (const key of Object.keys(fields)) delete identity[key];
    assert.deepEqual(saved, before, "changing one binding must preserve all unrelated settings and identities");
  }
  copyFileSync(backup, path);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), before, "backup restores the original policy");
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  console.log("PASS explicit provider and model bindings fail closed");
} finally { rmSync(base, { recursive: true, force: true }); }
