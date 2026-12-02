#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { canonicalFuturePath, containsPath, loadConfig } from "./config.mjs";
import { detectRelayAncestor } from "./ancestry.mjs";
import { directClaudeEnvironment, verifyClaudeLogin } from "./claude-login.mjs";
import { connectionLabel, connectionStore, connections, localFact, readGrantedFact } from "./connections.mjs";

const usage = `relay init --project ID --root PATH [--coordinator codex|claude|grok|gemini] [--reviewer claude|codex|grok|antigravity] [--writer none|claude|codex|grok]
  Claude uses --claude-auth claude.ai. For Codex pass --codex-model GPT-SLUG and use a signed-in ChatGPT account.
  For Antigravity pass --model GEMINI-SLUG. On a terminal, omitted choices are prompted.
relay connections list|history --project ID (or --all for standard project policies)
relay connections connect APP --project ID --file ABSOLUTE_JSON --fact KEY --values csv,json
relay connections check|read|revoke APP --project ID
relay connections share|unshare APP --project ID --to WORKER_ID
  Use --config PATH to select a specific local policy. Setup prints the stdio registration.`;
const providerCommand = { claude: "claude", codex: "codex", grok: "grok", antigravity: "agy" };
const cliFile = name => fileURLToPath(new URL(name, import.meta.url));
const stringOption = { type: "string" };

function installed(provider) {
  for (const dir of (process.env.PATH || "").split(delimiter).filter(isAbsolute)) {
    for (const ext of process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]) {
      const path = join(dir, providerCommand[provider] + ext);
      try {
        accessSync(path, constants.X_OK);
        if (statSync(path).isFile()) return path;
      } catch { /* Continue searching PATH. */ }
    }
  }
}

function inspect(store, action) {
  if (action === "history") return store.events().map(({ at, actor, action, app, fact, recipient }) =>
    ({ at, actor, action, app, fact, recipient }));
  return [...connections(store.events()).values()].map(({ app, fact, shares, checked_at }) =>
    ({ app, fact, shares: [...shares], last_verified_at: checked_at || null }));
}

