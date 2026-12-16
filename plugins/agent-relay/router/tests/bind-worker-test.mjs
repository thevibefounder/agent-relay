import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { runBoundClaude } from "../src/stepledger.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "bind worker-")));
const cli = join(root, "fixture");
const identity = { root, cwd: root, stepLedgerCli: cli };
const args = ["-e", 'const fs=require("fs");fs.appendFileSync("launches", "1");console.log(JSON.stringify([process.pid,fs.readFileSync(0,"utf8"),process.env.STEPLEDGER_HOME]));'];
async function attempt(id, signal, files, verify) {
  return runBoundClaude(identity, id, process.execPath, args, {
    env: { HOME: root, PATH: process.env.PATH, PRIVATE: "provider-only" },
    signal, timeoutMilliseconds: 5000, stdinText: "private task 🧪", reportInterruption: true
  }, files, verify);
}
try {
  process.env.STEPLEDGER_HOME = root;
  writeFileSync(cli, `#!${process.execPath}
const fs = require("fs"), path = require("path");
const [p,project,j,cmd,r,id,e,event] = process.argv.slice(2);
process.chdir(project);
if(p!=="--project"||j!=="--json"||cmd!=="bind-worker"||r!=="--run"||e!=="--event"||
event!==id+"-started"||process.env.PRIVATE||process.env.STEPLEDGER_HOME!==project||fs.readFileSync(0,"utf8"))process.exit(2);
const retry=fs.existsSync(id);
fs.appendFileSync(id,process.ppid+"\\n");
if (id==="pause") {setInterval(()=>{},500);return;}
if (id==="replace"&&!retry) {
  fs.appendFileSync(process.argv[1],"// changed");
  process.exit(75);
}
if (id==="busy"&&!retry)process.exit(75);
if (id==="permanent")process.exit(2);
if (id==="lost"&&!retry)process.exit(0);
console.log(JSON.stringify({schema_version:1,project,run_id:id,event_id:id==="wrong"?"bad":event,created:!retry}));
`, {mode:0o700});
  for (const id of ["busy","lost","fresh"]) {
    const result = await attempt(id);
    const [pid,task,leak] = JSON.parse(result.stdout);
    assert.equal(task,"private task 🧪");
    assert.equal(leak,null);
    assert.deepEqual(readFileSync(join(root,id),"utf8").trim().split("\n").map(Number),
      id==="fresh"?[pid]:[pid,pid]);
  }
  for (const id of ["wrong","permanent"]) {
    await assert.rejects(attempt(id),/registration failed/);
    assert.equal(readFileSync(join(root,id),"utf8").trim().split("\n").length,id==="wrong"?2:1);
  }
  const controller = new AbortController();
  const pending = assert.rejects(attempt("pause",controller.signal),/cancelled/);
  for(let i=0;i<150&&!existsSync(join(root,"pause"));i++)await wait(20);
  assert(existsSync(join(root,"pause")));
  controller.abort();
  await pending;
  const pin = path => [realpathSync(path),createHash("sha256").update(readFileSync(path)).digest("hex")];
  const files = { [cli]: pin(cli), [process.execPath]: pin(process.execPath) };
  let checks = 0;
  await assert.rejects(attempt("changedPolicy", undefined, files, () => {
    if (++checks === 2) throw new Error("stale policy before ack");
  }), /stale policy before ack/);
  assert.equal(checks, 2);
  await assert.rejects(attempt("wrongProvider", undefined, { ...files, [process.execPath]: pin(cli) }));
  assert(!existsSync(join(root,"wrongProvider")));
  await assert.rejects(attempt("replace", undefined, files));
  assert.equal(readFileSync(join(root,"replace"),"utf8").trim().split("\n").length,1);
  assert.equal(readFileSync(join(root,"launches"),"utf8"),"111");
  console.log("PASS exact PID, isolated stdin and environment, same-process retries, wrong acknowledgement, permanent errors and cancellation");
} finally {
  rmSync(root,{recursive:true,force:true});
}
