import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { beginTracking, finishTracking, observeRead, withFreshness } from "../src/input-freshness.mjs";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "relay-read-")));
const root = join(base, "project"), policy = join(base, "policy");
const config = join(policy, "config.json"), cli = join(base, "cli"), log = join(base, "log");
const file = join(root, "ui", "a.css");
const text = "blue /* synthetic-private-body */\n";
const inputs = [{ path: "a.css", label: "theme" }];
const cmd = name => `/bin/zsh -lc '/bin/cat "${name}"'`;
const event = (command, output = text) => ({ type: "item.completed", item: {
  type: "command_execution", command, status: "completed", exit_code: 0, aggregated_output: output
} });
const server = process.env.AGENT_RELAY_SERVER ?? fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const transports = [];
async function connect() {
  const t = new StdioClientTransport({ command: process.execPath, args: [server, "--host", "claude", "--project", "demo"],
    env: { ...process.env, AGENT_RELAY_CONFIG: config }, stderr: "pipe" });
  transports.push(t);
  const client = new Client({ name: "tracking-test", version: "1" });
  await client.connect(t);
  return async (name, args, deny = false) => {
    const response = await client.callTool({ name, arguments: { expected_project_root: root, ...args } });
    assert.equal(Boolean(response.isError), deny, JSON.stringify(response.content));
    return response.structuredContent;
  };
}

function policyFor(model = "gpt-test", binding = {}) {
  writeFileSync(config, JSON.stringify({ version: 2, cli_paths: { codex: cli },
    projects: [{ id: "demo", root, coordinator: "claude", agents: [
      { id: "review", target: "codex", role: "reviewer", can_write: false, auth_method: "chatgpt", model, ...binding }
    ] }] }), { mode: 0o600 });
}

