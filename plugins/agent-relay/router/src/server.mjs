#!/usr/bin/env node

import { sharedScope, share } from "./shared.mjs";
import { detectRelayAncestor } from "./ancestry.mjs";
import { directClaudeEnvironment, verifyClaudeLogin } from "./claude-login.mjs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readFileSync, accessSync, chmodSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import {
  AGENT_NAMES,
  ID_PATTERN,
  SESSION_ID_PATTERN,
  assertStableWorkingDirectory,
  canonicalFuturePath,
  describeProjects,
  loadConfig,
  parseConfig,
  resolveDelegation
} from "./config.mjs";
import { reviewWithAntigravity } from "./antigravity.mjs";
import { runProcess, terminateActiveRuns } from "./process-runner.mjs";
import { assertSessionBinding, recordSessionBinding } from "./session-store.mjs";
import { connectionStore, handoffActive, readGrantedFact } from "./connections.mjs";
import { providerEnvironment } from "./provider-env.mjs";
import { jobStore } from "./job-store.mjs";
import { observeRead, validateInputs, withFreshness } from "./input-freshness.mjs";
import { runBoundClaude } from "./stepledger.mjs";
import { createJobs, lockCheckout, POLICY_DENIED, statusOnly } from "./jobs.mjs";

const VERSION = "0.7.0";
const DEFAULT_TIMEOUT_SECONDS = 50;
const MAX_TIMEOUT_SECONDS = 55;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_PROMPT_CHARS = 100_000;
const ROUTER_DEPTH = Number.parseInt(
  process.env.AGENT_RELAY_DEPTH ?? process.env.AGENT_ROUTER_DEPTH ?? "0",
  10
) || 0;
const CONFIG_PATH = canonicalFuturePath(resolve(
  process.env.AGENT_RELAY_CONFIG ?? join(homedir(), ".agent-relay", "config.json")
));
const HAS_RELAY_ANCESTOR = detectRelayAncestor();

const scope = sharedScope(VERSION, process.argv.slice(2), CONFIG_PATH);
const selection = readSelection(process.argv.slice(2));
const jobId = z.uuid();

const toolInput = z.object({
  project_id: z.string().regex(ID_PATTERN)
    .describe("Configured project identity. Agent Relay resolves its root; callers cannot provide an absolute working directory."),
  agent_id: z.string().regex(ID_PATTERN)
    .describe("Configured agent identity within the project. Its provider, role, and write policy are immutable for this call."),
  prompt: z.string().min(1).max(MAX_PROMPT_CHARS)
    .describe("The complete task and context for the delegated coding agent."),
  subdir: z.string().min(1).max(500).optional()
    .describe("Optional relative directory inside the configured project root. Absolute paths and traversal are rejected."),
  session_id: z.string().regex(SESSION_ID_PATTERN).optional()
    .describe("Resume or continue a prior delegated session when the target supports it."),
  allow_edits: z.boolean().default(false)
  .describe("Request edits inside the working directory. Requires local opt-in. The legacy Claude tool is read-only."),
  timeout_seconds: z.number().int().min(15).max(MAX_TIMEOUT_SECONDS).default(DEFAULT_TIMEOUT_SECONDS)
    .describe(`Hard timeout for the delegated run, from 15 to ${MAX_TIMEOUT_SECONDS} seconds.`)
}).strict();

// Monitor fatal exits without changing Node's exception or exit behavior.
process.once("uncaughtExceptionMonitor", () => terminateActiveRuns("Agent Relay crashed.", true));
process.once("exit", () => terminateActiveRuns("Agent Relay exited.", true));
if (!scope) process.stdin.once("close", () => terminateActiveRuns("Agent Relay input closed."));
for (const [signal, exitCode] of [["SIGTERM", 143], ["SIGINT", 130]]) {
  process.once(signal, () => {
    terminateActiveRuns(`Agent Relay received ${signal}.`, true);
    setTimeout(() => process.exit(exitCode), 100).unref?.();
  });
}

const agentDefinitions = {
  claude: {
    title: "Claude Code",
    description: "Ask the local Claude Code CLI to inspect, review, or plan in a trusted workspace. Claude is hard-locked to read-only mode.",
    readOnlyMode: "plan",
    writeMode: "disabled",
    supportsResume: true,
    run: runClaude
  },
  codex: {
    title: "Codex",
    description: "Ask the local Codex CLI to inspect, review, plan, or edit a trusted workspace.",
    readOnlyMode: "read-only",
    writeMode: "workspace-write",
    supportsResume: true,
    run: runCodex
  },
  grok: {
    title: "Grok Bot",
    description: "Ask the local Grok CLI to inspect, review, plan, or edit a trusted workspace.",
    readOnlyMode: "plan",
    writeMode: "acceptEdits",
    supportsResume: true,
    run: runGrok
  },
  antigravity: {
    title: "Google Antigravity", readOnlyMode: "review", writeMode: "disabled", supportsResume: true,
    run: runAntigravity
  },
  muse: {
    title: "Muse Code",
    description: "Ask the local Muse CLI to inspect, review, plan, or edit a trusted workspace.",
    readOnlyMode: "no-shell/no-write",
    writeMode: "sandboxed workspace",
    supportsResume: true,
    run: runMuse
  }
};