function inspectAll(action) {
  const root = join(homedir(), ".agent-relay", "projects");
  if (!existsSync(root)) return [];
  const rows = [];
  for (const directory of readdirSync(root, { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;
    const path = canonicalFuturePath(join(root, directory.name, "config.json"));
    if (!existsSync(path)) continue;
    for (const project of loadConfig(path).config.projects.filter(p => p.coordinator)) {
      rows.push(...inspect(connectionStore(path, project), action).map(row => ({ project: project.id, ...row })));
    }
  }
  return action === "history" ? rows.sort((a, b) => a.at.localeCompare(b.at)) : rows;
}

async function main() {
  const { values, positionals: [command, action, app, ...rest] } = parseArgs({
    allowPositionals: true, options: {
      ...Object.fromEntries(["project", "root", "config", "claude-auth", "codex-model", "coordinator", "reviewer", "writer", "model",
        "fact", "file", "values", "to"].map(key => [key, stringOption])), help: { type: "boolean" }, all: { type: "boolean" }
    }
  });
  if (values.help || !command) return console.log(usage);
  if (Number(process.env.AGENT_RELAY_DEPTH) > 0 || Number(process.env.AGENT_ROUTER_DEPTH) > 0 || detectRelayAncestor()) {
    throw Error("Run local operator commands outside delegated Relay workers.");
  }
  if (rest.length || !["init", "connections"].includes(command) || (command === "init" && action)) throw Error(usage);
  if (values.all) {
    if (command !== "connections" || !["history", "list"].includes(action) || app || values.config || values.project) {
      throw Error("--all applies to list and history across standard project policies.");
    }
    return inspectAll(action);
  }
  const rl = command === "init" && process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
  async function ask(key, question, fallback) {
    if (values[key] !== undefined) return values[key];
    const answer = rl && (await rl.question(question + (fallback ? " [" + fallback + "]" : "") + "? ")).trim();
    if (!answer && !fallback) throw Error("Supply --" + key);
    return answer || fallback;
  }
  try {
    const id = connectionLabel(await ask("project", "Which project ID"));
    const config = canonicalFuturePath(resolve(values.config || process.env.AGENT_RELAY_CONFIG || join(homedir(), ".agent-relay", "projects", id, "config.json")));
    if (command === "init" && !existsSync(config)) {
      const root = realpathSync.native(await ask("root", "Which project folder"));
      const providers = Object.keys(providerCommand).filter(installed);
      if (rl) console.error("Installed CLIs: " + (providers.join(", ") || "none"));
      const host = await ask("coordinator", "Who coordinates (codex, claude, grok, gemini)", "codex");
      if (!["codex", "claude", "grok", "gemini"].includes(host)) throw Error("Unsupported coordinator.");
      const workers = providers.filter(p => p !== host && !(host === "gemini" && p === "antigravity"));
      const reviewer = await ask("reviewer", "Who reviews (" + workers.join(", ") + ")", workers.includes("claude") ? "claude" : workers[0]);
      const writer = await ask("writer", "Who can receive explicit edit requests (none, " + workers.filter(p => p !== "antigravity").join(", ") + ")", "none");
      if (!workers.includes(reviewer) || (writer !== "none" && (!workers.includes(writer) || writer === "antigravity"))) {
        throw Error("Choose an installed worker distinct from the coordinator. Antigravity supports reviews only.");
      }
      const args = [cliFile("../../scripts/configure.mjs"), "--config", config, "--project", id + "=" + root, "--coordinator", host];
      for (const worker of new Set([reviewer, ...(writer === "none" ? [] : [writer])])) {
        const role = worker === reviewer ? (worker === writer ? "reviewer-and-implementer" : "reviewer") : "implementer";
        args.push("--agent", [id, worker, worker, role, worker === writer ? "write" : "read"].join(":"), "--" + worker, installed(worker));
        if (worker === "claude") {
          const auth = await ask("claude-auth", "Which Claude route (claude.ai)", "claude.ai");
          if (auth === "claude.ai") {
            await verifyClaudeLogin(installed(worker), root, { env: directClaudeEnvironment(process.env) });
            args.push("--claude-login");
          } else throw Error("Only the verified claude.ai route is supported.");
        }
        if (worker === "codex") args.push("--codex-model", await ask("codex-model", "Which GPT model for the ChatGPT account"));
      }
      if (values["claude-auth"] && reviewer !== "claude" && writer !== "claude") throw Error("Claude auth requires a Claude worker.");
      if (reviewer === "antigravity") args.push("--antigravity-model", await ask("model", "Which Gemini slug from agy models"));
      else if (values.model) throw Error("--model applies to Antigravity.");
      const result = spawnSync(process.execPath, args, { encoding: "utf8" });
      if (result.status !== 0) throw Error(result.stderr?.trim() || "Could not create policy.");
    }
    const { config: policy } = loadConfig(config);
    const project = policy.projects.find(p => p.id === id);
    if (!project?.coordinator) throw Error("Choose a project created with a coordinator policy.");
    if (values.root && realpathSync.native(values.root) !== project.root) throw Error("Different project root already configured.");
    if (command === "init") {
      const reviewer = project.agents.find(a => a.role.startsWith("reviewer"));
      const claude = project.agents.find(a => a.target === "claude");
      const codex = project.agents.find(a => a.target === "codex");
      const chosen = { "claude-auth": claude && (claude.auth_method || "cli-default"), coordinator: project.coordinator, reviewer: reviewer?.target, model: reviewer?.model,
        "codex-model": codex?.model,
        writer: project.agents.find(a => a.can_write)?.target || "none" };
      for (const key of Object.keys(chosen)) if (values[key] && values[key] !== chosen[key]) throw Error("Existing policy differs for --" + key);
      const args = [cliFile("../dist/server.mjs"), "--host", project.coordinator, "--project", id];
      if (project.agents.some(a => a.target === "grok")) args.push("--with-grok");
      return { project, name: "agent-relay-" + id, registration: { type: "stdio", command: process.execPath, args, env: { AGENT_RELAY_CONFIG: config } } };
    }
    const store = connectionStore(config, project);
    if (["history", "list"].includes(action) && !app) return inspect(store, action);
    connectionLabel(app);
    if (action === "read") {
      const grant = connections(store.events()).get(app);
      if (!grant) throw Error("Unknown connection.");
      return { value: readGrantedFact(store, app, grant.fact) };
    }
    const event = store.record(log => {
      const grant = connections(log).get(app);
      const entry = { action, app, actor: "local-operator" };
      if (action === "connect") {
        if (grant) throw Error("Revoke the existing connection before replacing it.");
        const fact = connectionLabel(values.fact);
        const allowed = [...new Set((values.values || "").split(",").map(connectionLabel))];
        if (allowed.length > 64) throw Error("At most 64 allowed values.");
        if (!values.file || !isAbsolute(values.file)) throw Error("Supply an absolute fact file outside project and policy directories.");
        const file = realpathSync.native(values.file);
        if (policy.projects.some(p => containsPath(p.root, file)) || containsPath(resolve(config, ".."), file)) throw Error("Keep private fact files outside project and policy directories.");
        const connection = { ...entry, fact, values: allowed, file };
        try { localFact(connection); } catch { throw Error("Invalid fact file or value."); }
        return connection;
      }
      if (!grant) throw Error("Unknown connection.");
      entry.fact = grant.fact;
      if (action === "check") {
        try { localFact(grant); } catch { throw Error("The approved fact is unavailable."); }
      } else if (action === "share" || action === "unshare") {
        const worker = project.agents.find(a => a.id === values.to);
        if (!worker) throw Error("Choose a worker ID from this project.");
        entry.recipient = worker.target + "/" + worker.id;
        if (grant.shares.has(entry.recipient) === (action === "share")) throw Error("Share already in requested state.");
      } else if (action !== "revoke") throw Error(usage);
      return entry;
    });
    return { action: event.action, app, at: event.at };
  } finally { rl?.close(); }
}

try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
