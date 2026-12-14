import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const label = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export function connectionLabel(value) {
  if (typeof value !== "string" || !label.test(value)) throw new Error("Expected a short lowercase identifier.");
  return value;
}

// One journal per exact policy file, project id and canonical root. Only final hard links
// are visible to readers. Competing writers re-evaluate permissions after a collision.
export function connectionStore(configPath, project) {
  const key = createHash("sha256").update(JSON.stringify([configPath, project.id, project.root, project.coordinator])).digest("hex");
  const dir = join(dirname(configPath), "connections-" + key);
  function events() {
    let stat;
    try { stat = lstatSync(dir); }
    catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    if (!stat.isDirectory() || (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
      throw new Error("Connection journal must be a private directory.");
    }
    return readdirSync(dir).filter(n => /^\d{12}\.json$/.test(n)).sort()
      .map(name => JSON.parse(readFileSync(join(dir, name), "utf8")));
  }
  function record(decide) {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    for (let attempt = 0; attempt < 32; attempt++) {
      const log = events();
      const event = { ...decide(log), at: new Date().toISOString() };
      const temp = join(dir, randomUUID());
      writeFileSync(temp, JSON.stringify(event), { flag: "wx", mode: 0o600 });
      try {
        linkSync(temp, join(dir, String(log.length + 1).padStart(12, "0") + ".json"));
        return event;
      } catch (e) { if (e.code !== "EEXIST") throw e; }
      finally { unlinkSync(temp); }
    }
    throw new Error("Connection journal is busy; retry.");
  }
  return { events, record };
}

export function connections(log) {
  const apps = new Map();
  for (const e of log) {
    if (e.action === "connect") apps.set(e.app, { ...e, shares: new Set() });
    if (e.action === "revoke") apps.delete(e.app);
    if (e.action === "check" && apps.has(e.app)) apps.get(e.app).checked_at = e.at;
    if (e.action === "share") apps.get(e.app)?.shares.add(e.recipient);
    if (e.action === "unshare") apps.get(e.app)?.shares.delete(e.recipient);
  }
  return apps;
}

// A connector exports only named, structured facts. Never pass a full note, document,
// credential, executable path, or arbitrary file content through the model interface.
export function localFact(grant) {
  if (!isAbsolute(grant.file) || realpathSync.native(grant.file) !== grant.file) throw new Error("Invalid fact file.");
  const fd = openSync(grant.file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 65536) throw new Error("Invalid fact file.");
    const data = Buffer.alloc(st.size);
    if (readSync(fd, data, 0, data.length, 0) !== data.length) throw new Error("Incomplete fact file.");
    const facts = JSON.parse(data.toString("utf8"));
    if (!facts || !Object.hasOwn(facts, grant.fact)) throw new Error("Missing fact.");
    const value = facts[grant.fact];
    if (!grant.values.includes(value)) throw new Error("Unapproved value.");
    return value;
  } finally { closeSync(fd); }
}

export function readGrantedFact(store, app, fact, recipient, onGrant) {
  connectionLabel(app); connectionLabel(fact);
  let value, index;
  const event = store.record(log => {
    index = log.length;
    const grant = connections(log).get(app);
    if (!grant || grant.fact !== fact || (recipient && !grant.shares.has(recipient))) {
      throw new Error("No active grant for this app, fact and recipient.");
    }
    try { value = localFact(grant); }
    catch { throw new Error("The approved fact is unavailable or outside its allowed values."); }
    return { actor: recipient ? "coordinator" : "local-operator", action: recipient ? "handoff" : "read", app, fact, ...(recipient && {recipient}) };
  });
  // Only the successful append owns this position. A collision may retry the decision.
  onGrant?.({ index, event });
  return value;
}

export function handoffActive(store, { index, event }) {
  const log = store.events();
  const entry = log[index];
  if (entry?.action !== "handoff" || entry.at !== event.at || entry.app !== event.app ||
      entry.fact !== event.fact || entry.recipient !== event.recipient) return false;
  const grant = connections(log).get(event.app);
  if (grant?.fact !== event.fact || !grant.shares.has(event.recipient)) return false;
  // A later grant, even to the same worker, cannot restore an earlier answer.
  return !log.slice(index + 1).some(e => e.app === event.app && (
    e.action === "connect" || e.action === "revoke" ||
    (e.action === "unshare" && e.recipient === event.recipient)
  ));
}
