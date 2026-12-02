import { dirname, isAbsolute } from "node:path";
import { runProcess } from "./process-runner.mjs";

const exitCodes = new Map([[1, "internal_error"], [2, "invalid_input"], [3, "storage_error"], [75, "storage_busy"]]);

// Payloads contain only Relay-owned lifecycle metadata. In particular, never pass a job receipt or task.
export async function writeCheckpoint(identity, jobId, mode, phase) {
  const command = phase === "start" ? "start" : "record";
  const eventId = jobId + (phase === "started" ? "-started" : "-terminal");
  const input = command === "start"
    ? { run_id: jobId, owner: "agent-relay", goal: mode + " with " + identity.target, definition_of_done: "Worker outcome recorded" }
    : { run_id: jobId, event_id: eventId, step_id: mode, actor: identity.target,
        state: phase === "failed" ? "blocked" : phase, outcome: "Relay worker " + phase };
  const expected = command === "start" ? { run_id: jobId } : { event_id: eventId };
  const args = ["--project", identity.root, "--json", command];
  const env = {};
  for (const key of ["HOME", "USERPROFILE", "SystemRoot", "STEPLEDGER_HOME"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // The wrapper may start Python and Git. Resolve those from the system installation.
  if (process.platform !== "win32") env.PATH = "/usr/bin:/bin";
  if (env.STEPLEDGER_HOME && !isAbsolute(env.STEPLEDGER_HOME)) {
    return { status: "unconfirmed", command, input, code: "invalid_storage_home" };
  }
  const stdinText = JSON.stringify(input);
  let code;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await runProcess(identity.stepLedgerCli, args, dirname(identity.stepLedgerCli), {
        env, stdinText, maxOutputBytes: 16_384, timeoutMilliseconds: 35_000, waitForCleanup: true
      });
      code = exitCodes.get(result.code) || "unconfirmed_response";
      if (result.code === 0) {
        const reply = JSON.parse(result.stdout);
        if (reply?.schema_version === 1 && reply.project === identity.root && typeof reply.created === "boolean" &&
            Object.entries(expected).every(([key, value]) => reply[key] === value)) {
          return { status: "saved", phase };
        }
      } else if (result.code === 75) {
        // A closed stdout can produce exit 75 after commit, without a storage_busy error.
        code = "unconfirmed_response";
        const failure = JSON.parse(result.stderr);
        if (failure?.schema_version === 1 && failure.error_code === "storage_busy") code = "storage_busy";
      } else {
        break;
      }
    } catch (error) {
      code = "unconfirmed_response";
      if (error.code === "ENOENT" || error.code === "EACCES") { code = "cli_unavailable"; break; }
    }
  }
  return { status: "unconfirmed", command, input, code };
}
