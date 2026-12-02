#!/usr/bin/env node

import { fixtureSettings } from "./fixture-cli.mjs";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const settings = fixtureSettings();
const mode = settings.mode ?? "echo";
const agent = settings.agent ?? "codex";
if (process.argv.slice(2).join(" ") === "login status") { console.log("Logged in using ChatGPT"); process.exit(0); }
if (agent === "claude" && process.argv.includes("auth") && process.argv.includes("status")) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" })); process.exit(0);
}

if (mode === "hang" || mode === "exit-on-term") {
  if (mode === "hang") process.on("SIGTERM", () => {
    if (settings.termFile) writeFileSync(settings.termFile, "TERM received");
  });
  const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {
    stdio: ["ignore", "inherit", "inherit"]
  });
  if (settings.pidFile) {
    writeFileSync(settings.pidFile, JSON.stringify({ parent: process.pid, descendant: descendant.pid }));
  }
  setInterval(() => {}, 1_000);
} else if (mode === "exit-with-descendant") {
  const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000)"], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  descendant.once("message", () => {
    writeFileSync(settings.pidFile, JSON.stringify({ parent: process.pid, descendant: descendant.pid }));
    process.exit(0);
  });
} else if (mode === "raw-utf8") {
  const value = "🙂漢字".repeat(20_000);
  const bytes = Buffer.from(value);
  for (let index = 0; index < bytes.length; index += 7) {
    process.stdout.write(bytes.subarray(index, index + 7));
  }
} else if (mode === "overflow") {
  process.on("SIGTERM", () => {});
  process.stdout.write("x".repeat(256 * 1024));
  setInterval(() => {}, 1_000);
} else {
  const stdin = await readStdin();
  const promptFile = optionValue("--prompt-file");
  const prompt = promptFile ? readFileSync(promptFile, "utf8") : stdin;
  if (mode === "delayed-echo") {
    if (settings.pidFile) writeFileSync(settings.pidFile, JSON.stringify({ parent: process.pid }));
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  if (settings.capture) {
    writeFileSync(settings.capture, JSON.stringify({ args: process.argv.slice(2), stdin, prompt }));
  }
  emitResult(agent, settings.answer ?? "ok");
}

function optionValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function emitResult(name, answer) {
  const sessionId = settings.sessionId ?? "fake-session";
  if (name === "claude") {
    process.stdout.write(`${JSON.stringify({ session_id: sessionId, result: answer, is_error: false })}\n`);
  } else if (name === "codex") {
    process.stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: sessionId })}\n`);
    process.stdout.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })}\n`);
  } else if (name === "grok") {
    process.stdout.write(`${JSON.stringify({ session_id: sessionId, result: answer })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ stream: { kind: "session", id: sessionId } })}\n`);
    process.stdout.write(`${JSON.stringify({ payload_type: "run.terminal.completed", payload: { text: answer } })}\n`);
  }
}