try {
  mkdirSync(root); mkdirSync(join(root, "ui")); mkdirSync(policy, { mode: 0o700 });
  writeFileSync(file, text); writeFileSync(join(root, "a.css"), text);
  const reads = new Map();
  for (const name of ["../escape", "ui/./a", "ui//a", ".env.local", ".git/config", "id_rsa", "api.key", "tokens.js",
    "secrets.json", "PASSWORD", "a b", "a\nfoo", "$(pwd)", "`pwd`", "$HOME", "a&&b", "a|b", "a;cat", "-n"]) {
    observeRead(reads, root, event(cmd(root + "/" + name)));
  }
  for (const command of [cmd(root + "2/a.css"), cmd("./a.css"), cmd(file) + "\n", cmd(file) + " && pwd",
    cmd(file).replace("cat", "cat -n"), cmd(file).replace("cat", "sed"), cmd(file).replace('"', ""),
    `/bin/bash -lc '/bin/cat ${file} ${file}'`]) observeRead(reads, root, event(command));
  for (const patch of [{ status: "failed" }, { exit_code: 1 }, { type: "agent_message" }]) {
    const e = event(cmd(file)); Object.assign(e.item, patch); observeRead(reads, root, e);
  }
  observeRead(reads, root, { ...event(cmd(file)), type: "item.started" });
  assert.equal(reads.size, 0);
  const receipt = { project_root: root, job_id: "test", status: "completed" };
  const tracking = beginTracking(root);
  const assess = (e, t = tracking) => withFreshness(receipt, t, e).freshness;
  observeRead(reads, root, event(cmd(file)));
  assert.deepEqual([...reads.keys()], ["ui/a.css"]);
  const spawn = cp.spawnSync;
  try {
    cp.spawnSync = () => ({ status: null }); syncBuiltinESMExports();
    assert.throws(() => beginTracking(root, inputs), /unavailable/);
    assert.equal(assess(finishTracking(receipt, tracking, reads)).status, "untracked");
  } finally { cp.spawnSync = spawn; syncBuiltinESMExports(); }
  if (process.platform !== "win32" && existsSync("/usr/bin/python3") && /^[A-Za-z0-9._/-]+$/.test(root)) {
    const done = () => finishTracking(receipt, tracking, reads);
    const evidence = done();
    assert.equal(assess(evidence).status, "unchanged");
    assert.equal(assess({ ...evidence, entries: [] }).status, "uncertain");
    assert.equal(assess(undefined).status, "uncertain");
    writeFileSync(file, "changed");
    assert.equal(assess(evidence).status, "changed");
    const mismatched = done();
    writeFileSync(file, text);
    assert.equal(assess(mismatched).status, "uncertain");
    for (const output of ["other", text]) observeRead(reads, root, event(cmd(file), output));
    assert.equal(assess(done()).status, "uncertain");
    for (const output of ["\ufffd", null, text.slice(2)]) {
      const one = new Map(); observeRead(one, root, event(cmd(file), output));
      assert.equal(assess(finishTracking(receipt, tracking, one)).status, "uncertain");
    }
    const old = join(base, "outside"), dir = join(root, "ui");
    renameSync(dir, old); symlinkSync(old, dir);
    assert.equal(assess(evidence).status, "unavailable");
    assert.equal(assess(done()).status, "untracked");
    unlinkSync(dir); renameSync(old, dir);
    linkSync(file, join(root, "alias"));
    assert.equal(assess(evidence).status, "unavailable");
    unlinkSync(join(root, "alias"));
    const large = [];
    for (let i = 0; i < 5; i++) {
      large.push({ path: "file" + i, label: "size" });
      writeFileSync(join(root, "file" + i), Buffer.alloc(1024 * 1024));
    }
    assert.throws(() => beginTracking(root, large), /unavailable/);
    writeFileSync(join(root, "file0"), Buffer.alloc(1024 * 1024 + 1));
    assert.throws(() => beginTracking(root, large.slice(0, 1)), /unavailable/);
    for (let i = 0; i < 18; i++) observeRead(reads, root, event(cmd(root + "/file" + i)));
    assert.equal(reads.size, 16);
    const events = [event(cmd("./a.css")), event(cmd(file)), event(cmd(root + "/.env")),
      { type: "thread.started", thread_id: "disposable-thread" },
      { type: "item.completed", item: { type: "agent_message", text: "verdict" } }];
    writeFileSync(cli, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "login") console.log("Logged in using ChatGPT");
else {
  fs.appendFileSync(${JSON.stringify(log)}, "x");
  process.stdin.resume();
  process.stdin.on("end", () => {
    for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
  });
}`, { mode: 0o700 });
    policyFor();
    const call = await connect();
    const ask = { agent: "codex", task: "Review layout" };
    for (const bad of [[], null, [{ path: "../bad", label: "x" }], [{ path: ".env", label: "x" }], [...inputs, ...inputs]]) {
      await call("ask_agent", { ...ask, inputs: bad }, true);
    }
    await call("ask_agent", { ...ask, inputs, ephemeral: false }, true);
    await call("ask_agent", { ...ask, expected_project_root: base }, true);
    assert.ok(!existsSync(log));
    const { job_id } = await call("ask_agent", ask);
    const poll = { job_id, wait_seconds: 10 };
    const result = await call("get_result", poll);
    assert.equal(result.answer, "verdict");
    assert.equal(result.can_continue, false);
    assert.equal(result.session_bound, false);
    assert.ok(!result.session_id);
    assert.equal(result.freshness.coverage, "partial");
    assert.deepEqual(result.freshness.entries.map(e => e.path), ["ui/a.css"]);
    assert.equal(result.freshness.status, "unchanged");
    const follow = { ...ask, ephemeral: false, continue_from: job_id };
    await call("ask_agent", follow, true);
    policyFor("gpt-other");
    await call("get_result", poll, true);
    await call("cancel", { job_id }, true);
    policyFor();
    await transports.pop().close();
    const next = await connect();
    assert.deepEqual(await next("get_result", poll), result);
    await next("get_result", { ...poll, expected_project_root: base }, true);
    await next("ask_agent", follow, true);
    policyFor("gpt-other");
    await next("get_result", poll, true);
    policyFor();
    writeFileSync(file, "different");
    assert.equal((await next("get_result", poll)).freshness.status, "changed");
    assert.equal(readFileSync(log, "utf8"), "x");
    const store = join(policy, readdirSync(policy).find(p => p.startsWith("jobs-")));
    assert.equal(readdirSync(store).length, 2);
    for (const name of readdirSync(store)) {
      assert.doesNotMatch(readFileSync(join(store, name), "utf8"), /synthetic-private-body|disposable-thread|aggregated_output|\.env/);
    }
    assert.doesNotMatch(JSON.stringify(result), /[0-9a-f]{64}|synthetic-private-body/);
    writeFileSync(file, text);
    for (const binding of [{ auth_method: undefined }, { model: undefined }]) {
      policyFor("gpt-test", binding);
      for (const extra of [{ inputs }, { inputs: [{ path: "missing.css", label: "x" }] }, {}]) {
        const denied = await next("ask_agent", { ...ask, ...extra }, true);
        assert.equal(denied.error, "Job unavailable under the current project policy.");
      }
      assert.equal(readdirSync(store).length, 2);
      assert.equal(readFileSync(log, "utf8"), "x");
    }
    policyFor();
    const declared = await next("ask_agent", { ...ask, inputs });
    const both = await next("get_result", { ...poll, job_id: declared.job_id });
    assert.deepEqual(both.freshness.entries.map(e => e.source), ["declared", "observed"]);
    writeFileSync(join(root, "a.css"), "changed");
    assert.equal((await next("get_result", { ...poll, job_id: declared.job_id })).freshness.entries[0].now, "changed");
    const resumable = await next("ask_agent", { ...ask, ephemeral: false });
    assert.equal((await next("get_result", { ...poll, job_id: resumable.job_id })).can_continue, true);
    console.log("PASS automatic input observation, bounded evidence, policy recheck, fresh process and manual dependencies");
  } else console.log("SKIP POSIX integration requires Python 3 and a supported temporary root");
} finally {
  await Promise.all(transports.map(t => t.close()));
  rmSync(base, { recursive: true, force: true });
}
