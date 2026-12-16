// Private macOS handoff between stdio adapters. Never bind an IP address.
import { createServer } from "node:net";
import { createHash, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync,
  readSync, realpathSync, statSync
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";

function requireMatch(ok) {
  if (!ok) throw new Error("Shared Relay registration unavailable.");
}

function privateEntry(path, mode, directory = false) {
  const st = lstatSync(path);
  requireMatch(st.uid === process.getuid() && (st.mode & 0o7777) === mode &&
    (directory ? st.isDirectory() : st.isFile() && st.nlink === 1));
  return st;
}

// Hash executable bytes on first use. Never accept a different file generation.
function fileGuard(files) {
  const generations = new Map();
  return () => {
    for (const [path, [real, digest]] of Object.entries(files)) {
      const st = statSync(path, { bigint: true });
      requireMatch(realpathSync.native(path) === real && st.isFile() && !(st.mode & 0o022n));
      const key = [st.dev, st.ino, st.size, st.ctimeNs, st.mtimeNs].join("/");
      if (generations.has(path)) {
        requireMatch(generations.get(path) === key);
        continue;
      }
      const hash = createHash("sha256");
      const block = Buffer.allocUnsafe(512 * 1024);
      const fd = openSync(path, "r");
      try {
        let length;
        while ((length = readSync(fd, block)) > 0) hash.update(block.subarray(0, length));
      } finally { closeSync(fd); }
      requireMatch(hash.digest("hex") === digest);
      generations.set(path, key);
    }
  };
}

export function sharedScope(version, args, configPath) {
  // Decide shared mode before stock selection. A near miss never falls back.
  const flags = args.filter(arg => arg.startsWith("--shared"));
  if (!flags.length) {
    requireMatch(process.env.RELAY_SCOPE === undefined && process.env.RELAY_LEASE === undefined);
    return;
  }
  requireMatch(flags.length === 1 && flags[0] === "--shared");
  const packed = process.env.RELAY_SCOPE;
  const key = createHash("sha256").update(packed).digest("hex");
  const spec = JSON.parse(packed);
  requireMatch(process.platform === "darwin" && spec.version === version &&
    spec.server === fileURLToPath(import.meta.url) && spec.env.AGENT_RELAY_CONFIG === configPath &&
    args.at(-2) === "--shared" && args.at(-1) === key &&
    JSON.stringify(spec.args) === JSON.stringify(args.slice(0, -2)));
  requireMatch(/^[0-9a-f]{64}$/.test(spec.config) &&
    spec.files[spec.node][0] === realpathSync.native(process.execPath) && spec.files[spec.server] &&
    spec.files[spec.bridge] && spec.files[spec.parent]);
  const base = "/private/tmp/relay-" + process.getuid();
  const dir = join(base, key.slice(0, 40));
  const checkFiles = fileGuard(spec.files);
  const verify = () => {
    privateEntry(base, 0o700, true);
    privateEntry(dir, 0o700, true);
    const lease = privateEntry(join(dir, "lease"), 0o600);
    const held = fstatSync(Number(process.env.RELAY_LEASE));
    requireMatch(held.dev === lease.dev && held.ino === lease.ino);
    requireMatch(process.cwd() === dir && realpathSync.native(configPath) === configPath);
    privateEntry(configPath, 0o600);
    privateEntry(join(configPath, ".."), 0o700, true);
    for (const [name, value] of Object.entries(spec.env)) requireMatch(process.env[name] === value);
    checkFiles();
  };
  verify();
  return { dir, verify, spec };
}

function checkPeer(socket, spec, deadline) {
  const bridge = spec.files[spec.bridge][0];
  const parent = spec.files[spec.parent][0];
  const opts = () => {
    const timeout = Math.min(2000, Math.floor(deadline - performance.now()) - 100);
    requireMatch(timeout > 0);
    return { encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 65536 };
  };
  // spawnSync needs the numeric descriptor, not a libuv stream handle.
  const fd = socket._handle?.fd;
  requireMatch(Number.isInteger(fd) && fd > 2);
  let pid = Number(execFileSync(bridge, ["--accept", bridge, parent],
    { ...opts(), stdio: [fd, "pipe", "ignore"] }).trim());
  requireMatch(Number.isSafeInteger(pid) && pid > 1);
  for (let i = 0; i < 32 && pid > 1; i++) {
    const line = execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "ppid=,command="], opts());
    const match = line.trim().match(/^(\d+)\s+([\s\S]+)$/);
    requireMatch(match && !/router\/(src|dist)\/server\.mjs(?:\s|$)/.test(match[2]));
    pid = Number(match[1]);
  }
  requireMatch(pid === 1);
}

