import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { YOU } from "../src/core/types.ts";
import { start } from "./helpers.ts";

const t = await start();
after(t.stop);
await t.change((s) => s.createProject(YOU, { name: "My Site", kind: "code" }));

const dir = mkdtempSync(join(tmpdir(), "baton-cli-"));
const file = join(dir, "state", "machine.json");
const log = join(dir, "claude.log");
writeFileSync(join(dir, "claude"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), dir: process.env.CLAUDE_CONFIG_DIR }) + "\\n");
if (process.argv[3] === "get") console.log("  X-Baton-Project: my-site");
`);
chmodSync(join(dir, "claude"), 0o755);

// Installed the way a machine gets it, so what is tested is what people run.
const prefix = join(dir, "npm");
const install = promisify(execFile)("npm", ["install", "-g", "--prefix", prefix, "--cache", join(dir, "cache"), "--no-audit", "--no-fund", `${t.url}/baton.tgz`]);

const baton = (...args: string[]) =>
  new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn(join(prefix, "bin", "baton"), args, {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, BATON_MACHINE_FILE: file, CLAUDE_CONFIG_DIR: undefined },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => done({ code, out }));
  });

test("set up, link for two accounts, check, and unlink", async () => {
  await install;
  assert.match((await baton("link", "my-site")).out, /not set up yet/);
  assert.match((await baton("setup", "http://baton.example.com", "X")).out, /Use the https/);
  assert.match((await baton("setup", t.url, "WRONG-CODE")).out, /wrong, used or expired/);
  assert.ok(!existsSync(file));

  const code = await t.store.createPairingCode("Studio");
  assert.match((await baton("setup", t.url, `${code.slice(0, 5)}-${code.slice(5)}`)).out, /Connected as Studio/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const { token } = JSON.parse(readFileSync(file, "utf8")) as { token: string };
  assert.equal((await t.store.authMachine(token))!.name, "Studio");

  assert.match((await baton("link")).out, /Say which project/);
  assert.match((await baton("link", "nope")).out, /no project "nope"/);
  const linked = await baton("link", "My Site", "--config-dir", "/a", "--config-dir", "/b");
  assert.deepEqual([linked.code, linked.out.trim()], [0, "This folder is now My Site. Start a new Claude Code session here to use it."]);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; dir: string });
  const adds = calls.filter((c) => c.args[1] === "add");
  assert.deepEqual(adds.map((c) => c.dir), ["/a", "/b"]);
  assert.ok(adds[0]!.args.includes("X-Baton-Project: my-site"));
  assert.ok(adds[0]!.args.includes(`${t.url}/mcp`));

  assert.match((await baton("status")).out, /Studio[\s\S]*Linked projects: My Site/);
  assert.equal((await baton("unlink")).code, 0);
  assert.deepEqual((await t.view()).machinesFor("my-site"), []);
  await t.change((s) => s.removeMachine("studio"));
  const cut = await baton("status");
  assert.equal(cut.code, 1);
  assert.match(cut.out, /does not recognise this machine/);
});

test("create a project through the API, link, and handle duplicates", async () => {
  await install;
  const code = await t.store.createPairingCode("Builder");
  assert.match((await baton("setup", t.url, code)).out, /Connected as Builder/);
  const { token } = JSON.parse(readFileSync(file, "utf8")) as { token: string };

  // Create a project with Git
  const res = await fetch(`${t.url}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: "New App", vcs: "git" }),
  });
  assert.equal(res.status, 200);
  const created = (await res.json()) as { id: string; name: string };
  assert.equal(created.id, "new-app");
  assert.equal(created.name, "New App");
  assert.equal((await t.view()).project("new-app").vcs, "git");

  // Link it through the CLI
  const linked = await baton("link", "New App");
  assert.equal(linked.code, 0);
  assert.match(linked.out, /This folder is now New App/);

  // Duplicate name returns an error
  const dup = await fetch(`${t.url}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: "New App", vcs: "git" }),
  });
  assert.equal(dup.status, 400);
  assert.match(((await dup.json()) as { error: string }).error, /already a project called/);

  // A folder not in Git creates with vcs: none
  const noGit = await fetch(`${t.url}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: "Docs Only", vcs: "none" }),
  });
  assert.equal(noGit.status, 200);
  assert.equal((await t.view()).project("docs-only").vcs, "none");
});
