import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";

const sign = (key, value) => createHmac("sha256", Buffer.from(key, "hex")).update(value).digest("hex");
const sensitive = /^(?:\.|id_|.*(?:credential|secret|password|token|private[_-]?key)|.*\.(?:key|pem|p12|pfx|jks|kdbx)$)/i;
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const plain = value => typeof value === "string" && value.isWellFormed() &&
  value.trim() !== "" && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);

// Caller declarations take the exact shape {path, label}. Labels are counted in Unicode code points.
export function validateInputs(entries) {
  validate(entries, true);
}

function validate(entries, exact = false) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 16) throw new Error("Declare 1 to 16 inputs.");
  const seen = new Set();
  for (const [i, entry] of entries.entries()) {
    const shaped = entry !== null && typeof entry === "object" && !Array.isArray(entry) &&
      (!exact || Object.keys(entry).sort().join() === "label,path");
    const { path, label } = shaped ? entry : {};
    if (!shaped || !plain(path) || Buffer.byteLength(path) > 256 || /\\/.test(path) ||
        path.split("/").some(part => !part || part === "." || part === ".." || sensitive.test(part)) ||
        seen.has(path) || !plain(label) || [...label].length > 80) {
      throw new Error("Invalid review input " + (i + 1) + ".");
    }
    seen.add(path);
  }
}

// Node cannot open a child relative to a directory descriptor. Use a fixed,
// isolated POSIX helper for one bounded batch. No paths on the command line.
const reader = String.raw`
import os, sys, json, hashlib, stat
from contextlib import ExitStack

root, dev, ino, paths = json.load(sys.stdin)
remaining = 4 * 1024 * 1024
seen = set()
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
def key(s):
    return s.st_dev, s.st_ino
def meta(s):
    return key(s), s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_nlink
def require(condition):
    if not condition:
        raise ValueError()
def sample(path):
    global remaining
    with ExitStack() as stack:
        def opened(name, mode, parent=None):
            fd = os.open(name, flags | mode, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd
        directory = opened(root, os.O_DIRECTORY)
        require(key(os.fstat(directory)) == (int(dev), int(ino)))
        chain = [(None, root, directory)]
        parts = path.split("/")
        for i, name in enumerate(parts):
            last = i == len(parts) - 1
            info = os.stat(name, dir_fd=directory, follow_symlinks=False)
            require(stat.S_ISREG(info.st_mode) if last else stat.S_ISDIR(info.st_mode))
            child = opened(name, 0 if last else os.O_DIRECTORY, directory)
            require(key(info) == key(os.fstat(child)))
            chain.append((directory, name, child))
            directory = child
        before = os.fstat(child)
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and key(before) not in seen)
        seen.add(key(before))
        size = before.st_size
        require(0 <= size <= min(1024 * 1024, remaining))
        h = hashlib.sha256()
        while size:
            block = os.read(child, min(65536, size))
            require(len(block) > 0)
            size -= len(block)
            remaining -= len(block)
            h.update(block)
        require(meta(os.fstat(child)) == meta(before))
        for parent, name, fd in chain:
            current = os.stat(name, dir_fd=parent, follow_symlinks=False)
            require(key(current) == key(os.fstat(fd)))
        require(meta(current) == meta(before))
        return h.hexdigest()

results = []
for path in paths:
    try:
        results.append(dict(ok=True, sha256=sample(path)))
    except (ValueError, OSError):
        results.append(dict(ok=False))
print(json.dumps(results))
`;

function sample(root, entries, key) {
  const missing = entries.map(() => null);
  if (!entries.length) return missing;
  if (process.platform === "win32") return missing;
  try {
    const stat = lstatSync(root, { bigint: true });
    if (!stat.isDirectory()) return missing;
    const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-c", reader], {
      cwd: "/", env: {}, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 8192,
      input: JSON.stringify([root, String(stat.dev), String(stat.ino), entries.map(e => e.path)])
    });
    if (result.error || result.status !== 0) return missing;
    const rows = JSON.parse(result.stdout);
    if (!Array.isArray(rows) || rows.length !== entries.length) return missing;
    return rows.map(r => r?.ok === true && digest(r.sha256) ? sign(key, r.sha256) : null);
  } catch { return missing; }
}

