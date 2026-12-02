import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProcess, terminateActiveRuns } from '../src/process-runner.mjs';
import { writeCheckpoint } from '../src/stepledger.mjs';

const dir=mkdtempSync(join(tmpdir(),'relay-shutdown-'));
try {
  // This prompt exceeds typical pipe capacity, and the worker never reads it.
  // Exit and EPIPE may arrive in either order; neither may produce success.
  for (let i=0;i<8;i++) {
    await assert.rejects(runProcess(process.execPath,['-e',"process.stdin.once('readable',()=>process.exit(0))"],dir,{
      stdinText:'x'.repeat(5_000_000),timeoutMilliseconds:5000,reportInterruption:true
    }), e=>e.workerOutcomeUnknown===true, 'an incomplete prompt must have an unknown worker outcome');
  }
  // Exercise the actual StepLedger retry loop during shutdown. The first CLI
  // waits forever after recording its launch; shutdown must prevent a retry.
  const attempts=join(dir,'checkpoint-attempts');
  const ledger=join(dir,'ledger');
  writeFileSync(ledger,`#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(attempts)},'1');setInterval(()=>{},1000);\n`,{mode:0o700});
  const checkpoint=writeCheckpoint({root:dir,target:'codex',stepLedgerCli:ledger},'fixture-job','review','start');
  const deadline=Date.now()+5000;
  while (!existsSync(attempts) && Date.now()<deadline) await new Promise(r=>setTimeout(r,20));
  assert.ok(existsSync(attempts),'checkpoint did not start');
  terminateActiveRuns('fixture shutdown',true);
  assert.equal((await checkpoint).status,'unconfirmed');
  assert.equal(readFileSync(attempts,'utf8'),'1','checkpoint retried after shutdown');
  const marker=join(dir,'unexpected-worker');
  await assert.rejects(runProcess(process.execPath,['-e',`require('fs').writeFileSync(${JSON.stringify(marker)},'started')`],dir,{
    timeoutMilliseconds:5000
  }),/shutting down/);
  assert.equal(existsSync(marker),false,'a new worker started after shutdown');
  console.log('PASS incomplete stdin reports unknown; shutdown prevents later process launch');
} finally {rmSync(dir,{recursive:true,force:true});}
