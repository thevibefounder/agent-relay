import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const maxRecordBytes = 16 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function jobStore(configDirectory, projectId, root, host) {
  const scope = createHash("sha256").update(JSON.stringify([projectId, root, host])).digest("hex");
  const directory = join(configDirectory, "jobs-" + scope);

  function file(id, suffix) {
    if (!uuid.test(id)) throw new Error("Invalid job ID.");
    return join(directory, id + "." + suffix + ".json");
  }

  function checkPrivate(stat) {
    if (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077))) {
      throw new Error("Job recovery storage must be private to the operator.");
    }
  }

  function checkDirectory() {
    const stat = lstatSync(directory);
    checkPrivate(stat);
    if (!stat.isDirectory()) throw new Error("Expected a job recovery directory.");
  }

  function read(id, suffix) {
    checkDirectory();
    const fd = openSync(file(id, suffix), constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    try {
      const stat = fstatSync(fd);
      checkPrivate(stat);
      if (!stat.isFile() || stat.size > maxRecordBytes) throw new Error("Invalid job recovery record.");
      return JSON.parse(readFileSync(fd, "utf8"));
    } finally { closeSync(fd); }
  }

  function syncDirectory(path) {
    if (process.platform === "win32") return;
    const fd = openSync(path, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  // A hard link publishes a complete immutable record and never replaces an earlier winner.
  function publish(id, suffix, value) {
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    checkDirectory();
    const data = JSON.stringify(value);
    if (Buffer.byteLength(data) > maxRecordBytes) throw new Error("Job receipt exceeds recovery storage limit.");
    const path = file(id, suffix);
    const tmp = join(directory, randomUUID() + ".tmp");
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
      linkSync(tmp, path);
      syncDirectory(directory);
      syncDirectory(configDirectory);
    } finally {
      closeSync(fd);
      unlinkSync(tmp);
    }
  }

  function recover(id) {
    const start = read(id, "start");
    if (start.receipt?.job_id !== id || start.receipt.project_root !== root) throw new Error("Invalid job start record.");
    try {
      const receipt = read(id, "result");
      if (receipt?.job_id !== id || receipt.project_root !== root) throw new Error("Invalid job receipt.");
      if (receipt.writer_claim_pending) {
        try {
          const released = read(id, "released");
          if (released.job_id !== id) throw new Error("Invalid writer release record.");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          const { writer_claim_pending, ...visible } = receipt;
          return { binding: start.binding, receipt: { ...visible, status: "unknown", can_continue: false,
            recovery_error: "Writer release was not confirmed; inspect the checkout and original job." } };
        }
      }
      const { writer_claim_pending, inputEvidence, ...visible } = receipt;
      return { binding: start.binding, receipt: visible, tracking: start.tracking, evidence: inputEvidence };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return { binding: start.binding, receipt: { ...start.receipt, status: "unknown", can_continue: false } };
    }
  }

  return {
    recover,
    start(receipt, identity, tracking) {
      const binding = { agentId: identity.agentId, target: identity.target, root,
        ephemeral: Boolean(identity.ephemeral), coordinator: identity.coordinator,
        model: identity.model, authMethod: identity.authMethod, appFact: Boolean(identity.appFact) };
      publish(receipt.job_id, "start", { binding, receipt, tracking });
    },
    finish(receipt, inputEvidence) { publish(receipt.job_id, "result", { ...receipt, inputEvidence, ...(receipt.mode === "edit" && { writer_claim_pending: true }) }); },
    released(id) { publish(id, "released", { job_id: id }); },
    claim(parentId, childId) {
      try { publish(parentId, "continuation", { job_id: childId }); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        const winner = read(parentId, "continuation").job_id;
        if (!uuid.test(winner)) throw new Error("Invalid continuation claim.");
        // This child lost before any dispatch. Keep the winner and its start record.
        unlinkSync(file(childId, "start"));
        throw new Error("Continuation already claimed. Inspect the existing job " + winner + ".");
      }
    }
  };
}
