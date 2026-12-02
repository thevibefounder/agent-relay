#!/usr/bin/env node

import { fixtureCli } from "./fixture-cli.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "../src/process-runner.mjs";

const fake = fileURLToPath(new URL("./fatal-cleanup-fake-cli.mjs", import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), "agent-relay-process-test-"));

const earlyExit = await runProcess(process.execPath, ["-e", "process.exit(17)"], temporary, {
  timeoutMilliseconds: 5000, stdinText: "x".repeat(200000)
}).then(value => value, error => error);
if (earlyExit instanceof Error) assert.match(earlyExit.message, /prompt delivery (failed|was not confirmed)|EPIPE/);
else assert.equal(earlyExit.code, 17); // Exit can race a delayed stream error.

// A zero-exit parent can leave pipes held open while stdin reports EPIPE.
// The post-exit fallback must not turn that delivery failure into success.
const zeroExitPids = join(temporary, "zero-exit-pids.json");
await assert.rejects(runProcess(process.execPath, [fixtureCli(temporary, fake, { mode: "exit-with-descendant", pidFile: zeroExitPids })], temporary, {
  timeoutMilliseconds: 5000, stdinText: "x".repeat(1000000),
}), /prompt delivery (failed|was not confirmed)|EPIPE/);
const zeroExitOwned = JSON.parse(readFileSync(zeroExitPids, "utf8"));
const zeroExitDeadline = Date.now() + 2000;
while ((isAlive(zeroExitOwned.parent) || isAlive(zeroExitOwned.descendant)) && Date.now() < zeroExitDeadline) await delay(50);
assert.equal(isAlive(zeroExitOwned.parent), false);
assert.equal(isAlive(zeroExitOwned.descendant), false);

const utf8 = await runProcess(process.execPath, [fixtureCli(temporary, fake, { mode: "raw-utf8" })], temporary, {
  timeoutMilliseconds: 5_000,
  maxOutputBytes: 2 * 1024 * 1024
});
assert.equal(utf8.stdout, "🙂漢字".repeat(20_000));

await assertTerminated("timeout", async (pidFile) => {
  await assert.rejects(
    runProcess(process.execPath, [fixtureCli(temporary, fake, { mode: "hang", pidFile })], temporary, {
      timeoutMilliseconds: 100,
    }),
    /exceeded 1 seconds/i
  );
});

await assertTerminated("cancellation", async (pidFile) => {
  const controller = new AbortController();
  const running = runProcess(process.execPath, [fixtureCli(temporary, fake, { mode: "hang", pidFile })], temporary, {
    timeoutMilliseconds: 5_000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(running, /cancelled by the host/i);
});

await assert.rejects(
  runProcess(process.execPath, [fixtureCli(temporary, fake, { mode: "overflow" })], temporary, {
    timeoutMilliseconds: 5_000,
    maxOutputBytes: 1_024
  }),
  /output exceeded 1024 bytes/i
);

// The parent exits on TERM but its descendant ignores TERM. Returning the error
// must not clear the pending SIGKILL or let Node exit before escalation runs.
for (const trigger of ["timeout", "cancellation"]) {
  const pidFile = join(temporary, `parent-exits-${trigger}.json`);
  const controller = new AbortController();
  const running = runProcess(process.execPath, [fixtureCli(temporary, fake, { mode: "exit-on-term", pidFile })], temporary, {
    timeoutMilliseconds: trigger === "timeout" ? 300 : 5000,
    signal: controller.signal,
  });
  if (trigger === "cancellation") setTimeout(() => controller.abort(), 300);
  await assert.rejects(running, /exceeded|cancelled/);
  const pids = JSON.parse(readFileSync(pidFile, "utf8"));
  const deadline = Date.now() + 2000;
  while (isAlive(pids.descendant) && Date.now() < deadline) await delay(50);
  assert.equal(isAlive(pids.parent), false, `${trigger} parent survived`);
  assert.equal(isAlive(pids.descendant), false, `${trigger} TERM-ignoring descendant survived parent exit`);
}

process.stdout.write("Agent Relay process-tree, cancellation, output-cap, and UTF-8 tests passed.\n");

async function assertTerminated(name, run) {
  const pidFile = join(temporary, `${name}.json`);
  await run(pidFile);
  await delay(150);
  const pids = JSON.parse(readFileSync(pidFile, "utf8"));
  assert.equal(isAlive(pids.parent), false, `${name} parent process survived`);
  assert.equal(isAlive(pids.descendant), false, `${name} descendant process survived`);
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error?.code === "ESRCH") return false; throw error; }
}

function delay(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }
