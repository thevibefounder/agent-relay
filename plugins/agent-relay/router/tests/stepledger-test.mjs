import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { createJobs } from "../src/jobs.mjs";
import { loadConfig, resolveDelegation } from "../src/config.mjs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { jobStore } from "../src/job-store.mjs";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "relay-ledger-")));
const root = join(base, "checkout");
const policy = join(base, "policy");
const cli = join(base, "fixture");
const config = join(policy, "config.json");
const control = join(base, "control");
const log = join(base, "requests");
mkdirSync(root); mkdirSync(policy, { mode: 0o700 });
const project = { id: "sample", root, agents: [{ id: "worker", target: "claude", role: "reviewer", can_write: false }] };
function identity(settings) {
  writeFileSync(config, JSON.stringify({ version: 2, projects: [{ ...project, ...settings }] }), { mode: 0o600 });
  return resolveDelegation(loadConfig(config), "claude", { project_id: "sample", agent_id: "worker" });
}
writeFileSync(cli, `#!${process.execPath}
const fs = require("node:fs");
const [flag, root, json, command] = process.argv.slice(2);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const behavior = fs.readFileSync(${JSON.stringify(control)}, "utf8");
const record = {root, command, input};
const log = ${JSON.stringify(log)};
const prior = fs.existsSync(log) ? fs.readFileSync(log,"utf8") : "";
fs.appendFileSync(log, JSON.stringify(record)+"\\n");
if (process.env.RELAY_PRIVATE_TEST || flag !== "--project" || json !== "--json") process.exit(1);
if (behavior === "pause-" + (input.state || command)) {
  const barrier = ${JSON.stringify(base)} + "/release-" + behavior;
  const timeout = Date.now() + 5000;
  while (!fs.existsSync(barrier) && Date.now() < timeout) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  if (!fs.existsSync(barrier)) process.exit(1);
  if (input.state === "started") process.exit(3);
}
if (behavior === "permanent") process.exit(2);
if (command === "start") {
  if (behavior === "busy-start" && !prior.includes(input.run_id)) {
    console.error(JSON.stringify({schema_version:1, error_code:"storage_busy"}));
    process.exit(75);
  }
  if (behavior === "lost-response") process.exit(75);
}
if (input.state && input.state !== "started") {
  if (behavior === "storage") process.exit(3);
  if (behavior === "busy" && !prior.includes(input.event_id)) process.exit(75);
}
console.log(JSON.stringify({schema_version:1,project:root,created:true,...input}));
`, { mode: 0o700 });
function rows() { return readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)); }
let runs = 0;
const jobs = createJobs(async () => { runs++; return { ok: true, answer: "PRIVATE_ANSWER" }; });
async function review(settings, behavior) {
  writeFileSync(control, behavior);
  const receipt = jobs.start({ identity: identity(settings), mode: "review", task: "PRIVATE_PROMPT" });
  return jobs.result(receipt.job_id, 30);
}
const enabled = { stepledger_cli: cli };
process.env.RELAY_PRIVATE_TEST = "PRIVATE_CREDENTIAL";
try {
  assert.equal((await review({}, "")).status, "completed");
  assert.ok(!existsSync(log));
  assert.throws(() => identity({ stepledger_cli: "relative" }), /absolute/);
  const local = join(root, "..tool");
  writeFileSync(local, ""); chmodSync(local, 0o700);
  assert.throws(() => identity({ stepledger_cli: local }), /outside/);
  let receipt = await review(enabled, "busy");
  assert.equal(receipt.checkpoint.status, "saved");
  assert.deepEqual(rows().map(r => r.input.state || r.command), ["start", "started", "completed", "completed"]);
  assert.deepEqual(rows()[2], rows()[3]);
  assert.ok(rows().every(r => r.root === root && r.input.run_id === receipt.job_id));
  receipt = await review(enabled, "permanent");
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.checkpoint.code, "invalid_input");
  assert.equal(rows().length, 5);
  assert.equal(runs, 2);
  receipt = await review(enabled, "storage");
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.can_continue, false);
  assert.equal(receipt.checkpoint.code, "storage_error");
  assert.deepEqual(receipt.checkpoint.input, rows().at(-1).input);
  assert.equal(runs, 3);
  // A writer remains exclusive while its terminal checkpoint is in flight.
  writeFileSync(control, "pause-completed");
  const writer = jobs.start({ identity: identity(enabled), mode: "edit", task: "PRIVATE_PROMPT" });
  const checkpointDeadline = Date.now() + 4000;
  while (!rows().some(r => r.input.run_id === writer.job_id && r.input.state === "completed")) {
    assert.ok(Date.now() < checkpointDeadline, "terminal checkpoint did not start");
    await sleep(10);
  }
  assert.equal((await jobs.result(writer.job_id, 0)).status, "running");
  assert.throws(() => jobs.start({ identity: identity(enabled), mode: "edit", task: "SECOND" }), /already has an Agent Relay writer/);
  writeFileSync(join(base, "release-pause-completed"), "");
  assert.equal((await jobs.result(writer.job_id, 30)).status, "completed");
  // Inject an exceptional terminal-checkpoint setup after the worker returns.
  writeFileSync(control, "");
  const exceptionalIdentity = identity(enabled);
  const exceptional = createJobs(async () => {
    exceptionalIdentity.stepLedgerCli = null;
    return { ok: true, answer: "done" };
  });
  const exceptionalJob = exceptional.start({ identity: exceptionalIdentity, mode: "edit", task: "test" });
  const exceptionalReceipt = await exceptional.result(exceptionalJob.job_id, 30);
  assert.equal(exceptionalReceipt.status, "unknown");
  assert.equal(exceptionalReceipt.can_continue, false);
  assert.equal(exceptionalReceipt.checkpoint.status, "unconfirmed");
  assert.equal(exceptionalReceipt.inspect_worktree, true);
  // A failed durable result save keeps the writer lock and reports unknown.
  const originalFsync = fs.fsyncSync;
  const storageIdentity = identity(enabled);
  const saveFailure = createJobs(async () => {
    fs.fsyncSync = () => { throw new Error("synthetic fsync failure"); };
    syncBuiltinESMExports();
    return { ok: true, answer: "done" };
  });
  const failedSave = saveFailure.start({ identity: storageIdentity, mode: "edit", task: "test" });
  const lockPath = join(realpathSync.native("/tmp"), `agent-relay-writers-${process.getuid?.() ?? "local"}`, createHash("sha256").update(root).digest("hex"));
  try {
    const uncertain = await saveFailure.result(failedSave.job_id, 30);
    assert.equal(uncertain.status, "unknown");
    assert.equal(uncertain.can_continue, false);
    assert.match(uncertain.recovery_error, /could not be confirmed/);
    assert.equal(existsSync(lockPath), true);
    assert.throws(() => jobs.start({ identity: identity(enabled), mode: "edit", task: "SECOND" }), /already has an Agent Relay writer/);
  } finally {
    fs.fsyncSync = originalFsync;
    syncBuiltinESMExports();
  }
  const recovered = jobStore(policy, storageIdentity.projectId, root, storageIdentity.host).recover(failedSave.job_id);
  assert.equal(recovered.receipt.status, "unknown");
  rmSync(lockPath, { force: true });
  // A published result is still unknown until its release record exists.
  const store = jobStore(policy, storageIdentity.projectId, root, storageIdentity.host);
  const recordId = "11111111-1111-4111-8111-111111111111";
  const stored = { job_id: recordId, project_root: root, mode: "edit", status: "completed", can_continue: true };
  store.start(stored, storageIdentity);
  store.finish(stored);
  assert.equal(store.recover(recordId).receipt.status, "unknown");
  assert.equal(store.recover(recordId).receipt.can_continue, false);
  store.released(recordId);
  assert.equal(store.recover(recordId).receipt.status, "completed");
  for (const phase of ["start", "started"]) {
    const behavior = "pause-" + phase;
    writeFileSync(control, behavior);
    const { job_id: id } = jobs.start({ identity: identity(enabled), mode: "review", task: "PRIVATE_PROMPT" });
    const deadline = Date.now() + 4000;
    while (!rows().some(r => r.input.run_id === id && (r.input.state || r.command) === phase)) {
      assert.ok(Date.now() < deadline, "checkpoint subprocess did not reach " + phase);
      await sleep(10);
    }
    assert.equal(jobs.cancel(id).status, "cancelling");
    writeFileSync(join(base, "release-" + behavior), "");
    const cancelled = await jobs.result(id, 30);
    assert.equal(cancelled.status, "cancelled");
    const states = rows().filter(r => r.input.run_id === id).map(r => r.input.state || r.command);
    if (phase === "start") {
      assert.deepEqual(states, ["start", "started", "cancelled"]);
      assert.deepEqual(cancelled.checkpoint, { status: "saved", phase: "cancelled" });
    } else {
      assert.deepEqual(states, ["start", "started"]);
      assert.equal(cancelled.checkpoint.code, "storage_error");
      assert.equal(cancelled.checkpoint.input.event_id, id + "-started");
    }
    assert.equal(runs, 4, "cancelling during a checkpoint must prevent worker launch");
  }
  receipt = await review(enabled, "busy-start");
  assert.equal(receipt.status, "completed");
  const retried = rows().filter(r => r.input.run_id === receipt.job_id);
  assert.deepEqual(retried.map(r => r.input.state || r.command), ["start", "start", "started", "completed"]);
  assert.deepEqual(retried[0], retried[1]);
  receipt = await review(enabled, "lost-response");
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.checkpoint.code, "unconfirmed_response");
  const uncertain = rows().filter(r => r.input.run_id === receipt.job_id);
  assert.equal(uncertain.length, 2);
  assert.deepEqual(uncertain[0], uncertain[1]);
  assert.equal(runs, 5);
  assert.doesNotMatch(readFileSync(log, "utf8"), /PRIVATE_/);
  console.log("PASS opt-in, exact roots, privacy, receipt separation, bounded same-ID retry and fail-closed dispatch");
} finally {
  delete process.env.RELAY_PRIVATE_TEST;
  rmSync(base, { recursive: true, force: true });
}
