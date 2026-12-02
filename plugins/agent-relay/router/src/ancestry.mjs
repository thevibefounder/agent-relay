import { execFileSync } from "node:child_process";

export function detectRelayAncestor() {
  if (process.platform === "win32") return false;
  let pid = process.ppid;
  for (let depth = 0; depth < 32 && pid > 1; depth += 1) {
    try {
      const line = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1_000,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      const match = line.match(/^(\d+)\s+([\s\S]+)$/);
      if (!match) return false;
      const command = match[2];
      if (/router[\\/](?:src|dist)[\\/]server\.mjs(?:\s|$)/i.test(command) && /--(?:host|target|targets)(?:\s|=)/.test(command)) {
        return true;
      }
      pid = Number.parseInt(match[1], 10);
    } catch {
      return false;
    }
  }
  return false;
}
