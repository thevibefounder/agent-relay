import { fixtureCli } from "./fixture-cli.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const temporary = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-relay-jobs-test-")));
const project = join(temporary, "project");
const policy = join(temporary, "policy");
const config = join(policy, "config.json");
const fake = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));
const server = process.env.AGENT_RELAY_SERVER ?? fileURLToPath(new URL("../src/server.mjs", import.meta.url));
mkdirSync(project);
mkdirSync(policy, { mode: 0o700 });
writeFileSync(config, JSON.stringify({
  version: 2, projects: [{ id: "workspace", root: project, agents: ["claude", "codex"].map((target) => ({
    id: target, target, role: "collaborator", can_write: true,
    ...(target === "codex" ? { auth_method: "chatgpt", model: "gpt-6.2-astra" } : { auth_method: "claude.ai" })
  })) }]
}), { mode: 0o600 });

const antigravity = { id: "antigravity", target: "antigravity", role: "reviewer", can_write: false, model: "gemini-test" };
const enabled = JSON.parse(readFileSync(config, "utf8"));
enabled.cli_paths = { antigravity: fixtureCli(temporary, fileURLToPath(new URL("./fake-agy.mjs", import.meta.url)), { probe: config + ".probe" }) };
enabled.projects[0].agents.push(antigravity);

