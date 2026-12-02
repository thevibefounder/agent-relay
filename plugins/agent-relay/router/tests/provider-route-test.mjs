import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
} finally { await transport.close(); rmSync(base, { recursive: true, force: true }); }
