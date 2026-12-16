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

// StepLedger binds its immediate parent. This bootstrap becomes the worker by
// exec, retaining the same PID and kernel start time. No shell or task argv.
// The child waits for a one-byte acknowledgement before exec so a failed bind,
// abandoned pipe or cancellation during registration cannot launch Claude.
const bindThenExec = String.raw`
import hashlib, json, os, subprocess, sys

cli, root, job, home, pins, binary, *args = sys.argv[1:]
pins = json.loads(pins)

def verify():
    # Shared brokers pin executable bytes. The second bind attempt must not
    # run a replacement CLI, even after an ambiguous first response.
    for path, (real, digest) in zip((cli, binary), pins):
        if os.path.realpath(path) != real or os.stat(path).st_mode & 0o022:
            sys.exit(1)
        h = hashlib.sha256()
        with open(path, "rb") as source:
            for block in iter(lambda: source.read(524288), b""):
                h.update(block)
        if h.hexdigest() != digest:
            sys.exit(1)

env = {"HOME": os.environ["HOME"], "PATH": "/usr/bin:/bin"}
if home:
    env["STEPLEDGER_HOME"] = home
event = job + "-started"
cmd = [cli, "--project", root, "--json", "bind-worker", "--run", job, "--event", event]
for attempt in range(2):
    try:
        verify()
        child = subprocess.Popen(cmd, cwd=os.path.dirname(cli), env=env,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL)
        with child:
            data = child.stdout.read(16385)
            if len(data) > 16384:
                child.kill()
                break
            code = child.wait()
        if code == 75:
            continue
        if code:
            break
        reply = json.loads(data.decode("utf-8"))
        if (type(reply) is dict and type(reply.get("schema_version")) is int
            and reply["schema_version"] == 1 and reply.get("project") == root
            and reply.get("event_id") == event and reply.get("run_id") == job
            and type(reply.get("created")) is bool):
            print("bound", flush=True)
            if os.read(0, 1) != b"+" or os.getcwd() != root:
                sys.exit(1)
            verify()
            os.execv(binary, [binary, *args])
    except (ValueError, RecursionError):
        continue
    except OSError:
        break
print("failed", flush=True)
sys.exit(1)
`;

export async function runBoundClaude(identity, jobId, binary, args, options, files, verifyRegistration) {
  const home = process.env.STEPLEDGER_HOME || "";
  if (!identity.stepLedgerCli || !jobId || identity.cwd !== identity.root ||
      !isAbsolute(binary) || (home && !isAbsolute(home))) {
    throw new Error("StepLedger worker registration is not configured for this launch.");
  }
  const pins = files ? [files[identity.stepLedgerCli], files[binary]] : [];
  if (pins.some(pin => !Array.isArray(pin) || pin.length !== 2)) {
    throw new Error("Worker executable is not pinned.");
  }
  verifyRegistration?.();
  const command = ["-I", "-B", "-S", "-c", bindThenExec, identity.stepLedgerCli,
    identity.root, jobId, home, JSON.stringify(pins), binary, ...args];
  const result = await runProcess("/usr/bin/python3", command, identity.cwd, {
    ...options,
    stdinText: "+" + options.stdinText,
    startupTimeoutMilliseconds: 70_000,
    validateFirstLine(line) {
      verifyRegistration?.();
      options.signal?.throwIfAborted();
      if (line !== "bound") throw new Error("StepLedger worker registration failed before dispatch.");
    }
  });
  return { ...result, stdout: result.stdout.slice("bound\n".length) };
}
