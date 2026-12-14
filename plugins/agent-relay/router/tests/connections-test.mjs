import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { readGrantedFact } from "../src/connections.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { readdirSync, existsSync, mkdtempSync, mkdirSync, chmodSync, writeFileSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "relay-permissions-")));
const root = join(tmp, "project");
const bin = join(tmp, "bin");
const file = join(tmp, "decisions.json");
const capture = join(tmp, "received.json");
const auth = join(tmp, "login.json");
const policy = join(tmp, ".agent-relay", "projects", "sample", "config.json");
const cli = fileURLToPath(new URL("../dist/relay.mjs", import.meta.url));
const env = { ...process.env, HOME: tmp, PATH: bin + delimiter + process.env.PATH };
const clients = [];

function command(...args) {
  return JSON.parse(execFileSync(process.execPath, [cli, ...args, "--project", "sample", "--config", policy],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}
function registry(...args) { return command("connections", ...args); }
async function connect(registration, args = registration.args) {
  const c = new Client({ name: "permissions-test", version: "1" });
  await c.connect(new StdioClientTransport({ command: registration.command, args,
    env: { ...env, ...registration.env, ANTHROPIC_BASE_URL: "synthetic-route-override" } }));
  clients.push(c);
  return c;
}
try {
  mkdirSync(root);
  mkdirSync(bin);
  writeFileSync(file, JSON.stringify({ format: "csv", private_note: "private test fixture" }));
  writeFileSync(auth, JSON.stringify({ loggedIn: true, apiProvider: "firstParty", authMethod: "claude.ai" }));
  const fake = join(bin, "claude");
  writeFileSync(fake, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("auth")) process.stdout.write(fs.readFileSync(${JSON.stringify(auth)}));
else {
  const prompt = fs.readFileSync(0, "utf8");
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({prompt, args: process.argv, override: process.env.ANTHROPIC_BASE_URL}));
  if (prompt.includes("pause-for-revocation")) {
    const until = Date.now() + 8000;
    while (!fs.existsSync(${JSON.stringify(capture + ".release")}) && Date.now() < until) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  console.error("private-stderr-marker");
  console.log(JSON.stringify({result:prompt.includes("Approved project fact") ? "private-echo:csv" : "No findings.", session_id:"session-test", is_error:false}));
}`);
  chmodSync(fake, 0o700);
  const signedIn = readFileSync(auth, "utf8");
  writeFileSync(auth, "{}");
  assert.throws(() => command("init", "--root", root, "--reviewer", "claude"), /signed-in/);
  assert.equal(existsSync(policy), false);
  writeFileSync(auth, signedIn);
  const init = command("init", "--root", root, "--coordinator", "codex", "--reviewer", "claude", "--writer", "none");
  assert.deepEqual(command("init"), init);
  assert.throws(() => command("init", "--writer", "claude"), /differs/);
  assert.deepEqual(registry("list"), []);
  registry("connect", "notes", "--file", file, "--fact", "format", "--values", "csv,json");
  registry("check", "notes");
  assert.ok(registry("list")[0].last_verified_at);
  const client = await connect(init.registration);
  const call = (c, name, args) => c.callTool({ name, arguments: args });
  const task = { agent: "claude", task: "Review the export format.", expected_project_root: root };
  const fact = { app: "notes", fact: "format" };
  async function run(input) {
    const job = (await call(client, "ask_agent", input)).structuredContent;
    assert.ok(job.started_at && job.last_activity_at && job.elapsed_ms >= 0);
    return (await call(client, "get_result", { job_id: job.job_id, wait_seconds: 5 })).structuredContent;
  }
  assert.ok((await call(client, "ask_agent", { ...task, expected_project_root: tmp })).isError);
  assert.ok((await call(client, "ask_agent", { ...task, expected_project_root: undefined })).isError);
  assert.ok((await call(client, "ask_agent", { ...task, mode: "edit" })).isError);
  const wrongHost = await connect(init.registration, [init.registration.args[0], "--host", "grok", "--project", "sample"]);
  assert.ok((await call(wrongHost, "ask_agent", task)).isError);
  assert.equal((await run({ ...task, app_fact: fact })).status, "failed");
  assert.ok((await call(client, "ask_agent", { ...task, inputs: [{ path: "example.txt", label: "test" }] })).isError);
  const plain = await run(task);
  assert.equal(plain.status, "completed");
  assert.doesNotMatch(readFileSync(capture, "utf8"), /Approved project fact/);
  assert.throws(() => registry("share", "notes", "--to", "someone"), /worker/);
  const share = () => promisify(execFile)(process.execPath, [cli, "connections", "share", "notes", "--project", "sample", "--to", "claude"], { env });
  const concurrent = await Promise.allSettled([share(), share()]);
  assert.equal(concurrent.filter(r => r.status === "fulfilled").length, 1);
  assert.match(concurrent.find(r => r.status === "rejected").reason.stderr, /requested state/);
  const receipt = await run({ ...task, app_fact: fact });
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.can_continue, false);
  assert.ok((await call(client, "ask_agent", { ...task, app_fact: fact, continue_from: plain.job_id })).isError);
  assert.equal(receipt.auth_status, "claude.ai-preflight");
  assert.equal(receipt.answer, "private-echo:csv");
  assert.equal(receipt.session_bound, false);
  assert.equal(receipt.stderr, "");
  const replay = await connect(init.registration);
  const poll = { job_id: receipt.job_id, expected_project_root: root };
  const summary = (await call(replay, "get_result", poll)).structuredContent;
  assert.equal(summary.status, "completed");
  assert.equal(summary.job_id, receipt.job_id);
  assert.equal(summary.can_continue, false);
  assert.equal(summary.answer, undefined);
  assert.ok((await call(replay, "get_result", { ...poll, expected_project_root: tmp })).isError);
  const dir = dirname(policy);
  const jobDir = join(dir, readdirSync(dir).find(n => n.startsWith("jobs-")));
  const records = readdirSync(jobDir).filter(n => n.startsWith(receipt.job_id));
  assert.equal(records.length, 2);
  for (const name of records) {
    assert.doesNotMatch(readFileSync(join(jobDir, name), "utf8"), /private-echo|csv|session-test|private-stderr-marker|decisions.json/);
  }
  assert.equal(existsSync(join(dir, "sessions")), false);
  const sent = JSON.parse(readFileSync(capture));
  assert.ok(sent.args.includes("--no-session-persistence"));
  assert.match(sent.prompt, /"value":"csv"/);
  assert.ok(sent.args.includes("dontAsk") && sent.args.includes("--tools=Read,Glob,Grep"));
  assert.equal(sent.override, undefined);
  assert.ok(!sent.prompt.includes(file) && !sent.prompt.includes("private test fixture"));
  writeFileSync(file, JSON.stringify({ format: "unapproved" }));
  assert.equal((await run({ ...task, app_fact: fact })).status, "failed");
  writeFileSync(file, JSON.stringify({ format: "csv" }));
  async function denied() {
    for (const name of ["get_result", "cancel"]) {
      const response = await call(client, name, name === "cancel" ? { job_id: receipt.job_id } : poll);
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /unavailable under the current project policy/);
    }
  }
  registry("unshare", "notes", "--to", "claude");
  await denied();
  assert.equal((await run({ ...task, app_fact: fact })).status, "failed");
  assert.deepEqual(registry("read", "notes"), { value: "csv" });
  registry("revoke", "notes");
  assert.ok((await call(client, "ask_agent", { ...task, continue_from: receipt.job_id })).isError);
  assert.throws(() => registry("read", "notes"), /Unknown/);
  assert.deepEqual(registry("list"), []);
  const history = registry("history");
  const global = JSON.parse(execFileSync(process.execPath, [cli, "connections", "history", "--all"], { env }));
  assert.deepEqual(global, history.map(row => ({ project: "sample", ...row })));
  assert.deepEqual(history.map(e => e.action), ["connect", "check", "share", "handoff", "unshare", "read", "revoke"]);
  assert.ok(!JSON.stringify(history).includes("csv") && !JSON.stringify(history).includes(file));
  await denied();
  registry("connect", "notes", "--file", file, "--fact", "format", "--values", "csv,json");
  await share();
  await denied();
  const active = await run({ ...task, app_fact: fact });
  registry("connect", "unrelated", "--file", file, "--fact", "format", "--values", "csv,json");
  assert.equal((await call(client, "get_result", { ...poll, job_id: active.job_id })).structuredContent.answer, "private-echo:csv");
  // Revoke while get_result is waiting on a provider that already read the fact.
  const delayed = (await call(client, "ask_agent", { ...task, task: "pause-for-revocation", app_fact: fact })).structuredContent;
  const waiting = call(client, "get_result", { ...poll, job_id: delayed.job_id, wait_seconds: 12 });
  for (let i = 0; i < 250 && !readFileSync(capture, "utf8").includes("pause-for-revocation"); i++) await sleep(20);
  assert.match(readFileSync(capture, "utf8"), /pause-for-revocation/);
  registry("revoke", "notes");
  writeFileSync(capture + ".release", "");
  const revoked = await waiting;
  assert.equal(revoked.isError, true);
  assert.match(revoked.content[0].text, /unavailable under the current project policy/);
  assert.doesNotMatch(JSON.stringify(revoked), /private-echo|csv/);
  assert.ok((await call(client, "get_result", { ...poll, job_id: active.job_id })).isError);
  assert.deepEqual((await call(replay, "get_result", poll)).structuredContent, summary);

  // A failed publication must never expose a speculative grant cursor.
  let published = false;
  const collision = { record(decide) {
    decide([{ action: "connect", app: "notes", file, fact: "format", values: ["csv"] },
      { action: "share", app: "notes", recipient: "claude" }]);
    decide([]);
  } };
  assert.throws(() => readGrantedFact(collision, "notes", "format", "claude", () => { published = true; }), /No active grant/);
  assert.equal(published, false);

  writeFileSync(auth, JSON.stringify({ loggedIn: true, authMethod: "apiKey", apiProvider: "other" }));
  writeFileSync(capture, "untouched");
  assert.equal((await run(task)).status, "failed");
  assert.equal(readFileSync(capture, "utf8"), "untouched");
} finally {
  await Promise.all(clients.map(c => c.close()));
  rmSync(tmp, { recursive: true, force: true });
}
console.log("Role setup, project binding, direct auth, app permissions and local history checks passed.");
