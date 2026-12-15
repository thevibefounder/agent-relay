import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

import { beginTracking, finishTracking, withFreshness } from "./input-freshness.mjs";
import { jobStore } from "./job-store.mjs";
import { writeCheckpoint } from "./stepledger.mjs";
import { lockCheckout } from "./writer-lock.mjs";
import { assertSessionBinding } from "./session-store.mjs";
export { lockCheckout } from "./writer-lock.mjs";

const MAX_JOBS = 64;

export const POLICY_DENIED = "Job unavailable under the current project policy.";

export function statusOnly({ job_id, status, started_at, last_activity_at, elapsed_ms }) {
  return { job_id, status, started_at, last_activity_at, elapsed_ms, can_continue: false };
}

export function createJobs(run, authorized) {
  const jobs = new Map();

  function get(id) {
    const job = jobs.get(id);
    if (!job) throw new Error("Unknown job ID in this Relay connection.");
    return job;
  }

  function start({ identity, mode, task, previousId, inputs }) {
    const store = (identity.stepLedgerCli || identity.ephemeral) && jobStore(dirname(identity.sessionsDirectory), identity.projectId, identity.root, identity.host);
    let session;
    let previous;
    if (previousId) {
      previous = jobs.get(previousId);
      if (!previous && store) {
        const saved = store.recover(previousId);
        previous = { receipt: saved.receipt, identity: saved.binding, finished: true };
      }
      if (!previous) throw new Error("Unknown job ID in this Relay connection.");
      if (previous.identity.ephemeral) throw new Error("Ephemeral reviews cannot be continued. Start a new job.");
      if (previous.store && !store) throw new Error("Job recovery is disabled for this project.");
      if (identity.appFact || previous.identity.appFact) throw new Error("Start a fresh review for an app fact. Fact-bearing sessions cannot be continued.");
      const result = previous.receipt;
      if (previous.receipt.recovery_error || !previous.finished || result.status !== "completed" || !result.session_bound || !result.session_id) {
        throw new Error("Only a completed job with a bound session can be continued.");
      }
      if (previous.identity.root !== identity.root || previous.identity.agentId !== identity.agentId ||
          previous.identity.target !== identity.target || previous.identity.authMethod !== identity.authMethod || previous.identity.model !== identity.model || result.mode !== mode) {
        throw new Error("Continue with the same project, agent and mode.");
      }
      session = result.session_id;
      // Reject obsolete or mismatched provider sessions before recording a
      // continuation claim, acquiring a writer lock, or checkpointing.
      assertSessionBinding(identity.sessionsDirectory, session, identity);
      if ([...jobs.values()].some((job) => !job.finished && job.session === session &&
          job.identity.target === identity.target)) {
        throw new Error("This agent session already has a follow-up in progress.");
      }
    }
    for (const [id, job] of jobs) {
      if (jobs.size < MAX_JOBS) break;
      if (job.finished && !job.continuing && job !== previous) jobs.delete(id);
    }
    if (jobs.size >= MAX_JOBS) throw new Error("Too many active jobs in this Relay connection.");

    const id = randomUUID();
    const release = mode === "edit" ? lockCheckout(identity.root, id) : undefined;
    const controller = new AbortController();
    let before;
    try { before = release ? gitSnapshot(identity.root) : undefined; }
    catch (error) {
      release?.();
      throw error;
    }
    const started = Date.now();
    const job = {
      started, lastActivity: started,
      identity, store,
      controller,
      session,
      finished: false,
      receipt: { job_id: id, started_at: new Date(started).toISOString(), status: "running", agent: identity.target, mode, project_root: identity.root,
        ...(identity.model && { model: identity.model }) }
    };
    const initialReceipt = snapshot(job);
    try {
      if (store) {
        if (identity.trackInputs) job.tracking = beginTracking(identity.root, inputs);
        store.start(initialReceipt, identity, job.tracking);
        if (previousId) store.claim(previousId, id);
      }
    } catch (error) {
      release?.();
      throw error;
    }
    jobs.set(id, job);
    if (previous) previous.continuing = true;
    job.done = (async () => {
      let startedCheckpoint = false;
      try {
        if (identity.stepLedgerCli) {
          for (const phase of ["start", "started"]) {
            const checkpoint = await writeCheckpoint(identity, id, mode, phase);
            job.receipt.checkpoint = checkpoint;
            if (checkpoint.status !== "saved") throw new Error("StepLedger could not confirm the checkpoint before dispatch.");
          }
          startedCheckpoint = true;
          controller.signal.throwIfAborted();
        }
        const result = await run(identity, mode, task, session, controller.signal, () => { job.lastActivity = Date.now(); }, id);
        if (result.ok && job.tracking && authorized(identity)) {
          job.evidence = finishTracking(initialReceipt, job.tracking, result.reads);
        }
        job.receipt = {
          ...job.receipt,
          status: controller.signal.aborted && !result.ok ? "cancelled" : result.ok ? "completed" : result.permission_denials?.length ? "blocked" : "failed",
          answer: result.answer,
          ...(result.auth_status && { auth_status: result.auth_status }),
          exit_code: result.exit_code,
          stderr: result.stderr,
          model: result.model ?? identity.model,
          session_id: result.session_id,
          session_bound: result.session_bound,
          can_continue: Boolean(result.ok && result.session_bound && !identity.appFact),
          session_binding_error: result.session_binding_error,
          permission_denials: result.permission_denials
        };
      } catch (error) {
        job.receipt = {
          ...job.receipt,
          status: controller.signal.aborted ? "cancelled" : error.workerOutcomeUnknown ? "unknown" : "failed",
          can_continue: false,
          error: error.message
        };
      } finally {
        // Do not expose a worker result as terminal while cleanup and the
        // durable terminal checkpoint are still in progress.
        job.finalizing = true;
        if (release) {
          job.receipt.git_before = before;
          try { job.receipt.git_after = gitSnapshot(identity.root); }
          catch { job.receipt.git_after = { error: "Git snapshot failed during finalization." }; }
          job.receipt.inspect_worktree = job.receipt.status !== "completed" || Boolean(job.receipt.git_after.error);
        }
        if (startedCheckpoint && job.receipt.status !== "unknown") {
          try { job.receipt.checkpoint = await writeCheckpoint(identity, id, mode, job.receipt.status); }
          catch { job.receipt.checkpoint = { status: "unconfirmed" }; }
          if (job.receipt.checkpoint.status !== "saved") {
            job.receipt.status = "unknown";
            job.receipt.can_continue = false;
            if (release) job.receipt.inspect_worktree = true;
          }
        }
        let saved = true;
        job.lastActivity = Date.now();
        job.finished = true;
        if (store) {
          // Persist the terminal result before giving another editor the claim.
          // Recovery treats any remaining writer lock as unknown.
          job.finalizing = false;
          try {
            const receipt = snapshot(job);
            // A Claude answer may quote an app fact. Only its status survives reconnect.
            if (identity.target === "claude" && identity.ephemeral && identity.appFact) {
              store.finish({ job_id: id, project_root: identity.root, status: receipt.status,
                can_continue: false, started_at: receipt.started_at, finished_at: receipt.last_activity_at });
            } else {
              store.finish(receipt, job.evidence);
            }
          }
          catch {
            saved = false;
            job.receipt.status = "unknown";
            job.receipt.can_continue = false;
            job.receipt.recovery_error = "Final receipt could not be confirmed in local recovery storage.";
            if (release) job.receipt.inspect_worktree = true;
          }
          job.finalizing = true;
        }
        if (release && saved) {
          try {
            release();
            if (store) store.released(id);
          }
          catch (error) {
            job.receipt.lock_error = error.message;
            job.receipt.status = "unknown";
            job.receipt.can_continue = false;
            job.receipt.inspect_worktree = true;
          }
        }
        if (previous) previous.continuing = false;
        job.finalizing = false;
      }
      return snapshot(job);
    })();
    return initialReceipt;
  }

  function snapshot(job) {
    return { ...job.receipt, ...(job.finalizing && { status: "running" }), last_activity_at: new Date(job.lastActivity).toISOString(),
      elapsed_ms: (job.finished ? job.lastActivity : Date.now()) - job.started };
  }

  function deliver(job, expectedRoot) {
    const receipt = snapshot(job);
    if (!job.identity.ephemeral) return receipt;
    if (!authorized(job.identity) || (expectedRoot !== undefined && expectedRoot !== job.identity.root)) {
      throw new Error(POLICY_DENIED);
    }
    if (!job.finished || job.finalizing || ["unknown", "cancelled"].includes(receipt.status)) return statusOnly(receipt);
    const answer = job.identity.target === "codex" ? withFreshness(receipt, job.tracking, job.evidence) : receipt;
    if (!authorized(job.identity)) throw new Error(POLICY_DENIED);
    return answer;
  }

  async function result(id, waitSeconds, signal, recover, expectedRoot) {
    const job = jobs.get(id);
    if (!job) {
      if (recover) return recover(id);
      throw new Error("Unknown job ID in this Relay connection.");
    }
    if (job.identity.ephemeral && (!authorized(job.identity) ||
        (expectedRoot !== undefined && expectedRoot !== job.identity.root))) throw new Error(POLICY_DENIED);
    if (expectedRoot !== undefined && expectedRoot !== job.identity.root) throw new Error("Expected project root does not match the job.");
    if (job.finished || !waitSeconds || signal?.aborted) return deliver(job, expectedRoot);
    await new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, waitSeconds * 1000);
      signal?.addEventListener("abort", finish, { once: true });
      job.done.then(finish);
    });
    return deliver(job, expectedRoot);
  }

  function cancel(id) {
    const job = get(id);
    if (job.identity.ephemeral && !authorized(job.identity)) throw new Error(POLICY_DENIED);
    if (!job.finished && !job.finalizing) {
      job.receipt = { ...job.receipt, status: "cancelling" };
      job.controller.abort();
    }
    return job.identity.ephemeral ? statusOnly(snapshot(job)) : snapshot(job);
  }

  function drain() {
    return Promise.allSettled([...jobs.values()].map(job => job.done));
  }
  return { start, result, cancel, drain };
}

function gitSnapshot(root) {
  const options = {
    cwd: root, encoding: "utf8", timeout: 3000, maxBuffer: 64 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }
  };
  const git = (...args) => spawnSync("git", ["-c", "core.fsmonitor=false", ...args], options);
  const status = git("status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "--", ".");
  if (status.status !== 0) return { error: "Git status unavailable or exceeds 64 KiB." };
  const diff = git("diff", "--stat", "--no-ext-diff", "--no-textconv", "HEAD", "--", ".");
  return {
    status: status.stdout.trimEnd(),
    diff_stat: diff.status === 0 ? diff.stdout.trimEnd() : undefined
  };
}