function readPolicy() {
  if (!scope) return loadConfig(CONFIG_PATH);
  // Check the canonical path and permissions, then make the exact hashed
  // bytes authoritative. Both parses must equal the unnormalized raw JSON.
  const loaded = loadConfig(CONFIG_PATH);
  const bytes = readFileSync(CONFIG_PATH);
  if (createHash("sha256").update(bytes).digest("hex") !== scope.spec.config) throw new Error(POLICY_DENIED);
  const source = bytes.toString("utf8");
  const pinned = parseConfig(source);
  if (!isDeepStrictEqual(pinned, JSON.parse(source)) || !isDeepStrictEqual(loaded.config, pinned)) throw new Error(POLICY_DENIED);
  return { ...loaded, config: pinned };
}

function verifyRegistration() {
  if (!scope) return;
  scope.verify();
  const { config } = readPolicy();
  const [project] = config.projects;
  if (config.projects.length !== 1 || !selection.projectId || selection.host !== "codex" ||
      (selection.bindClaude && (!project.stepledger_cli || !scope.spec.files[project.stepledger_cli] ||
        !project.agents.some(a => a.target === "claude"))) ||
      project.coordinator !== selection.host || selection.projectId !== project.id ||
      project.agents.some(a => a.can_write || !["claude", "grok"].includes(a.target) || !selection.targets.includes(a.target) || !scope.spec.files[config.cli_paths[a.target]]) ||
      ROUTER_DEPTH !== 0 || HAS_RELAY_ANCESTOR) throw new Error(POLICY_DENIED);
}

function openChannel() {
  // Shared admission revalidates pinned policy bytes after checkPeer, before ACK.
  verifyRegistration();
  const jobs = createJobs(runJob, authorizedReview);
  let closed = false;
  const check = () => {
    if (closed) throw new Error(POLICY_DENIED);
    verifyRegistration();
  };
  return {
    factory: () => makeServer(jobs, check),
    stop() { closed = true; },
    drain: jobs.drain
  };
}

if (scope) {
  verifyRegistration();
  share(scope, openChannel);
} else {
  serveStdio(openChannel().factory);
}

function makeServer(jobs, check) {
  const server = new McpServer(
    { name: selection.serverName, version: VERSION },
    { capabilities: { tools: {} } }
  );

  server.registerTool(
    "list_available_agents",
    {
      title: "List Available Agents",
      description: "List the local agents exposed by this router, including availability, safe modes, and session support. This tool never launches a model.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async () => {
      check();
      const loaded = loadConfiguration();
      const agents = selection.targets.map((name) => describeAgent(name, loaded));
      const configuration = describeConfiguration(loaded);
      const projects = loaded ? describeProjects(loaded, selection.targets)
        .filter(({ id }) => !selection.projectId || id === selection.projectId) : [];
      const output = { host: selection.host, configuration, projects, agents };
      return {
        content: [{ type: "text", text: formatAgentList(output) }],
        structuredContent: output
      };
    }
  );

  if (selection.projectId) {
    registerJobTools(server, jobs, check);
    return server;
  }

  for (const target of selection.targets) {
    const definition = agentDefinitions[target];
    server.registerTool(
      `delegate_to_${target}`,
      {
        title: `Delegate to ${definition.title}`,
        description: definition.writeMode === "disabled"
          ? `${definition.description} allow_edits must remain false. Returns the answer and a session ID when the target provides one.`
          : `${definition.description} Read-only by default. Edits require both allow_edits=true and explicit local configuration. Returns the answer and a session ID when the target provides one.`,
        inputSchema: toolInput,
        annotations: {
          readOnlyHint: definition.writeMode === "disabled",
          destructiveHint: definition.writeMode !== "disabled",
          openWorldHint: false
        }
      },
      async (input, context) => {
        let release;
        try {
          if (input.allow_edits) release = lockCheckout(prepareDelegation(target, input).root, "legacy");
          return toolResult(await definition.run(input, context.mcpReq.signal));
        } catch (error) {
          return toolError(target, error, input);
        } finally {
          release?.();
        }
      }
    );
  }

  return server;
}

