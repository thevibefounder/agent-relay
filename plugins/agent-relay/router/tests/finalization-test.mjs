import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createJobs, lockCheckout } from "../src/jobs.mjs";

const original = childProcess.spawnSync;
async function snapshotFailure(failAt) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "relay-finalization-")));
  const lock = join(realpathSync.native("/tmp"), `agent-relay-writers-${process.getuid?.() ?? "local"}`, createHash("sha256").update(root).digest("hex"));
  let calls = 0;
  childProcess.spawnSync = (...args) => {
    if (args[0] === "git" && ++calls === failAt) throw new Error("synthetic Git spawn failure");
    return original(...args);
  };
  syncBuiltinESMExports();
  try {
    const jobs = createJobs(async () => ({ ok: true, answer: "done" }));
    if (failAt === 1) {
      assert.throws(() => jobs.start({ identity: { root, target: "fixture" }, mode: "edit", task: "test" }), /synthetic Git spawn failure/);
      assert.equal(existsSync(lock), false, "initial snapshot exception left the write lock");
    } else {
      const job = jobs.start({ identity: { root, target: "fixture" }, mode: "edit", task: "test" });
      const receipt = await jobs.result(job.job_id, 30);
      assert.equal(receipt.status, "completed");
      assert.equal(receipt.git_after.error, "Git snapshot failed during finalization.");
      assert.equal(receipt.inspect_worktree, true);
      assert.equal(existsSync(lock), false, "final snapshot exception left the write lock");
    }
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
    rmSync(lock, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
}
// A non-Git fixture produces one spawn per snapshot.
await snapshotFailure(1);
await snapshotFailure(2);
const ownershipRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "relay-lock-owner-")));
const lock = join(realpathSync.native("/tmp"), `agent-relay-writers-${process.getuid?.() ?? "local"}`, createHash("sha256").update(ownershipRoot).digest("hex"));
try {
  const release = lockCheckout(ownershipRoot, "first");
  renameSync(lock, lock + ".original");
  writeFileSync(lock, JSON.stringify({ job_id: "second", relay_pid: process.pid }), { mode: 0o600, flag: "wx" });
  assert.throws(release, /ownership changed/);
  assert.equal(existsSync(lock), true, "replaced claim must remain held");
} finally {
  rmSync(lock, { force: true });
  rmSync(lock + ".original", { force: true });
  rmSync(ownershipRoot, { recursive: true, force: true });
}
console.log("PASS initial and final snapshot exception handling");
