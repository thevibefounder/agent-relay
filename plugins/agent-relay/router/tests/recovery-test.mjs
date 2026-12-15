import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const server = process.env.AGENT_RELAY_SERVER || fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const base = realpathSync.native(mkdtempSync(join(tmpdir(), "relay-recovery-")));
const root = join(base, "checkout");
const policy = join(base, "policy");
const config = join(policy, "config.json");
const worker = join(base, "worker.cjs");
const log = join(base, "launches.jsonl");
const ledgerLog = join(base, "events.jsonl");
const realLedger = process.env.AGENT_RELAY_TEST_STEPLEDGER;
const bindWorker = Boolean(realLedger && process.env.AGENT_RELAY_TEST_BIND_WORKER === "1");
const ledger = realLedger || join(base, "ledger.cjs");
const ledgerHome = join(base, "ledger-data");
const connections = new Set();
const hangingWorkers = new Set();

function ledgerCommand(command, ...extra) {
  return JSON.parse(execFileSync(ledger, ["--project", root, "--json", command, ...extra], {
    env: { ...process.env, STEPLEDGER_HOME: ledgerHome }, encoding: "utf8", timeout: 10000
  }));
}

function records(path) {
  return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
}

async function connect(binding = bindWorker) {
  const client = new Client({ name: "relay-recovery-test", version: "1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [server, "--host", "codex", "--project", "sample", ...(binding ? ["--bind-claude-worker"] : [])],
    env: { PATH: process.env.PATH, HOME: base, AGENT_RELAY_CONFIG: config, STEPLEDGER_HOME: ledgerHome }
  });
  connections.add(transport);
  await client.connect(transport);
  return { client, transport };
}

function rpc({ client }, name, args) {
  return client.callTool({ name, arguments: args });
}

async function call(connection, name, args) {
  const result = await rpc(connection, name, args);
  assert.ok(!result.isError, JSON.stringify(result.content));
  return result.structuredContent;
}

function ask(task, parent) {
  return { expected_project_root: root, agent: "claude", task, ...(parent && { continue_from: parent }) };
}

function result(connection, id) {
  return call(connection, "get_result", { expected_project_root: root, job_id: id, wait_seconds: 10 });
}

async function awaitLaunch(count) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const rows = records(log);
    if (rows.length >= count) return rows[count - 1];
    await sleep(20);
  }
  assert.fail("Timed out waiting for worker launch " + count);
}

async function close({ transport }) {
  await transport.close();
  connections.delete(transport);
}

function assertOpenCheckpoint(id) {
  if (realLedger) {
    const resumed = ledgerCommand("resume", "--run", id);
    assert.equal(resumed.last_event.state, "started");
    assert.deepEqual(ledgerCommand("history", "--run", id).events.map(x => x.state), ["started"]);
  } else {
    assert.deepEqual(records(ledgerLog).filter(x => x.run_id === id).map(x => x.state || "start"), ["start", "started"]);
  }
}

try {
  mkdirSync(root);
  mkdirSync(policy, { mode: 0o700 });
  writeFileSync(worker, `#!${process.execPath}
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
if (process.argv.includes("auth") && process.argv.includes("status")) { console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",apiProvider:"firstParty"})); process.exit(0); }
const prompt = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
const session = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : randomUUID();
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid, session, resume:args.includes("--resume")}) + "\\n");
if (prompt.includes("hold-worker-open")) setInterval(() => {}, 1000);
else console.log(JSON.stringify({result:"synthetic receipt", session_id:session, is_error:false}));
`, { mode: 0o700 });
  if (realLedger) ledgerCommand("init");
  else writeFileSync(ledger, `#!${process.execPath}
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(${JSON.stringify(ledgerLog)}, JSON.stringify(input) + "\\n");
console.log(JSON.stringify({schema_version:1, project:process.argv[3], created:true, ...input}));
`, { mode: 0o700 });
  writeFileSync(config, JSON.stringify({
    version: 2, cli_paths: { claude: worker },
    projects: [{ id: "sample", root, coordinator: "codex", stepledger_cli: ledger,
      agents: [{ id: "worker", target: "claude", role: "reviewer", can_write: false, auth_method: "claude.ai" }] }]
  }), { mode: 0o600 });

  const origin = await connect();
  const interrupted = await call(origin, "ask_agent", ask("hold-worker-open before crash"));
  const launch = await awaitLaunch(1);
  hangingWorkers.add(launch.pid);
  if (bindWorker) {
    const view = ledgerCommand("handoff", "--run", interrupted.job_id).handoff;
    assert.equal(view.unresolved[0].worker, "live");
    assert.equal(view.action, "wait");
  }
  // Freeze Relay before killing its worker to force a crash before the terminal receipt.
  process.kill(origin.transport.pid, "SIGSTOP");
  process.kill(launch.pid, "SIGKILL");
  hangingWorkers.delete(launch.pid);
  process.kill(origin.transport.pid, "SIGKILL");
  await close(origin);

  const first = await connect();
  const second = await connect();
  for (const reader of [first, second]) {
    const receipt = await result(reader, interrupted.job_id);
    assert.equal(receipt.status, "unknown");
    assert.equal(receipt.can_continue, false);
    const denied = await rpc(reader, "ask_agent", ask("continue interrupted review", interrupted.job_id));
    assert.equal(denied.isError, true);
  }
  assertOpenCheckpoint(interrupted.job_id);
  if (bindWorker) {
    const view = ledgerCommand("handoff", "--run", interrupted.job_id).handoff;
    assert.equal(view.unresolved[0].worker, "not_found");
    assert.equal(view.action, "inspect");
    assert.equal(view.automatic_retry, false);
    console.log("PASS registered worker observed before and after crash");
  }
  assert.equal(records(log).length, 1);
  console.log("PASS worker and Relay killed mid-step, two clients see unknown, no second dispatch");

  // Also cover a worker killed while the host remains available to observe its signal.
  const signalled = await call(first, "ask_agent", ask("hold-worker-open until signal"));
  const observed = await awaitLaunch(2);
  process.kill(observed.pid, "SIGKILL");
  const uncertain = await result(first, signalled.job_id);
  assert.equal(uncertain.status, "unknown", JSON.stringify(uncertain));
  assert.deepEqual(await result(second, signalled.job_id), uncertain);
  assertOpenCheckpoint(signalled.job_id);

  const { job_id: completed } = await call(first, "ask_agent", { ...ask("complete fixture review"), ephemeral: false });
  const saved = await result(first, completed);
  assert.equal(saved.status, "completed");
  assert.equal(saved.answer, "synthetic receipt");
  assert.equal(saved.session_bound, true);
  await close(first);
  const third = await connect();
  assert.deepEqual(await result(second, completed), saved);
  assert.deepEqual(await result(third, completed), saved);
  for (const binding of [{}, { expected_project_root: base }]) {
    assert.equal((await rpc(third, "get_result", { job_id: completed, ...binding })).isError, true);
  }
  assert.equal(records(log).length, 3);
  console.log("PASS origin closed, independent clients recover identical receipt with no new dispatch");

  // An old provider binding must fail before a durable continuation claim,
  // checkpoint or provider launch, leaving the parent receipt unchanged.
  const sessionFile = join(policy, "sessions", createHash("sha256").update(saved.session_id).digest("hex") + ".json");
  const bindingBytes = readFileSync(sessionFile);
  const legacy = JSON.parse(bindingBytes); legacy.version = 1; delete legacy.auth_method; delete legacy.model;
  writeFileSync(sessionFile, JSON.stringify(legacy));
  const storeDir = join(policy, readdirSync(policy).find(name => name.startsWith("jobs-")));
  const entriesBefore = readdirSync(storeDir).sort();
  const ledgerBefore = realLedger ? JSON.stringify(ledgerCommand("history", "--run", completed)) : JSON.stringify(records(ledgerLog));
  const oldDenied = await rpc(third, "ask_agent", ask("do not dispatch", completed));
  assert.equal(oldDenied.isError, true);
  assert.match(JSON.stringify(oldDenied.content), /Legacy session binding.*start a fresh session/i);
  assert.deepEqual(readdirSync(storeDir).sort(), entriesBefore);
  assert.equal(realLedger ? JSON.stringify(ledgerCommand("history", "--run", completed)) : JSON.stringify(records(ledgerLog)), ledgerBefore);
  assert.equal(records(log).length, 3);
  assert.deepEqual(await result(third, completed), saved);
  writeFileSync(sessionFile, bindingBytes);
  console.log("PASS legacy continuation rejected before claim, checkpoint or dispatch");

  const clients = [second, third];
  const outcomes = await Promise.all(clients.map(client => rpc(client, "ask_agent", ask("continue once", completed))));
  assert.equal(outcomes.filter(outcome => !outcome.isError).length, 1);
  const winner = outcomes.findIndex(outcome => !outcome.isError);
  const child = outcomes[winner].structuredContent.job_id;
  assert.ok(outcomes[1 - winner].content[0].text.includes(child), "losing client must be able to find the winner");
  const childReceipt = await result(clients[winner], child);
  assert.equal(childReceipt.status, "completed", JSON.stringify(childReceipt));
  assert.deepEqual(await result(clients[1 - winner], child), childReceipt);
  assert.equal((await rpc(clients[1 - winner], "ask_agent", ask("retry continuation", completed))).isError, true);
  const launches = records(log);
  assert.equal(launches.length, 4);
  assert.deepEqual(launches.filter(x => x.resume).map(x => x.session), [saved.session_id]);
  console.log("PASS concurrent continuations share one winning job and exactly one resumed worker launch");

  const settings = JSON.parse(readFileSync(config));
  delete settings.projects[0].stepledger_cli;
  writeFileSync(config, JSON.stringify(settings));
  if (bindWorker) {
    const denied = await rpc(second, "ask_agent", ask("missing CLI"));
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /requires a StepLedger CLI/);
    assert.equal(records(log).length, 4);
    console.log("PASS required binding rejects missing CLI before dispatch");
  }
  const disposable = await connect(false);
  const review = await call(disposable, "ask_agent", ask("quiet review"));
  const verdict = await result(disposable, review.job_id);
  assert.equal(verdict.answer, "synthetic receipt");
  assert.equal(verdict.session_bound, false);
  assert.equal(verdict.can_continue, false);
  assert.equal(verdict.session_id, undefined);
  await close(disposable);
  const fresh = await connect(false);
  assert.deepEqual(await result(fresh, review.job_id), verdict);
  assert.ok((await rpc(fresh, "get_result", { job_id: review.job_id })).isError);
  assert.ok((await rpc(fresh, "get_result", { job_id: review.job_id, expected_project_root: base })).isError);
  assert.equal(records(log).length, 5);
  console.log("PASS ephemeral Claude verdict recovered without StepLedger or redispatch");
} finally {
  for (const pid of hangingWorkers) {
    try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  await Promise.all([...connections].map(transport => transport.close()));
  rmSync(base, { recursive: true, force: true });
}