export function share(scope, openChannel) {
  const { dir, spec, verify } = scope;
  const endpoint = join(dir, "ipc");
  const file = join(dir, "nonce");
  privateEntry(file, 0o600);
  const nonce = readFileSync(file);
  requireMatch(nonce.length === 32);
  let channels = 0;
  let retiring = false;
  let timer;
  function idle() {
    if (channels || retiring) return;
    timer = setTimeout(retire, 15000);
  }
  // Retire only under LOCK_EX on admission. The flock stays on this fd after the helper exits.
  function retire() {
    let fd;
    try {
      const st = privateEntry(join(dir, "admission"), 0o600);
      fd = openSync(join(dir, "admission"), constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const held = fstatSync(fd);
      requireMatch(held.isFile() && held.dev === st.dev && held.ino === st.ino);
      execFileSync("/usr/bin/python3", ["-I", "-B", "-S", "-c", "import fcntl;fcntl.flock(0,fcntl.LOCK_EX|fcntl.LOCK_NB)"],
        { stdio: [fd, "ignore", "ignore"], env: {}, timeout: 1000, killSignal: "SIGKILL" });
    } catch {
      if (fd !== undefined) closeSync(fd);
      return idle();
    }
    retiring = true;
    listener.close();
    closeSync(Number(process.env.RELAY_LEASE));
    closeSync(fd);
  }
  const listener = createServer({ pauseOnConnect: true }, socket => {
    socket.on("error", () => socket.destroy());
    if (retiring || channels >= 32) return socket.destroy();
    clearTimeout(timer);
    channels++;
    let channel;
    let handle;
    const deadline = performance.now() + 4000;
    const timeout = setTimeout(() => socket.destroy(), 4000);
    socket.once("close", async () => {
      clearTimeout(timeout);
      channel?.stop();
      await handle?.close().catch(() => {});
      await channel?.drain();
      channels--;
      idle();
    });
    function authenticate() {
      const token = socket.read(32);
      if (!token) return;
      socket.off("readable", authenticate);
      try {
        requireMatch(token.length === nonce.length && timingSafeEqual(nonce, token));
        verify();
        checkPeer(socket, spec, deadline);
        clearTimeout(timeout);
        channel = openChannel();
        const transport = new StdioServerTransport(socket, socket, { maxBufferSize: 2 * 1024 * 1024 });
        handle = serveStdio(channel.factory, { transport, onerror: () => socket.destroy() });
        requireMatch(performance.now() < deadline);
        socket.write("+");
        socket.resume();
      } catch { socket.destroy(); }
    }
    socket.on("readable", authenticate);
  });
  // Bind owner-only. A later chmod would leave a 0700 socket that bridges and stale cleanup refuse.
  // Unix listen binds synchronously on the main thread, so the narrow umask covers only this socket.
  const mask = process.umask(0o177);
  try {
    listener.listen({ path: endpoint, backlog: 32 }, () => {
      const st = lstatSync(endpoint);
      if (st.uid === process.getuid() && st.isSocket() && (st.mode & 0o7777) === 0o600) return idle();
      retiring = true;
      listener.close();
    });
  } finally { process.umask(mask); }
}
