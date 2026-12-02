#!/usr/bin/env node
import { fixtureSettings } from "./fixture-cli.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const option = (key) => args[args.indexOf(key) + 1];
assert.equal(option("--model"), "gemini-test");
assert.equal(option("--agent"), "relay-reviewer");
assert.equal(option("--input-format"), "stream-json");
assert.equal(option("--output-format"), "stream-json");
const settings = JSON.parse(option("--settings"));
assert.equal(settings.toolPermission, "strict");
assert.equal(settings.allowNonWorkspaceAccess, false);
for (const action of ["write_file", "read_file", "command", "mcp", "read_url", "execute_url"]) {
  assert.ok(settings.permissions.deny.includes(action + "(*)"));
}
assert.ok(args.includes("--disable-slash-commands"));
assert.ok(!args.includes("--dangerously-skip-permissions"));
assert.ok(!args.includes("--continue"));
const profile = readFileSync(".agents/agents/relay-reviewer.md", "utf8");
assert.match(profile, /inheritMcp: false/);
assert.match(profile, /inheritCustomizations: false/);
assert.match(profile, /tools: \[send_message\]/);
assert.match(process.cwd(), /agent-relay-review-/);
const id = "9ec58bfd-4d67-4f5e-83a5-9d907e9c6b1f";
const init = { cwd: process.cwd(), permission_mode: "strict", agent: "relay-reviewer", model: "gemini-test",
  tools: ["send_message", "run_command", "write_to_file"] };
const { probe } = fixtureSettings();
if (existsSync(probe)) Object.assign(init, JSON.parse(readFileSync(probe, "utf8")));
const event = { event: "init", conversation_id: id, init };
console.log(JSON.stringify(event));
const input = readFileSync(0, "utf8");
if (input && existsSync(probe)) writeFileSync(probe + ".received", "yes");
const message = JSON.parse(input);
assert.equal(message.event, "user");
const prompt = message.message.content;
if (args.includes("--conversation")) assert.equal(option("--conversation"), id);
else assert.match(prompt, /synthetic patch/);
if (prompt.includes("unexpected-tool")) console.log(JSON.stringify({
  event: "step_update", step_update: { conversation_id: id, step_type: "tool" }
}));
if (prompt.includes("malformed")) console.log("{");
if (prompt.includes("exit-error")) process.exit(2);
if (!prompt.includes("missing-result")) console.log(JSON.stringify({ event: "result", result: {
  conversation_id: prompt.includes("foreign-id") ? "12345678-1234-1234-1234-123456789abc" : id,
  status: prompt.includes("error-status") ? "ERROR" : "SUCCESS",
  response: prompt.includes("empty-response") ? "" : "synthetic review"
} }));
