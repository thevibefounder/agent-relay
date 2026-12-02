import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Keep each fake CLI's controls private to its invocation, outside the provider environment.
// Importing in-process preserves the provider PID, argv and descendant cleanup behavior.
export function fixtureCli(directory, modulePath, settings) {
  const executable = join(directory, `fake-${randomUUID()}.mjs`);
  writeFileSync(executable + ".json", JSON.stringify(settings), { flag: "wx", mode: 0o600 });
  const moduleUrl = pathToFileURL(modulePath).href;
  writeFileSync(executable, `#!${process.execPath}\nimport ${JSON.stringify(moduleUrl)};\n`, { flag: "wx", mode: 0o700 });
  return executable;
}

export function fixtureSettings() {
  return JSON.parse(readFileSync(process.argv[1] + ".json", "utf8"));
}