// Accept a bounded subset of Codex events. Never execute or tokenize shell text.
// Absolute paths are required because command events do not attest a working directory.
const singleRead = /^\/bin\/(?:zsh|bash) -lc '\/bin\/cat (")?(\/[A-Za-z0-9._/-]+)\1'$/;

export function observeRead(reads, root, event) {
  const item = event?.item;
  if (event?.type !== "item.completed" || item?.type !== "command_execution" ||
      item.status !== "completed" || item.exit_code !== 0 || typeof item.command !== "string") return;
  const match = singleRead.exec(item.command);
  if (!match || match[0] !== item.command || !match[2].startsWith(root + "/")) return;
  const path = match[2].slice(root.length + 1);
  if (!path || Buffer.byteLength(path) > 256 ||
      path.split("/").some(part => !part || part.startsWith("-") || sensitive.test(part))) return;
  if (!reads.has(path) && reads.size >= 16) return;
  const output = item.aggregated_output;
  const valid = typeof output === "string" && output.isWellFormed() && !/[\0\uFFFD]/.test(output) &&
    Buffer.byteLength(output) <= 1024 * 1024;
  const hash = valid ? createHash("sha256").update(output).digest("hex") : null;
  // Never let a later good read hide an earlier conflict.
  reads.set(path, reads.has(path) && reads.get(path) !== hash ? null : hash);
}

export function beginTracking(root, inputs = []) {
  const key = randomBytes(32).toString("hex");
  if (inputs.length) validateInputs(inputs);
  const hashes = sample(root, inputs, key);
  if (hashes.includes(null)) throw new Error("One or more declared inputs are unavailable.");
  return { key, declared: inputs.map(({ path, label }, i) => ({ path, label, before: hashes[i] })) };
}

export function finishTracking(receipt, tracking, reads = new Map()) {
  const { key, declared } = tracking;
  const files = new Map(declared.map(entry => [entry.path, { ...entry, source: "declared" }]));
  for (const [path, hash] of reads) {
    if (!files.has(path) && files.size >= 16) continue;
    const file = files.get(path) ?? { path, label: "file review" };
    file.source = file.before ? "both" : "observed";
    file.observed = hash && sign(key, hash);
    files.set(path, file);
  }
  const list = [...files.values()];
  const hashes = sample(receipt.project_root, list, key);
  const entries = [];
  for (const [i, file] of list.entries()) {
    const { path, label, source, observed, before } = file;
    const end = hashes[i];
    // An inaccessible path from an event could itself be an unsafe link.
    if (!end && !before) continue;
    const uncertain = !end || (before !== undefined && before !== end) ||
      (observed !== undefined && observed !== end);
    entries.push({ path, label, source, end, uncertain });
  }
  return { entries, tag: sign(key, JSON.stringify([receipt.job_id, receipt.project_root, entries])) };
}

// Compute on authorized delivery. Never expose the private record, even on failure.
export function withFreshness(receipt, tracking, evidence) {
  if (receipt.status !== "completed") return receipt;
  const report = (status, entries = []) => ({ ...receipt, freshness: { status, coverage: "partial", entries } });
  if (!tracking && !evidence) return report("untracked");
  try {
    const { entries, tag } = evidence;
    const { key } = tracking;
    if (!digest(key) || !Array.isArray(entries) ||
        tag !== sign(key, JSON.stringify([receipt.job_id, receipt.project_root, entries]))) return report("uncertain");
    if (!entries.length) return report("untracked");
    validate(entries);
    const current = sample(receipt.project_root, entries, key);
    const files = entries.map(({ path, label, source, end, uncertain }, i) => {
      const now = uncertain || !digest(end) ? "uncertain" : !current[i] ? "unavailable" :
        current[i] === end ? "unchanged" : "changed";
      return { path, label, source, now, ...(now !== "unchanged" && { next_check: "Re-review '" + label + "' (" + path + ")" }) };
    });
    const status = ["uncertain", "unavailable", "changed", "unchanged"].find(s => files.some(f => f.now === s));
    return report(status, files);
  } catch { return report("uncertain"); }
}
