// No provider receives unrelated inherited credentials or agent configuration.
export function providerEnvironment(env, depth) {
  const keys = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "SystemRoot", "USERPROFILE", "LOCALAPPDATA", "APPDATA"];
  return { ...Object.fromEntries(keys.filter(key => env[key] !== undefined).map(key => [key, env[key]])),
    AGENT_RELAY_DEPTH: String(depth), AGENT_ROUTER_DEPTH: String(depth) };
}