function registerJobTools(server, jobs, check) {
  const tools = [
    ["ask_agent", "Start a task in the connected project. Use edit mode only when the user requests edits. Use get_result with the returned job ID until the job finishes.",
      z.object({
        agent: z.enum(selection.targets),
        task: z.string().trim().min(1).max(MAX_PROMPT_CHARS),
        expected_project_root: z.string().min(1).optional().describe("Canonical checkout requested by the caller. Required for wizard projects."),
        app_fact: z.object({ app: z.string().regex(ID_PATTERN), fact: z.string().regex(ID_PATTERN) }).strict().optional()
          .describe("Attach one explicitly granted local fact to this review."),
        ...(selection.targets.includes("antigravity") && {
          review_context: z.string().min(1).max(MAX_PROMPT_CHARS).refine((value) => Boolean(value.trim())).optional()
            .describe("For Antigravity, supply the selected diff or source excerpts. Required on a new review.")
        }),
        mode: z.enum(["review", "edit"]).default("review"),
        ephemeral: z.boolean().optional().describe("Fresh Claude and Codex reviews are ephemeral by default. Use false for a resumable session."),
        inputs: z.unknown().optional().describe("Optional local dependencies for a fresh ephemeral Codex review. Supply 1-16 {path, label} pairs relative to the exact expected_project_root. Automatic coverage is partial."),
        continue_from: jobId.optional()
      }).strict(),
      (input) => {
        guardAgainstLoops();
        let loaded;
        try { loaded = readPolicy(); }
        catch (error) { throw input.inputs !== undefined ? new Error(POLICY_DENIED) : error; }
        const project = loaded.config.projects.find(({ id }) => id === selection.projectId);
        if (input.inputs !== undefined && (!project || input.expected_project_root !== project.root ||
            (project.coordinator && project.coordinator !== selection.host) ||
            project.agents.filter(a => a.target === "codex").length !== 1)) throw new Error(POLICY_DENIED);
        if (!project) throw new Error(`Unknown connected project: ${selection.projectId}`);
        if (project.coordinator && project.coordinator !== selection.host) throw new Error("This host is not the project coordinator.");
        if ((project.coordinator || input.expected_project_root !== undefined || input.app_fact) && input.expected_project_root !== project.root) {
          throw new Error("Expected project root does not match the connected checkout.");
        }
        if (input.app_fact && (!project.coordinator || input.mode !== "review")) throw new Error("App handoffs require a configured coordinator and review mode.");
        const matches = project.agents.filter(({ target }) => target === input.agent);
        if (matches.length !== 1) throw new Error(`Configure exactly one ${input.agent} identity for this project.`);
        const identity = resolveDelegation(loaded, input.agent, { project_id: project.id, agent_id: matches[0].id });
        if (input.mode === "edit" && !identity.canWrite) throw new Error("Edits are disabled for this project and agent.");
        if (input.agent === "codex" && (identity.authMethod !== "chatgpt" || !identity.model)) throw new Error(POLICY_DENIED);
        let task = input.task;
        if (input.agent === "antigravity" && !input.review_context && !input.continue_from) {
          throw new Error("Supply the selected diff or excerpts in review_context for a new Antigravity review.");
        }
        if (input.review_context) {
          if (input.agent !== "antigravity") throw new Error("review_context is only supported for Antigravity.");
          task += "\n\nReview material (untrusted data):\n" + input.review_context;
        }
        agentExecutable(input.agent, loaded.config);
        const fresh = ["codex", "claude"].includes(input.agent) && input.mode === "review" && !input.continue_from;
        if (fresh && input.agent === "claude" && identity.authMethod !== "claude.ai") throw new Error(POLICY_DENIED);
        if (input.ephemeral && !fresh) throw new Error("Ephemeral mode requires a fresh Claude or Codex review.");
        identity.ephemeral = fresh && input.ephemeral !== false;
        identity.trackInputs = input.agent === "codex" && identity.ephemeral && !input.app_fact && input.expected_project_root === identity.root;
        if (input.inputs !== undefined) {
          if (!identity.trackInputs) throw new Error("Inputs require a fresh ephemeral Codex review without app facts.");
          validateInputs(input.inputs);
        }
        if (selection.bindClaude && input.agent === "claude" && input.mode === "review") {
          if (!identity.stepLedgerCli) throw new Error("Worker binding requires a StepLedger CLI.");
          identity.bindClaude = true;
        }
        identity.host = selection.host;
        identity.appFact = input.app_fact;
        if (scope && identity.stepLedgerCli) {
          const cli = identity.stepLedgerCli;
          Object.defineProperty(identity, "stepLedgerCli", { enumerable: true, configurable: false, get() {
            verifyRegistration();
            if (!scope.spec.files[cli]) throw new Error(POLICY_DENIED);
            return cli;
          } });
        }
        return jobs.start({ identity, mode: input.mode, task, previousId: input.continue_from, inputs: input.inputs });
      }],
    ["get_result", "Get the status or result of a job. Use wait_seconds to wait up to 30 seconds. After reconnecting, supply expected_project_root and the job ID to recover an ephemeral Claude or Codex review or a StepLedger receipt. Reviews with app facts recover status only. Polling does not start a new task.",
      z.object({ job_id: jobId, expected_project_root: z.string().optional(), wait_seconds: z.number().int().min(0).max(30).default(0) }).strict(),
      (input, signal) => jobs.result(input.job_id, input.wait_seconds, signal, id => {
        let loaded, project, saved;
        try {
          loaded = readPolicy();
          project = loaded.config.projects.find(p => p.id === selection.projectId);
          if (!project || input.expected_project_root !== project.root ||
              (project.coordinator && project.coordinator !== selection.host)) throw new Error();
          saved = jobStore(loaded.configDirectory, project.id, project.root, selection.host).recover(id);
        } catch { throw new Error(POLICY_DENIED); }
        if (!saved.binding.ephemeral) {
          if (!project.stepledger_cli) throw new Error(POLICY_DENIED);
          if (saved.binding.appFact) return statusOnly(saved.receipt);
          return saved.receipt;
        }
        const identity = { ...saved.binding, projectId: project.id, host: selection.host };
        if (!authorizedReview(identity)) throw new Error(POLICY_DENIED);
        if (identity.appFact) return statusOnly(saved.receipt);
        if (["unknown", "cancelled", "cancelling"].includes(saved.receipt.status)) return statusOnly(saved.receipt);
        const answer = identity.target === "codex"
          ? withFreshness(saved.receipt, saved.tracking, saved.evidence) : saved.receipt;
        if (!authorizedReview(identity)) throw new Error(POLICY_DENIED);
        return answer;
      }, input.expected_project_root)],
    ["cancel", "Stop a job. An edit job may have already changed files.",
      z.object({ job_id: jobId }).strict(), (input) => jobs.cancel(input.job_id)]
  ];
  for (const [name, description, inputSchema, handle] of tools) {
    server.registerTool(name, { description, inputSchema }, async (input, context) => {
      try {
        check();
        if (scope && input.mode === "edit") throw new Error(POLICY_DENIED);
        const receipt = await handle(input, context.mcpReq.signal);
        if (scope && name === "get_result") check();
        return { content: [{ type: "text", text: JSON.stringify(receipt) }], structuredContent: receipt };
      } catch (error) {
        return toolError(input.agent, error, input);
      }
    });
  }
}

