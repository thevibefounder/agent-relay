import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function lockPath(root) {
  const temporary = process.platform === "win32" ? tmpdir() : "/tmp";
  const directory = join(realpathSync.native(temporary), `agent-relay-writers-${process.getuid?.() ?? "local"}`);
  return { directory, path: join(directory, createHash("sha256").update(root).digest("hex")) };
}

export function lockCheckout(root, jobId) {
  const { directory, path } = lockPath(root);
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || (process.platform !== "win32" &&
      ((stats.mode & 0o077) !== 0 || stats.uid !== process.getuid()))) {
    throw new Error("Agent Relay writer lock directory must be private.");
  }
  const contents = JSON.stringify({ job_id: jobId, relay_pid: process.pid });
  try { writeFileSync(path, contents, { mode: 0o600, flag: "wx" }); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error(`This checkout already has an Agent Relay writer. Lock: ${path}`);
    throw error;
  }
  const held = lstatSync(path);
  return () => {
    const current = lstatSync(path);
    if (!current.isFile() || current.dev !== held.dev || current.ino !== held.ino || readFileSync(path, "utf8") !== contents) {
      throw new Error("Writer lock ownership changed; refusing to remove it.");
    }
    unlinkSync(path);
  };
}