const connections = [];
try {
  const defaultClient = await connect("codex", "claude");
  const defaultList = await call(defaultClient, "list_available_agents", {});
  assert.ok(!defaultList.agents.some((agent) => agent.name === "antigravity"));
  const defaultTools = (await defaultClient.listTools()).tools;
  const askSchema = defaultTools.find((tool) => tool.name === "ask_agent").inputSchema;
  assert.ok(!askSchema.properties.agent.enum?.includes("antigravity"));
  assert.equal(askSchema.properties.review_context, undefined);
  writeFileSync(config, JSON.stringify(enabled));
  const claude = await connect("claude", "codex");
  const codex = await connect("codex", "claude");
  const listing = await call(codex, "list_available_agents", {});
  assert.ok(listing.agents.some((agent) => agent.name === "antigravity" && agent.available));
  const request = { agent: "antigravity", task: "Find the regression.", review_context: "synthetic patch" };
  assert.ok((await codex.callTool({ name: "ask_agent", arguments: { ...request, mode: "edit" } })).isError);
  assert.ok((await codex.callTool({ name: "ask_agent", arguments: { agent: "antigravity", task: "Review." } })).isError);
  for (const mismatch of [{ model: "gemini-other" }, { permission_mode: "always-proceed" }, { agent: "other" }, { cwd: project }]) {
    writeFileSync(config + ".probe", JSON.stringify(mismatch));
    const probe = await call(codex, "ask_agent", request);
    const rejected = await result(codex, probe.job_id);
    assert.match(rejected.error, /did not confirm/);
    assert.equal(existsSync(config + ".probe.received"), false);
  }
  rmSync(config + ".probe");
  const gemini = await call(codex, "ask_agent", request);
  const geminiReceipt = await result(codex, gemini.job_id);
  assert.equal(geminiReceipt.status, "completed", JSON.stringify(geminiReceipt));
  assert.equal(geminiReceipt.answer, "synthetic review");
  assert.equal(geminiReceipt.model, "gemini-test");
  assert.equal(geminiReceipt.session_bound, true);
  const followup = { agent: "antigravity", task: "Explain.", continue_from: gemini.job_id };
  assert.equal((await result(codex, (await call(codex, "ask_agent", followup)).job_id)).status, "completed");
  for (const failure of ["foreign-id", "unexpected-tool", "empty-response", "malformed", "error-status", "missing-result", "exit-error"]) {
    const bad = await call(codex, "ask_agent", { ...followup, task: failure });
    assert.equal((await result(codex, bad.job_id)).status, "failed", failure);
  }
  const duplicate = await call(codex, "ask_agent", request);
  assert.equal((await result(codex, duplicate.job_id)).status, "failed", "new review reused a bound conversation");
  antigravity.can_write = true;
  writeFileSync(config, JSON.stringify(enabled));
  assert.ok((await codex.callTool({ name: "ask_agent", arguments: { ...request, mode: "edit" } })).isError);
  antigravity.can_write = false;
  writeFileSync(config, JSON.stringify(enabled));

  const names = (await claude.listTools()).tools.map(({ name }) => name).sort();
  assert.deepEqual(names, ["ask_agent", "cancel", "get_result", "list_available_agents"]);
  const review = await call(claude, "ask_agent", { agent: "codex", task: "Review this." });
  assert.equal(review.status, "running");
  assert.equal((await call(claude, "get_result", { job_id: review.job_id })).status, "running");
  const receipt = await result(claude, review.job_id);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.session_bound, false);
  assert.equal(receipt.session_id, undefined);
  assert.equal(receipt.can_continue, false);
  assert.equal(receipt.freshness.status, "untracked");
  const reconnected = await connect("claude", "codex");
  assert.deepEqual(await call(reconnected, "get_result", {
    job_id: review.job_id, expected_project_root: project
  }), receipt);
  const reviewLaunch = capture("codex");
  assert.match(reviewLaunch.prompt, /Review only.*leave project files untouched/);
  assert.ok(reviewLaunch.args.includes("read-only"));
  assert.ok(reviewLaunch.args.includes("--ephemeral"));
  assert.ok(reviewLaunch.args.includes("--ignore-user-config"));
  assert.ok(reviewLaunch.args.includes("--ignore-rules"));
  assert.equal(reviewLaunch.args[reviewLaunch.args.indexOf("--model") + 1], "gpt-6.2-astra");

  const askClaude = { agent: "claude", task: "Review this.", expected_project_root: project };
  const quiet = await call(codex, "ask_agent", askClaude);
  const original = await result(codex, quiet.job_id);
  assert.equal(original.status, "completed");
  assert.equal(original.session_bound, false);
  assert.equal(original.can_continue, false);
  assert.equal(original.session_id, undefined);
  assert.equal(original.freshness, undefined);
  assert.ok(capture("claude").args.includes("--no-session-persistence"));
  assert.ok(!capture("claude").args.includes("--resume"));
  const restarted = await connect("codex", "claude");
  const poll = { job_id: quiet.job_id, expected_project_root: project };
  assert.deepEqual(await call(restarted, "get_result", poll), original);
  for (const reader of [codex, restarted]) {
    assert.ok((await reader.callTool({ name: "ask_agent",
      arguments: { ...askClaude, continue_from: quiet.job_id } })).isError);
    assert.ok((await reader.callTool({ name: "get_result",
      arguments: { ...poll, expected_project_root: temporary } })).isError);
  }
  const binding = enabled.projects[0].agents.find(a => a.target === "claude");
  for (const change of [{ id: "replacement" }, { auth_method: undefined }, { model: "changed" }]) {
    const modified = structuredClone(enabled);
    Object.assign(modified.projects[0].agents.find(a => a.id === binding.id), change);
    writeFileSync(config, JSON.stringify(modified));
    for (const reader of [codex, restarted]) {
      for (const name of ["get_result", "cancel"]) {
        const denial = await reader.callTool({ name, arguments: name === "cancel" ? { job_id: quiet.job_id } : poll });
        assert.equal(denial.isError, true);
        if (name === "get_result") assert.match(denial.content[0].text, /unavailable under the current project policy/);
      }
    }
  }
  writeFileSync(config, JSON.stringify(enabled));
  assert.deepEqual(await call(restarted, "get_result", poll), original);
  const resumable = await call(codex, "ask_agent", { ...askClaude, ephemeral: false });
  const saved = await result(codex, resumable.job_id);
  assert.equal(saved.can_continue, true);
  assert.equal(saved.session_id, "job-claude");
  assert.ok(!capture("claude").args.includes("--no-session-persistence"));
  const follow = await call(codex, "ask_agent", { ...askClaude, continue_from: resumable.job_id });
  assert.equal((await result(codex, follow.job_id)).status, "completed");
  assert.ok(capture("claude").args.includes("--resume"));
  assert.ok(!capture("claude").args.includes("--no-session-persistence"));

  const edit = await call(codex, "ask_agent", { agent: "claude", task: "Implement this.", mode: "edit" });
  const busy = await claude.callTool({ name: "ask_agent", arguments: { agent: "codex", task: "Edit too.", mode: "edit" } });
  assert.equal(busy.isError, true);
  assert.match(busy.content[0].text, /already has an Agent Relay writer/);
  const editResult = await result(codex, edit.job_id);
  assert.equal(editResult.status, "completed");
  assert.ok(editResult.git_after);
  assert.match(capture("claude").prompt, /Report files changed, checks run and anything blocked/);
  assert.ok(capture("claude").args.includes("acceptEdits"));
  assert.ok(!capture("claude").args.includes("--no-session-persistence"));

  const continuation = await call(codex, "ask_agent", {
    agent: "claude", task: "Continue.", mode: "edit", continue_from: edit.job_id
  });
  assert.equal((await result(codex, continuation.job_id)).status, "completed");
  assert.ok(capture("claude").args.includes("--resume"));
  assert.ok(capture("claude").args.includes("job-claude"));

  const cancelled = await call(claude, "ask_agent", { agent: "codex", task: "Cancel this.", mode: "edit" });
  assert.equal((await call(claude, "cancel", { job_id: cancelled.job_id })).status, "cancelling");
  const cancelledResult = await result(claude, cancelled.job_id);
  assert.equal(cancelledResult.status, "cancelled");
  assert.equal(cancelledResult.inspect_worktree, true);
  const next = await call(claude, "ask_agent", { agent: "codex", task: "Try again.", mode: "edit" });
  assert.equal((await result(claude, next.job_id)).status, "completed");
} finally {
  await Promise.all(connections.map((transport) => transport.close()));
  rmSync(temporary, { recursive: true, force: true });
}
console.log("Agent Relay job, continuation, permission mode and cross-host writer lock checks passed.");

async function connect(host, target) {
  const worker = fixtureCli(temporary, fake, {
    agent: target, sessionId: `job-${target}`, capture: join(temporary, `${target}.json`), delay: 400
  });
  const client = new Client({ name: "relay-job-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [server, "--host", host, "--project", "workspace"],
    env: {
      ...process.env, AGENT_RELAY_CONFIG: config, CLAUDE_CLI_PATH: worker, CODEX_CLI_PATH: worker
    }
  });
  connections.push(transport);
  await client.connect(transport);
  return client;
}

async function call(client, name, args) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(Boolean(response.isError), false, JSON.stringify(response.content));
  return response.structuredContent;
}

function result(client, id) {
  return call(client, "get_result", { job_id: id, wait_seconds: 5 });
}

function capture(target) {
  return JSON.parse(readFileSync(join(temporary, `${target}.json`), "utf8"));
}