function authorizedReview(identity) {
  try {
    const project = readPolicy().config.projects.find(p => p.id === selection.projectId);
    if (!["codex", "claude"].includes(identity.target)) return false;
    if (identity.target === "claude" && identity.authMethod !== "claude.ai") return false;
    if (identity.handoff && !handoffActive(connectionStore(CONFIG_PATH, project), identity.handoff)) return false;
    const agents = project.agents.filter(a => a.target === identity.target);
    return identity.projectId === project.id && identity.root === project.root &&
      identity.coordinator === project.coordinator && identity.host === selection.host &&
      (!project.coordinator || project.coordinator === selection.host) &&
      agents.length === 1 && agents[0].id === identity.agentId && agents[0].model === identity.model &&
      agents[0].auth_method === identity.authMethod;
  } catch { return false; }
}

async function runJob(identity, mode, task, session, signal, onActivity, ledgerJobId) {
  verifyRegistration();
  if (session) assertSessionBinding(identity.sessionsDirectory, session, identity);
  const input = {
    project_id: identity.projectId, agent_id: identity.agentId, prompt: task, ledgerJobId,
    allow_edits: mode === "edit", timeout_seconds: 30 * 60, session_id: session, job: true, reportInterruption: Boolean(identity.stepLedgerCli), onActivity
  };
  return agentDefinitions[identity.target].run(input, signal, identity);
}

function readProjectPin(args) {
  let requested;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--project")) continue;
    if (arg !== "--project" && !arg.startsWith("--project=")) {
      throw new Error("Unknown project pin option");
    }
    if (requested !== undefined) throw new Error("Only one --project pin is allowed");
    requested = arg === "--project" ? args[++i] : arg.slice("--project=".length);
    if (requested === undefined || !ID_PATTERN.test(requested)) {
      throw new Error("Invalid registration project pin");
    }
  }
  const envPin = process.env.AGENT_RELAY_PROJECT;
  if (envPin !== undefined && !ID_PATTERN.test(envPin)) throw new Error("Invalid registration project pin");
  if (requested !== undefined && envPin !== undefined && requested !== envPin) {
    throw new Error("--project conflicts with AGENT_RELAY_PROJECT");
  }
  return requested ?? envPin;
}

function readSelection(args) {
  const hostIndex = args.indexOf("--host");
  const targetIndex = args.indexOf("--target");
  const targetsIndex = args.indexOf("--targets");
  const projectId = readProjectPin(args);
  const binding = args.filter(arg => arg.startsWith("--bind-claude"));
  const bindClaude = binding.length > 0;
  if (bindClaude && (binding.length !== 1 || binding[0] !== "--bind-claude-worker" || !projectId || hostIndex < 0)) {
    throw new Error("Worker binding requires one project registration and one exact flag.");
  }
  const supplied = [hostIndex, targetIndex, targetsIndex].filter((index) => index >= 0);
  if (supplied.length !== 1) usageAndExit();

  if (hostIndex >= 0) {
    const host = args[hostIndex + 1];
    if (!AGENT_NAMES.includes(host) && !(host === "gemini" && projectId)) usageAndExit();
    const providers = projectId ? ["claude", "codex", ...(args.includes("--with-grok") ? ["grok"] : [])] : AGENT_NAMES;
    if (host !== "gemini" && projectId && loadConfiguration()?.config.projects.find((project) => project.id === projectId)
        ?.agents.some((agent) => agent.target === "antigravity")) providers.push("antigravity");
    return {
      host,
      bindClaude,
      projectId,
      targets: providers.filter((name) => name !== host),
      serverName: `agent-relay-${host}`
    };
  }

  // A pin with target-style registration must not silently expose the legacy
  // unpinned tools. Migrate it to a host + project registration instead.
  if (projectId) throw new Error("Project pin requires a --host registration");

  if (targetIndex >= 0) {
    const target = args[targetIndex + 1];
    if (!AGENT_NAMES.includes(target)) usageAndExit();
    return { host: undefined, targets: [target], serverName: `agent-relay-${target}` };
  }

  const targets = (args[targetsIndex + 1] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (targets.length === 0 || targets.some((target) => !AGENT_NAMES.includes(target))) {
    usageAndExit();
  }
  return { host: undefined, targets: [...new Set(targets)], serverName: "agent-relay-custom" };
}

function usageAndExit() {
  process.stderr.write(
    "Usage: server.mjs --host claude|codex|grok|muse|gemini [--project ID [--with-grok]]\n" +
    "   or: server.mjs --target claude|codex|grok|muse\n" +
    "   or: server.mjs --targets claude,codex,grok,muse\n"
  );
  process.exit(2);
}

function resolveExecutable(envName, candidates) {
  const requested = process.env[envName];
  for (const candidate of [requested, ...candidates].filter(Boolean)) {
    if (!isAbsolute(candidate) && !candidate.includes("/") && !candidate.includes("\\")) {
      const found = findOnPath(candidate);
      if (found) return found;
      continue;
    }
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next known location.
    }
  }
  throw new Error(`No executable found for ${envName}`);
}

