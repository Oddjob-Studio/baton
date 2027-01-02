#!/usr/bin/env node
// Stands in for Claude Code: asks the same permission hooks, and does what the
// task's text says, one step to a line.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(`${process.env.FAKE_VERSION ?? "2.1.358"} (Claude Code)`); process.exit(); }
const after = (flag) => args[args.indexOf(flag) + 1];
const prompt = readFileSync(0, "utf8");
const settings = JSON.parse(after("--settings"));
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, prompt, ssh: process.env.SSH_AUTH_SOCK ?? null }) + "\n");
const url = settings.hooks.PreToolUse[0].hooks[0].url;
const hook = async (hook_event_name, command, tool_use_id) =>
  (await (await fetch(url, { method: "POST", body: JSON.stringify({ hook_event_name, tool_name: "Bash", tool_input: { command, description: randomUUID() }, tool_use_id }) })).json()).hookSpecificOutput ?? {};
const said = [];
async function run(command) {
  const id = randomUUID();
  const before = await hook("PreToolUse", command, id);
  const ask = settings.permissions.ask.some((r) => { const c = r.slice(5, -1); return c.endsWith(" *") ? command.startsWith(c.slice(0, -1)) : command === c; });
  let ok = before.permissionDecision !== "deny";
  if (ok && command.startsWith("danger")) { await hook("PermissionDenied", command, id); ok = false; }
  else if (ok && ask) ok = (await hook("PermissionRequest", command, id)).decision?.behavior === "allow";
  said.push(`${ok ? "ran" : "blocked"}: ${command}`);
  if (ok) { appendFileSync(process.env.FAKE_LOG, JSON.stringify({ ran: command }) + "\n"); await hook("PostToolUse", command, id); }
}
for (const line of prompt.split("\n")) {
  const [, verb, rest] = /^(RUN|WRITE|SAY|WAIT|CRASH) ?(.*)$/.exec(line) ?? [];
  if (verb === "RUN") await run(rest);
  if (verb === "WRITE") { writeFileSync(rest, "x\n"); execFileSync("git", ["add", "-A"]); execFileSync("git", ["commit", "-qm", `add ${rest}`]); }
  if (verb === "SAY") said.push(rest);
  if (verb === "WAIT") await new Promise((r) => setTimeout(r, 30_000));
  if (verb === "CRASH") { console.log(JSON.stringify({ type: "result", is_error: true, result: rest })); process.exit(1); }
}
// On the way back, do exactly what was allowed.
if (args.includes("--resume")) for (const [, c] of prompt.split("The person said no")[0].matchAll(/```\n([\s\S]*?)\n```/g)) { await run(c); await run(c); }
console.log(JSON.stringify({ type: "result", is_error: false, result: said.join("\n") }));
