import { spawn, spawnSync } from "node:child_process";

const activeRuns = new Set();
let shutdownStarted = false;

export function runProcess(binary, args, cwd, options = {}) {
  const {
    timeoutMilliseconds,
    signal,
    env = process.env,
    stdinText,
    validateFirstLine,
    waitForCleanup = false,
    maxOutputBytes = 2 * 1024 * 1024
  } = options;

  if (shutdownStarted) {
    return Promise.reject(new Error("Agent Relay is shutting down; new processes are disabled."));
  }
  if (signal?.aborted) {
    return Promise.reject(new Error("Delegated run was cancelled by the host."));
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const detached = process.platform !== "win32";
    const child = spawn(binary, args, {
      cwd,
      env,
      detached,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdout = [];
    const stderr = [];
    let awaitingStartup = Boolean(validateFirstLine);
    let startupTimer;
    let outputBytes = 0;
    let settled = false;
    let terminationError;
    let exitSignal;
    let timeoutTimer;
    let forceKillTimer;
    let forceSettleTimer;
    let postExitTimer;
    let groupCleanupTimer;
    let inputDelivered = stdinText === undefined;

    const cleanup = () => {
      clearTimeout(startupTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      // Parent exit must not cancel escalation for TERM-ignoring descendants.
      if (forceKillTimer && !terminationError) clearTimeout(forceKillTimer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      if (postExitTimer) clearTimeout(postExitTimer);
      signal?.removeEventListener("abort", onAbort);
      // Keep a settled run discoverable until its descendant cleanup completes.
      if (!forceKillTimer && !groupCleanupTimer) activeRuns.delete(terminate);
    };

    const settle = (error, code = 1) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.stdin?.destroy();
      if (options.reportInterruption && !awaitingStartup && child.pid && !signal?.aborted && (error || exitSignal)) {
        const interruption = new Error("The worker connection ended without a confirmed outcome.", { cause: error });
        interruption.workerOutcomeUnknown = true;
        rejectPromise(interruption);
        return;
      }
      if (error) {
        rejectPromise(error);
        return;
      }
      resolvePromise({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: stripAnsi(Buffer.concat(stderr).toString("utf8"))
      });
    };

    const terminate = (error, force = false) => {
      // A fatal router exit must escalate pending graceful cleanup too, even
      // after the provider promise settled while descendants were alive.
      if (force) {
        if (forceKillTimer) clearTimeout(forceKillTimer);
        if (forceSettleTimer) clearTimeout(forceSettleTimer);
        if (groupCleanupTimer) clearTimeout(groupCleanupTimer);
        forceKillTimer = groupCleanupTimer = undefined;
        if (processGroupExists(child)) killTree(child, "SIGKILL");
        activeRuns.delete(terminate);
        if (settled) return;
        terminationError ??= error instanceof Error ? error : new Error(String(error));
        forceSettleTimer = setTimeout(() => settle(terminationError), 100);
        forceSettleTimer.unref?.();
        return;
      }
      if (settled || terminationError) return;
      terminationError = error instanceof Error ? error : new Error(String(error));
      killTree(child, "SIGTERM");
      forceKillTimer = setTimeout(() => {
        forceKillTimer = undefined;
        if (processGroupExists(child)) killTree(child, "SIGKILL");
        if (settled) { activeRuns.delete(terminate); return; }
        forceSettleTimer = setTimeout(() => settle(terminationError), 100);
        forceSettleTimer.unref?.();
      }, 1_000);
    };

    const capture = (target, chunk) => {
      if (settled || terminationError) return;
      options.onActivity?.();
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        terminate(new Error(`Delegated output exceeded ${maxOutputBytes} bytes.`));
        return;
      }
      target.push(Buffer.from(chunk));
    };

    const onAbort = () => terminate(new Error("Delegated run was cancelled by the host."));
    activeRuns.add(terminate);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => {
      capture(stdout, chunk);
      if (!awaitingStartup || terminationError || settled) return;
      if (!chunk.includes(10)) return;
      try {
        const startup = Buffer.concat(stdout);
        validateFirstLine(startup.toString("utf8", 0, startup.indexOf(10)));
        awaitingStartup = false;
        clearTimeout(startupTimer);
        child.stdin.end(stdinText, "utf8");
      } catch (error) {
        terminate(error);
      }
    });
    // `finish` confirms bytes were accepted by the local pipe, not that the
    // worker understood or acted on them. An early exit before that signal
    // cannot be reported as a successful delivery.
    child.stdin.once("finish", () => { inputDelivered = true; });
    child.stdin.on("error", (error) => terminate(error));
    child.stderr.on("data", (chunk) => capture(stderr, chunk));
    child.once("error", (error) => settle(error));
    child.once("exit", (code, signalName) => {
      exitSignal = signalName;
      if (!inputDelivered && !terminationError) {
        terminate(new Error("Delegated prompt delivery was not confirmed before worker exit."));
      }
      if (terminationError) {
        if (waitForCleanup && processGroupExists(child)) return;
        settle(terminationError, code ?? 1);
        return;
      }
      killTree(child, "SIGTERM");
      if (processGroupExists(child)) {
        groupCleanupTimer = setTimeout(() => {
          groupCleanupTimer = undefined;
          if (processGroupExists(child)) killTree(child, "SIGKILL");
          if (waitForCleanup) postExitTimer = setTimeout(() => settle(terminationError, code ?? 1), 100);
          else activeRuns.delete(terminate);
        }, 1_000);
        if (waitForCleanup) return;
      }
      postExitTimer = setTimeout(() => settle(terminationError, code ?? 1), 100);
      postExitTimer.unref?.();
    });
    child.once("close", (code) => {
      if (!waitForCleanup || !processGroupExists(child)) settle(terminationError, code ?? 1);
    });

    timeoutTimer = setTimeout(() => {
      terminate(new Error(`Delegated run exceeded ${Math.ceil(timeoutMilliseconds / 1000)} seconds.`));
    }, timeoutMilliseconds);
    timeoutTimer.unref?.();

    if (awaitingStartup) {
      const deadline = options.startupTimeoutMilliseconds ?? 30_000;
      startupTimer = setTimeout(() => terminate(new Error(
        "Provider did not confirm startup within " + deadline / 1000 + " seconds.")), deadline);
      startupTimer.unref?.();
    } else if (stdinText === undefined) child.stdin.end();
    else child.stdin.end(stdinText, "utf8");
  });
}

export function terminateActiveRuns(reason = "Agent Relay is shutting down.", force = true) {
  shutdownStarted = true;
  for (const terminate of [...activeRuns]) terminate(new Error(reason), force);
}

function processGroupExists(child) {
  if (!child.pid) return false;
  if (process.platform === "win32") return true; // No POSIX group probe; retain cleanup fallback.
  try { process.kill(-child.pid, 0); return true; }
  catch (error) { return error?.code !== "ESRCH"; }
}

function killTree(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") {
      if (signal === "SIGKILL") {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        child.kill(signal);
      }
    } else {
      process.kill(-child.pid, signal);
    }
  } catch (error) {
    if (error?.code === "ESRCH") return;
    try { child.kill(signal); } catch { /* Best-effort cleanup during shutdown. */ }
  }
}

function stripAnsi(value) {
  return String(value).replace(/\u001B\[[0-?]*[ -\/]*[@-~]/g, "");
}