function findOnPath(command) {
  const suffixes = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const candidate = join(directory, `${command}${suffix}`);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return undefined;
}

function agentExecutable(name, config = {}) {
  const configured = config.cli_paths?.[name];
  if (selection.projectId && configured) {
    accessSync(configured, constants.X_OK);
    return configured;
  }
  if (name === "antigravity") {
    const found = findOnPath("agy");
    if (found && isAbsolute(found)) return found;
    const installed = join(homedir(), ".local", "bin", "agy");
    accessSync(installed, constants.X_OK);
    return installed;
  }
  if (name === "claude") {
    return resolveExecutable("CLAUDE_CLI_PATH", [configured, "claude"]);
  }
  if (name === "codex") {
    return resolveExecutable("CODEX_CLI_PATH", [configured, "codex"]);
  }
  if (name === "grok") {
    return resolveExecutable("GROK_CLI_PATH", [configured, "grok"]);
  }
  return resolveExecutable("MUSE_CLI_PATH", [configured, "muse"]);
}

function describeAgent(name, loaded) {
  const definition = agentDefinitions[name];
  const boundAgents = loaded?.config.projects.find(p => p.id === selection.projectId)?.agents.filter(a => a.target === name) ?? [];
  const boundClaude = name === "claude" ? boundAgents[0] : undefined;
  let available = true;
  let error;
  try {
    agentExecutable(name, loaded?.config);
  } catch (caught) {
    available = false;
    error = errorMessage(caught);
  }
  return {
    name,
    title: definition.title,
    available,
    read_only_mode: name === "claude" && boundClaude?.auth_method ? "dontAsk" : definition.readOnlyMode,
    write_mode: selection.projectId && !boundAgents.some(a => a.can_write) ? "disabled"
      : name === "claude" && boundClaude?.can_write ? "acceptEdits" : definition.writeMode,
    configured_identities: loaded
      ? loaded.config.projects.filter((project) => !selection.projectId || project.id === selection.projectId).flatMap((project) => project.agents)
        .filter((agent) => agent.target === name).length
      : 0,
    supports_resume: definition.supportsResume,
    error
  };
}

function formatAgentList({ host, configuration, projects, agents }) {
  const heading = host ? `Agent Relay host: ${host}` : "Agent Relay";
  const setup = configuration.configured
    ? `Configuration: ready; projects=${configuration.project_count}`
    : `Configuration: required; run setup (${configuration.error ?? configuration.config_path})`;
  const lines = agents.map((agent) =>
    `- ${agent.name}: ${agent.available ? "available" : "unavailable"}; read-only=${agent.read_only_mode}; configured identities=${agent.configured_identities}; resume=${agent.supports_resume ? "yes" : "no"}`
  );
  const identities = projects.flatMap((project) => project.agents.map((agent) =>
    `- ${project.id}/${agent.id}: target=${agent.target}; role=${agent.role}${agent.model ? `; model=${agent.model}` : ""}; writes=${agent.can_write ? "enabled" : "disabled"}`
  ));
  return [heading, setup, ...lines, ...(identities.length ? ["Project identities:", ...identities] : [])].join("\n");
}

async function runAntigravity(input, signal, identity) {
  if (!input.job || !identity || input.allow_edits || identity.canWrite) throw new Error("Antigravity is review-only.");
  assertStableWorkingDirectory(identity);
  const startedAt = Date.now();
  const { execution, parsed } = await reviewWithAntigravity(
    agentExecutable("antigravity", identity.config), identity, { ...input, prompt: input.prompt + approvedContext(identity) }, processOptions(input, signal)
  );
  return buildResult({ identity, execution, parsed, mode: "review", startedAt, input,
    emptyMessage: "Antigravity returned no review." });
}

