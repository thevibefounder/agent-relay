import { runProcess } from "./process-runner.mjs";

export function directClaudeEnvironment(env) {
  const keys = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "SystemRoot", "USERPROFILE", "LOCALAPPDATA",
    "APPDATA", "ANTHROPIC_MODEL", "AGENT_RELAY_DEPTH", "AGENT_ROUTER_DEPTH"];
  return Object.fromEntries(keys.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
}

export async function verifyClaudeLogin(binary, cwd, options) {
  const result = await runProcess(binary, ["--safe-mode", "--setting-sources", "user", "auth", "status", "--json"], cwd,
    { ...options, timeoutMilliseconds: 8000, maxOutputBytes: 32768 });
  let status;
  try { status = JSON.parse(result.stdout); } catch { /* A missing receipt fails closed. */ }
  if (result.code !== 0 || status?.loggedIn !== true || status.authMethod !== "claude.ai" || status.apiProvider !== "firstParty") {
    throw Error("This route requires a signed-in first-party Claude CLI. Check claude auth status.");
  }
}
