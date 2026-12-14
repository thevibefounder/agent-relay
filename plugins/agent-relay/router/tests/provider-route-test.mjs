import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "relay-secure-route-")));
const root = join(base, "project"), policy = join(base, "policy"), cli = join(base, "provider"), capture = join(base, "capture.json"), reject = join(base, "reject-auth");
mkdirSync(root); mkdirSync(policy, { mode: 0o700 });
writeFileSync(cli, `#!${process.execPath}\nconst fs=require('node:fs'); const a=process.argv.slice(2); if(a[0]==='login'){console.log(fs.existsSync(${JSON.stringify(reject)})?'Logged in using an API key':'Logged in using ChatGPT');process.exit(0)}; fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({args:a,leaked:Object.hasOwn(process.env,'RELAY_SENTINEL_SECRET')})); process.stdin.resume(); process.stdin.on('end',()=>{console.log(JSON.stringify({type:'thread.started',thread_id:'fixture-session'}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}}))});\n`, { mode: 0o700 });
chmodSync(cli, 0o700);
const config = join(policy, "config.json");
writeFileSync(config, JSON.stringify({ version: 2, cli_paths: { codex: cli }, projects: [{ id: "fixture", root, agents: [{ id: "engineer", target: "codex", role: "Engineer", can_write: false, model: "gpt-6.2-astra", auth_method: "chatgpt" }] }] }), { mode: 0o600 });
const server = process.env.AGENT_RELAY_SERVER ?? fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const transport = new StdioClientTransport({ command: process.execPath, args: [server, "--host", "grok", "--project", "fixture"], env: { ...process.env, AGENT_RELAY_CONFIG: config, RELAY_SENTINEL_SECRET: "dummy" }, stderr: "pipe" });
const client = new Client({ name: "provider-route-fixture", version: "1" });
try {
  await client.connect(transport);
  const request = await client.callTool({ name: "ask_agent", arguments: { agent: "codex", mode: "review", task: "test" } });
  assert.equal(request.isError, undefined, JSON.stringify(request));
  const id = request.structuredContent.job_id;
  const result = await client.callTool({ name: "get_result", arguments: { job_id: id, wait_seconds: 30 } });
  assert.equal(result.structuredContent.status, "completed", JSON.stringify(result));
  const observed = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(observed.leaked, false);
  assert.ok(observed.args.includes("--ignore-user-config")); assert.ok(observed.args.includes("--ignore-rules"));
  assert.ok(!observed.args.some(arg => arg.startsWith("mcp_servers.agent-relay.")), "isolated config must not create an incomplete MCP transport");
  assert.equal(observed.args[observed.args.indexOf("--model") + 1], "gpt-6.2-astra");
  rmSync(capture); writeFileSync(reject, "");
  const denied = await client.callTool({ name: "ask_agent", arguments: { agent: "codex", mode: "review", task: "test" } });
  const rejected = await client.callTool({ name: "get_result", arguments: { job_id: denied.structuredContent.job_id, wait_seconds: 30 } });
  assert.equal(rejected.structuredContent.status, "failed");
  assert.match(rejected.structuredContent.error, /requires a signed-in ChatGPT account/);
  assert.throws(() => readFileSync(capture), /ENOENT/);
  console.log("PASS isolated Codex route pins account and model without passing sentinel");

  // The real CLI can return a session ID even when it saved no conversation.
  const launches = join(base, "claude-launches");
  const provider = join(base, "claude");
  writeFileSync(provider, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("auth")) {
  console.log(JSON.stringify({ loggedIn:true, authMethod:"claude.ai", apiProvider:"firstParty" }));
} else {
  const prompt = fs.readFileSync(0, "utf8");
  const args = process.argv.slice(2);
  fs.appendFileSync(${JSON.stringify(launches)}, JSON.stringify(args) + "\\n");
  console.error("private-claude-diagnostic");
  if (prompt.includes("reject-option")) process.exit(2);
  console.log(JSON.stringify({ session_id:"private-claude-id", result:"test verdict", is_error:false }));
}
`, { mode: 0o700 });
  const policyData = JSON.parse(readFileSync(config));
  policyData.cli_paths.claude = provider;
  policyData.projects[0].agents.push({ id: "reviewer", target: "claude", role: "reviewer", can_write: false, auth_method: "claude.ai" });
  writeFileSync(config, JSON.stringify(policyData));
  const calls = () => readFileSync(launches, "utf8").trim().split("\n").map(row => JSON.parse(row));
  for (const task of ["success", "reject-option"]) {
    const start = await client.callTool({ name: "ask_agent", arguments: { agent: "claude", task, ephemeral: true } });
    const job_id = start.structuredContent.job_id;
    const reply = await client.callTool({ name: "get_result", arguments: { job_id, wait_seconds: 5 } });
    assert.equal(reply.structuredContent.status, task === "success" ? "completed" : "failed");
    assert.equal(reply.structuredContent.can_continue, false);
    assert.doesNotMatch(JSON.stringify(reply), /private-claude-/);
    assert.ok(calls().at(-1).includes("--no-session-persistence"));
    assert.ok(!calls().at(-1).includes("--resume"));
    const files = readdirSync(policy, { recursive: true }).filter(file => file.includes(job_id));
    assert.equal(files.length, 2);
    for (const file of files) assert.doesNotMatch(readFileSync(join(policy, file), "utf8"), /private-claude-/);
  }
  assert.equal(calls().length, 2, "unsupported CLI must never retry with persistence");
  assert.ok(!readdirSync(policy).includes("sessions"));
  const legacy = new Client({ name: "legacy", version: "1" });
  const legacyTransport = new StdioClientTransport({
    command: process.execPath, args: [server, "--target", "claude"], env: { ...process.env, AGENT_RELAY_CONFIG: config }
  });
  try {
    await legacy.connect(legacyTransport);
    const reply = await legacy.callTool({ name: "delegate_to_claude",
      arguments: { project_id: "fixture", agent_id: "reviewer", prompt: "legacy test" } });
    assert.equal(reply.structuredContent.session_bound, true);
    assert.ok(!calls().at(-1).includes("--no-session-persistence"));
  } finally { await legacyTransport.close(); }
  console.log("PASS Claude discards transient IDs and stderr, fails closed and preserves legacy behavior");
} finally { await transport.close(); rmSync(base, { recursive: true, force: true }); }