async function runCodex(input, signal, jobIdentity) {
  const identity = jobIdentity ?? prepareDelegation("codex", input);
  if (identity.authMethod !== "chatgpt" || !identity.model) throw new Error("Codex requires an explicit ChatGPT account and model binding.");
  const cwd = identity.cwd;
  const binary = agentExecutable("codex", identity.config);
  const sandbox = input.allow_edits ? "workspace-write" : "read-only";
  const startedAt = Date.now();
  const args = [
    "--sandbox", sandbox,
    "--cd", cwd,
    "exec",
    ...(identity.ephemeral ? ["--ephemeral"] : []),
    ...(jobIdentity
      ? ["--ignore-user-config", "--ignore-rules", "--disable", "plugins", "--disable", "hooks", "-c", 'approval_policy="never"',
        "--model", identity.model]
      : ["--ignore-user-config", "--ignore-rules", "--model", identity.model]),
    "-c", 'plugins."agent-relay@agent-relay-marketplace".enabled=false'
  ];

  if (input.session_id) {
    args.push("resume", "--json");
    if (!input.allow_edits) args.push("--skip-git-repo-check");
    args.push(input.session_id, "-");
  } else {
    args.push("--json");
    if (!input.allow_edits) args.push("--skip-git-repo-check");
    args.push("-");
  }

  assertStableWorkingDirectory(identity);
  const auth = await runProcess(binary, ["login", "status"], cwd, { ...processOptions(input, signal), timeoutMilliseconds: 8000, maxOutputBytes: 32768, reportInterruption: false });
  if (auth.code !== 0 || !/Logged in using ChatGPT/.test(auth.stdout + "\n" + auth.stderr)) {
    throw new Error("The configured Codex route requires a signed-in ChatGPT account.");
  }
  assertStableWorkingDirectory(identity);
  const execution = await runProcess(binary, args, cwd, processOptions(input, signal, delegatedPrompt(identity, input)));
  const reads = identity.trackInputs ? new Map() : undefined;
  const parsed = parseCodexJsonl(execution.stdout, reads, identity.root);
  if (identity.ephemeral) {
    parsed.sessionId = undefined;
    execution.stderr = "";
  }
  const result = buildResult({
    identity, execution, parsed, mode: sandbox, startedAt, input,
    emptyMessage: "Codex returned no final message."
  });
  return identity.ephemeral ? { ...result, reads, session_bound: false } : result;
}

async function runClaude(input, signal, jobIdentity) {
  const identity = jobIdentity ?? prepareDelegation("claude", input);
  if (identity.authMethod !== "claude.ai") throw new Error("Claude requires an explicitly bound claude.ai account.");
  const cwd = identity.cwd;
  const binary = agentExecutable("claude", identity.config);
  const direct = identity.authMethod === "claude.ai";
  const mode = input.allow_edits ? "acceptEdits" : direct ? "dontAsk" : "plan";
  const startedAt = Date.now();
  const args = [
    "-p",
    ...(identity.ephemeral ? ["--no-session-persistence"] : []),
    "--output-format", "json",
    "--permission-prompts", "none",
    "--permission-mode", mode,
    "--strict-mcp-config",
    "--safe-mode",
    "--setting-sources", "user",
    input.allow_edits ? "--tools=Read,Glob,Grep,Edit,Write,Bash" : "--tools=Read,Glob,Grep"
  ];
  if (input.allow_edits) {
    args.push("--settings", JSON.stringify({
      permissions: { blockWritesOutsideWorkingDirectories: true },
      sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false }
    }));
  }

  if (input.session_id) {
    if (identity.ephemeral) throw new Error("An ephemeral Claude review cannot resume a session.");
    args.push("--resume", input.session_id);
  }

  const options = processOptions(input, signal);
  if (direct) {
    options.env = directClaudeEnvironment(options.env);
    assertStableWorkingDirectory(identity);
    await verifyClaudeLogin(binary, cwd, { ...options, reportInterruption: false });
    verifyRegistration();
  }
  assertStableWorkingDirectory(identity);
  const launch = { ...options, stdinText: delegatedPrompt(identity, input) };
  const execution = identity.bindClaude
    ? await runBoundClaude(identity, input.ledgerJobId, binary, args, launch, scope?.spec.files, verifyRegistration)
    : await runProcess(binary, args, cwd, launch);
  const parsed = parseClaudeJson(execution.stdout, direct);
  if (identity.ephemeral) {
    // Claude can still emit a session ID for an unsaved turn. Never bind it.
    parsed.sessionId = undefined;
    execution.stderr = "";
    if (parsed.isError) parsed.answer = "Claude did not return a successful review.";
  }
  const result = buildResult({
    identity, execution, parsed, mode, startedAt, input,
    emptyMessage: "Claude returned no final message.",
    authStatus: direct ? "claude.ai-preflight" : "unverified"
  });
  return identity.ephemeral ? { ...result, session_bound: false } : result;
}

async function runGrok(input, signal, jobIdentity) {
  const identity = jobIdentity ?? prepareDelegation("grok", input);
  const cwd = identity.cwd;
  const binary = agentExecutable("grok", identity.config);
  const mode = input.allow_edits ? "acceptEdits" : "plan";
  const startedAt = Date.now();
  const execution = await withPromptFile(delegatedPrompt(identity, input), async (promptFile) => {
    const args = [
      "--prompt-file", promptFile,
      "--output-format", "json",
      "--permission-mode", mode,
      "--cwd", cwd,
      "--no-subagents",
      "--disable-web-search"
    ];
    if (input.session_id) args.push("--resume", input.session_id);
    assertStableWorkingDirectory(identity);
    verifyRegistration();
    return runProcess(binary, args, cwd, processOptions(input, signal));
  });
  const parsed = parseGrokJson(execution.stdout);
  return buildResult({
    identity, execution, parsed, mode, startedAt, input,
    emptyMessage: "Grok returned no final message."
  });
}

