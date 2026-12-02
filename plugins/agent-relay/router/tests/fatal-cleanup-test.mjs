#!/usr/bin/env node
import { fixtureCli } from "./fixture-cli.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const server = process.env.AGENT_RELAY_SERVER ?? fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const fake = fileURLToPath(new URL("./fatal-cleanup-fake-cli.mjs", import.meta.url));
const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "relay-router-isolation-")));
const policy = join(directory, "policy", "config.json");
mkdirSync(join(directory, "policy"), { mode: 0o700 });
for (const name of ["one", "two"]) mkdirSync(join(directory, name));
writeFileSync(policy, JSON.stringify({ version: 2, cli_paths: {}, projects: ["one", "two"].map(id => ({
  id, root: join(directory, id), agents: [
    { id: `claude-${id}`, target: "claude", role: "reviewer", can_write: false, auth_method: "claude.ai" },
    { id: `codex-${id}`, target: "codex", role: "implementer", can_write: id === "two", auth_method: "chatgpt", model: "gpt-6.2-astra" }
  ]
})) }), { mode: 0o600 });
const quit = join(directory, "quit.mjs");
writeFileSync(quit, `#!${process.execPath}\nif(process.argv.includes('auth') && process.argv.includes('status')){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'}));process.exit(0)} process.exit(17);\n`, { mode: 0o700 });
const capture = join(directory, "capture.json");
let connectionSequence = 0;
function environment({ claudePath, ...settings } = {}) {
  const worker = fixtureCli(directory, fake, {
    agent: "codex", sessionId: `isolation-${++connectionSequence}`, capture, ...settings
  });
  const env = { ...process.env };
  for (const name of ["AGENT_RELAY_PROJECT", "AGENT_RELAY_ROOTS", "AGENT_ROUTER_ROOTS", "AGENT_RELAY_DEFAULT_CWD", "AGENT_ROUTER_DEFAULT_CWD"]) delete env[name];
  return { ...env, AGENT_RELAY_CONFIG: policy, CLAUDE_CLI_PATH: claudePath ?? worker, CODEX_CLI_PATH: worker };
}
async function connect(args = [], overrides = {}, entry = server) {
  const client = new Client({ name: "relay-router-isolation", version: "0.2.2" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, "--host", "grok", ...args], env: environment(overrides), stderr: "pipe" });
  let errors = "";
  transport.stderr?.on("data", chunk => { errors = (errors + chunk.toString()).slice(-4000); });
  await client.connect(transport);
  return { client, transport, stderr: () => errors };
}
const request = extra => ({ project_id: "one", agent_id: "codex-one", prompt: "bounded test", ...extra });
const delegate = (client, args, tool = "delegate_to_codex", options = {}) => client.callTool({ name: tool, arguments: args }, { timeout: 5000, ...options });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { if (e.code === "ESRCH") return false; throw e; } }
async function waitForPids(file) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    try { return JSON.parse(readFileSync(file, "utf8")); } catch { await delay(20); }
  }
  throw new Error("Provider did not start");
}
function stopFixture(file) {
  if (!existsSync(file)) return;
  const pids = JSON.parse(readFileSync(file, "utf8"));
  for (const pid of [pids.descendant, pids.parent].filter(Boolean)) try { process.kill(pid, "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; }
}

try {
  // Large UTF-8 bytes fit the API's 100,000-character cap but exceed the pipe.
  const pidFile = join(directory, "survivor.json");
  const concurrent = await connect([], { claudePath: quit, mode: "delayed-echo", pidFile });
  try {
    const other = delegate(concurrent.client, request());
    await waitForPids(pidFile);
    const failed = await delegate(concurrent.client, request({ agent_id: "claude-one", prompt: "é".repeat(98000) }), "delegate_to_claude");
    assert.equal(failed.isError, true);
    assert.match(JSON.stringify(failed), /prompt delivery (failed|was not confirmed)|EPIPE/);
    const completed = await other;
    assert.equal(completed.isError, false, JSON.stringify(completed));
    assert.equal(completed.structuredContent.ok, true);
    const listed = await concurrent.client.callTool({ name: "list_available_agents", arguments: {} });
    assert.equal(listed.structuredContent.configuration.configured, true);
    console.log("PASS 196 KB early-exit prompt fails one call; concurrent delegation and router survive");
  } finally { await concurrent.transport.close(); stopFixture(pidFile); }

  for (const type of ["crash", "exit", "cancel-crash", "settled-cancel-crash", "completed-crash"]) {
    const pids = join(directory, `${type}-pids.json`), wrapper = join(directory, `${type}-wrapper.mjs`);
    const term = join(directory, `${type}-term`), completed = join(directory, `${type}-completed`);
    writeFileSync(wrapper, `import{existsSync,readFileSync}from'node:fs';
      await import(${JSON.stringify(pathToFileURL(server).href)});
      const type=${JSON.stringify(type)},pidFile=${JSON.stringify(pids)},term=${JSON.stringify(term)},completed=${JSON.stringify(completed)};
      function ready(){
        if(!existsSync(pidFile))return false;
        if(type==='cancel-crash')return existsSync(term);
        if(type==='completed-crash')return existsSync(completed);
        if(type==='settled-cancel-crash'){
          let p;try{p=JSON.parse(readFileSync(pidFile,'utf8'))}catch{return false}
          try{process.kill(p.parent,0);return false}catch(e){return e.code==='ESRCH'}
        }
        return true;
      }
      const timer=setInterval(()=>{if(ready()){
        clearInterval(timer);setTimeout(()=>{if(type==='exit')process.exit(23);throw new Error('intentional router crash probe')},type==='settled-cancel-crash'?150:0)
      }},20);`);
    const mode = type === "settled-cancel-crash" ? "exit-on-term" : type === "completed-crash" ? "exit-with-descendant" : "hang";
    const crash = await connect([], { mode, pidFile: pids, termFile: term }, wrapper);
    const closed = new Promise(resolve => { crash.client.onclose = resolve; });
    try {
      if (type.includes("cancel")) {
        const controller = new AbortController();
        const running = delegate(crash.client, request(), "delegate_to_codex", { signal: controller.signal });
        await waitForPids(pids); controller.abort();
        await assert.rejects(running, /abort|cancel/i);
      } else if (type === "completed-crash") {
        const result = await delegate(crash.client, request());
        assert.equal(result.isError, false);
        writeFileSync(completed, "provider promise settled");
      } else {
        await assert.rejects(delegate(crash.client, request()), /closed|connection|exited/i);
      }
      await Promise.race([closed, delay(800).then(() => { throw new Error(`${type} did not exit inside the 1s escalation window`); })]);
      if (type !== "exit") assert.match(crash.stderr(), /intentional router crash probe/);
      const owned = await waitForPids(pids), deadline = Date.now() + 2000;
      while ((alive(owned.parent) || alive(owned.descendant)) && Date.now() < deadline) await delay(20);
      assert.equal(alive(owned.parent), false, `${type} left provider alive`);
      assert.equal(alive(owned.descendant), false, `${type} left pipe-holding grandchild alive`);
    } finally { await crash.transport.close(); stopFixture(pids); }
  }
  console.log("PASS crash/exit cleanup kills active, gracefully stopping and post-settlement provider groups");

} finally { rmSync(directory, { recursive: true, force: true }); }