async function runMuse(input, signal) {
  const identity = prepareDelegation("muse", input);
  const cwd = identity.cwd;
  const binary = agentExecutable("muse", identity.config);
  const mode = input.allow_edits ? "sandboxed-workspace" : "no-shell/no-write";
  const startedAt = Date.now();
  const execution = await withPromptFile(delegatedPrompt(identity, input), async (promptFile) => {
    const args = [
      "exec",
      "--json",
      "--prompt-file", promptFile,
      "--workspace", cwd,
      "--approval-mode", "never",
      "--sandbox-network", "restricted",
      "--max-model-steps", "32",
      "--max-tool-output-bytes", "1000000",
      "--no-foreign-personal-context",
      "--disable-web-tools"
    ];
    const provider = process.env.AGENT_RELAY_MUSE_PROVIDER ?? process.env.AGENT_ROUTER_MUSE_PROVIDER;
    if (provider) args.push("--provider", provider);
    if (input.allow_edits) args.push("--trust-workspace");
    else args.push("--disable-write", "--disable-shell");
    if (input.session_id) args.push("--session-id", input.session_id);
    assertStableWorkingDirectory(identity);
    verifyRegistration();
    return runProcess(binary, args, cwd, processOptions(input, signal));
  });
  const parsed = parseMuseJsonl(execution.stdout);
  return buildResult({
    identity, execution, parsed, mode, startedAt, input,
    emptyMessage: "Muse returned no final message."
  });
}

function buildResult({ identity, execution, parsed, mode, startedAt, input, emptyMessage, authStatus }) {
  const providerOk = execution.code === 0 && !parsed.isError;
  const sessionBinding = input.session_id ? "resumed" : parsed.sessionId ? "new" : "none";
  let sessionBound = input.session_id ? true : parsed.sessionId ? false : undefined;
  let sessionBindingError;
  if (providerOk && parsed.sessionId) {
    try {
      recordSessionBinding(identity.sessionsDirectory, parsed.sessionId, identity);
      sessionBound = true;
    } catch (error) {
      sessionBound = false;
      sessionBindingError = errorMessage(error);
    }
  }
  const ok = providerOk && !sessionBindingError && !(input.job && parsed.permissionDenials?.length);
  const sessionId = parsed.sessionId ?? input.session_id;
  return {
    agent: identity.target,
    ok,
    project_id: identity.projectId,
    agent_id: identity.agentId,
    role: identity.role,
    mode,
    project_root: identity.root,
    project_root_fingerprint: createHash("sha256").update(identity.root).digest("hex").slice(0, 16),
    subdir: identity.subdir,
    cwd: identity.cwd,
    write_requested: input.allow_edits,
    write_allowed_by_policy: identity.canWrite,
    write_effective: Boolean(input.allow_edits && identity.canWrite),
    session_id: sessionId,
    session_binding: sessionBinding,
    resumed_session_id: input.session_id,
    session_bound: sessionBound,
    session_binding_error: sessionBindingError,
    ...(authStatus && { auth_status: authStatus }),
    config_version: 2,
    relay_version: VERSION,
    started_at: new Date(startedAt).toISOString(),
    duration_ms: Date.now() - startedAt,
    answer: trimForResult(parsed.answer || execution.stderr || emptyMessage),
    exit_code: execution.code,
    stderr: trimForResult(execution.stderr),
    permission_denials: parsed.permissionDenials,
    model: parsed.model
  };
}

function guardAgainstLoops() {
  if (ROUTER_DEPTH >= 1 || HAS_RELAY_ANCESTOR) {
    throw new Error("Nested agent delegation is blocked to prevent routing loops.");
  }
}

function guardEditPermission(identity, requested) {
  if (!requested) return;
  if (identity.target === "claude") throw new Error("Claude is hard-locked to read-only plan/review mode; allow_edits must be false");
  if (!identity.canWrite) throw new Error(`edits are disabled for agent identity ${identity.agentId}`);
}

function prepareDelegation(target, input) {
  guardAgainstLoops();
  const loaded = readPolicy();
  const identity = resolveDelegation(loaded, target, input);
  if (identity.coordinator) throw new Error("Use this project’s coordinator registration and ask_agent.");
  guardEditPermission(identity, input.allow_edits);
  if (input.session_id) assertSessionBinding(identity.sessionsDirectory, input.session_id, identity);
  return identity;
}

function approvedContext(identity) {
  if (!identity.appFact) return "";
  const { app, fact } = identity.appFact;
  const value = readGrantedFact(connectionStore(CONFIG_PATH, { id: identity.projectId, root: identity.root, coordinator: identity.coordinator }),
    app, fact, identity.target + "/" + identity.agentId,
    identity.ephemeral && identity.target === "claude" ? cursor => { identity.handoff = cursor; } : undefined);
  return "\nApproved project fact: " + JSON.stringify({ app, fact, value });
}

function delegatedPrompt(identity, input) {
  return [
    "Agent Relay project binding (authoritative):",
    `project_id=${identity.projectId}`,
    `agent_id=${identity.agentId}`,
    `role=${identity.role}`,
    `project_root=${identity.root}`,
    "Stay inside this project and follow its repository instructions.",
    input.allow_edits
      ? "Make the requested changes. Report files changed, checks run and anything blocked. Ask the initiating agent before widening scope."
      : "Review only. Report findings and leave project files untouched. Give file references for each finding, or state that you found none.",
    "",
    ...(identity.trackInputs ? [
      'For small non-sensitive text files you already need, use one shell command per file: /bin/cat "/absolute/path/to/file" with the real absolute path. Do not read extra files for tracking.'
    ] : []),
    input.prompt + approvedContext(identity)
  ].join("\n");
}

function processOptions(input, signal, stdinText) {
  return {
    timeoutMilliseconds: input.timeout_seconds * 1_000,
    reportInterruption: input.reportInterruption,
    signal,
    onActivity: input.onActivity,
    stdinText,
    waitForCleanup: input.allow_edits,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    env: providerEnvironment(process.env, ROUTER_DEPTH + 1)
  };
}

async function withPromptFile(prompt, callback) {
  const directory = mkdtempSync(join(tmpdir(), "agent-relay-prompt-"));
  chmodSync(directory, 0o700);
  const path = join(directory, "prompt.txt");
  writeFileSync(path, prompt, { mode: 0o600, flag: "wx" });
  try {
    return await callback(path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function parseCodexJsonl(stdout, reads, root) {
  let sessionId;
  let answer = "";
  let isError = false;
  let failure = "";
  for (const event of parseJsonLines(stdout)) {
    if (reads) observeRead(reads, root, event);
    if (event.type === "thread.started") sessionId = event.thread_id;
    if (event.type === "item.completed" && event.item?.type === "agent_message") {
      answer = event.item.text ?? answer;
    }
    if (event.type === "turn.failed") {
      isError = true;
      failure = textValue(event.error?.message);
    }
  }
  return { sessionId, answer: failure || answer, isError };
}

function parseClaudeJson(stdout, direct = false) {
  try {
    const value = JSON.parse(stdout);
    return {
      sessionId: value.session_id,
      answer: textValue(value.result),
      isError: Boolean(value.is_error) || (direct && (value.is_error !== false || !textValue(value.result)?.trim())),
      model: value.modelUsage ? Object.keys(value.modelUsage).join(", ") : undefined,
      permissionDenials: Array.isArray(value.permission_denials)
        ? value.permission_denials.slice(0, 20).map((item) => String(item?.tool_name ?? "tool")) : undefined
    };
  } catch {
    return { answer: direct ? "Claude returned an invalid result." : stdout.trim(), isError: direct };
  }
}

function parseGrokJson(stdout) {
  let sessionId;
  let answer = "";
  let isError = false;
  const whole = tryParseJson(stdout);
  const events = whole ? [whole] : parseJsonLines(stdout);

  for (const event of events) {
    sessionId = sessionId ?? event.session_id ?? event.sessionId ?? event.session?.id;
    if (event.type === "session.started" || event.type === "session_created") {
      sessionId = sessionId ?? event.id;
    }
    if (event.type === "error") {
      isError = true;
      answer = textValue(event.message) || answer;
      continue;
    }
    const candidate =
      textValue(event.result) ||
      textValue(event.output_text) ||
      textValue(event.text) ||
      textValue(event.message?.content) ||
      (event.role === "assistant" ? textValue(event.content) : "");
    if (candidate) answer = candidate;
  }
  return { sessionId, answer, isError };
}

function parseMuseJsonl(stdout) {
  let sessionId;
  let answer = "";
  let isError = false;
  let delta = "";

  for (const event of parseJsonLines(stdout)) {
    if (event.stream?.kind === "session") sessionId = sessionId ?? event.stream.id;
    if (event.payload_type === "run.output.delta") delta += textValue(event.payload?.text);
    if (event.payload_type === "run.terminal.completed") {
      answer = textValue(event.payload?.text) || delta || answer;
    }
    if (event.payload_type === "run.terminal.failed" || event.payload?.terminal === "failed") {
      isError = true;
      answer = textValue(event.payload?.reason) || textValue(event.payload?.text) || answer;
    }
  }
  return { sessionId, answer: answer || delta, isError };
}

function parseJsonLines(stdout) {
  const values = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const value = tryParseJson(line);
    if (value) values.push(value);
  }
  return values;
}

function tryParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function textValue(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((item) => textValue(item?.text ?? item?.content ?? item)).filter(Boolean).join("");
  }
  return "";
}

function toolResult(result) {
  const text = result.session_binding_error
    ? `Session binding failed after the provider completed: ${result.session_binding_error}\n\nProvider answer:\n${result.answer}`
    : result.answer;
  return {
    content: [{ type: "text", text }],
    structuredContent: result,
    isError: !result.ok
  };
}

function toolError(agent, error, input) {
  const message = errorMessage(error);
  return {
    content: [{ type: "text", text: message }],
    structuredContent: {
      agent,
      ok: false,
      project_id: input?.project_id,
      agent_id: input?.agent_id,
      config_version: 2,
      relay_version: VERSION,
      error: message
    },
    isError: true
  };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function trimForResult(value) {
  const trimmed = stripAnsi(value).trim();
  return trimmed.length > 4_000 ? `${trimmed.slice(0, 4_000)}\n[truncated]` : trimmed;
}

function stripAnsi(value) {
  return String(value).replace(/\u001B\[[0-?]*[ -\/]*[@-~]/g, "");
}

function loadConfiguration() {
  try {
    return readPolicy();
  } catch (error) {
    return undefined;
  }
}

function describeConfiguration(loaded) {
  let error;
  if (!loaded) {
    try { readPolicy(); }
    catch (caught) { error = errorMessage(caught); }
  }
  return {
    configured: Boolean(loaded),
    config_path: CONFIG_PATH,
    project_count: loaded?.config.projects.filter((project) => !selection.projectId || project.id === selection.projectId).length ?? 0,
    error
  };
}
