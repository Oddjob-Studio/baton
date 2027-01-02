#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { fingerprint } from "./signed.js";
import { Worker } from "./worker.js";

/**
 * The baton command, for the machines you work on. It trades a pairing code for
 * this machine's token, tells Claude Code which project a folder belongs to, and
 * runs the worker. It uses nothing but Node, and never sends a folder's path.
 *
 * Plain JavaScript, unlike the rest, because Node will not run TypeScript from
 * an installed package. package.ts wraps it up for npm.
 */
const USAGE = `usage:
  baton setup <address> <code>   Connect this machine. Get the code from Settings on the website.
  baton link [project]           Connect the folder you are in to a project, for Claude Code.
  baton unlink                   Undo that.
  baton status                   Show what this machine is connected to.
  baton trust                    Choose which passkeys may give this machine work.
  baton work                     Run the tasks you release on the website. Leave it running.

If you keep several Claude accounts apart with CLAUDE_CONFIG_DIR, add
--config-dir <folder> to link or unlink, once per account.`;

const FILE = process.env.BATON_MACHINE_FILE ?? join(homedir(), ".baton", "machine.json");

/**
 * `folders` is which folder each project was last linked in, and `trusted` the
 * passkeys accepted here. Neither leaves this machine.
 * @typedef {{
 *   server: string, machine: string, token: string, id?: string,
 *   folders?: Record<string, string>, trusted?: import("./worker.js").Trusted,
 * }} Saved
 */

class Problem extends Error {}

/** @returns {Saved} */
function saved() {
  try {
    return JSON.parse(readFileSync(FILE, "utf8"));
  } catch {
    throw new Problem("This machine is not set up yet. Add it under Settings on the website, then run baton setup.");
  }
}

/** @param {Saved} state */
function save(state) {
  mkdirSync(dirname(FILE), { recursive: true, mode: 0o700 });
  writeFileSync(FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(FILE, 0o600); // the mode above only applies to a new file
}

/**
 * @param {string} server
 * @param {string} method
 * @param {string} path
 * @param {string} [token]
 * @param {unknown} [body]
 * @returns {Promise<any>}
 */
async function call(server, method, path, token, body) {
  let res;
  try {
    res = await fetch(`${server}/api${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A redirect could carry the code somewhere other than the address typed.
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const cause = /** @type {any} */ (err).cause?.message ?? /** @type {Error} */ (err).message;
    throw new Problem(`Could not reach ${server}: ${cause}`);
  }
  /** @type {any} */
  const data = await res.json().catch(() => null);
  if (res.status === 401) throw new Problem(`${server} does not recognise this machine any more. Run baton setup again.`);
  if (!res.ok || data === null) throw new Problem(data?.error ?? `${server} answered with HTTP ${res.status}`);
  return data;
}

/**
 * @param {string | undefined} address
 * @param {string | undefined} code
 */
async function setup(address, code) {
  if (!address || !code) throw new Problem(USAGE);
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Problem(`"${address}" is not an address. It should look like https://baton.example.com`);
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Problem("Use the https:// address, so the token is not sent where others can read it.");
  }
  const got = await call(url.origin, "POST", "/pair", undefined, { code, platform: process.platform });
  // Folders stay linked when a machine is set up again. Trust has to be given afresh.
  let folders = {};
  try { folders = saved().folders ?? {}; } catch { /* the first time */ }
  save({ server: url.origin, ...got, folders });
  console.log(`Connected as ${got.machine}. Next, run baton link inside a project's folder.`);
}

/**
 * @param {string[]} args
 * @param {string | undefined} configDir
 */
function claude(args, configDir) {
  const res = spawnSync("claude", args, {
    encoding: "utf8",
    env: configDir ? { ...process.env, CLAUDE_CONFIG_DIR: configDir } : process.env,
  });
  if (res.error) {
    throw new Problem(
      "Could not run claude. Install Claude Code and check that `claude --version` works in this terminal." +
        (process.platform === "win32" ? " On Windows, use the native installer rather than npm." : ""),
    );
  }
  return { ok: res.status === 0, output: `${res.stdout}${res.stderr}`.trim() };
}

/** @returns {boolean} */
function detectGit() {
  return spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).status === 0;
}

/**
 * @param {string} server
 * @param {string} token
 * @returns {Promise<string>}
 */
async function createNewProject(server, token) {
  const suggested = basename(process.cwd());
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const name = (await rl.question(`Project name [${suggested}]: `)).trim() || suggested;
  rl.close();
  const vcs = detectGit() ? "git" : "none";
  try {
    const created = await call(server, "POST", "/projects", token, { name, vcs });
    console.log(`Created ${created.name}.`);
    return created.id;
  } catch (err) {
    if (!(err instanceof Problem) || !/already a project called/.test(/** @type {Error} */ (err).message)) throw err;
    const rl2 = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl2.question(`${/** @type {Error} */ (err).message}. Link to it instead? `)).trim().toLowerCase();
    rl2.close();
    if (answer === "yes" || answer === "y") return name;
    throw new Problem("Not linked.");
  }
}

/**
 * @param {string} server
 * @param {string} token
 * @param {{ id: string, name: string }[]} projects
 */
async function choose(server, token, projects) {
  if (projects.length === 0) {
    if (!process.stdin.isTTY) throw new Problem("There are no projects yet. Run baton link in a terminal to create one.");
    return createNewProject(server, token);
  }
  if (!process.stdin.isTTY) throw new Problem("Say which project: baton link <project>");
  projects.forEach((p, i) => console.log(`  ${i + 1}. ${p.name}`));
  console.log(`  ${projects.length + 1}. New project`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("Which project is this folder? ")).trim();
  rl.close();
  if (Number(answer) === projects.length + 1) return createNewProject(server, token);
  return projects[Number(answer) - 1]?.id ?? answer;
}

/**
 * @param {string | undefined} wanted
 * @param {(string | undefined)[]} configDirs
 */
async function link(wanted, configDirs) {
  const { server, token } = saved();
  const { projects } = await call(server, "GET", "/projects", token);
  const project = await call(server, "POST", "/links", token, { project: wanted ?? (await choose(server, token, projects)) });
  for (const dir of configDirs) {
    // Local scope: kept in your own Claude config for this folder only, so
    // nothing lands in the repository for someone else to pull.
    claude(["mcp", "remove", "--scope", "local", "baton"], dir);
    const added = claude(
      ["mcp", "add", "--scope", "local", "--transport", "http", "baton", `${server}/mcp`,
        "--header", `Authorization: Bearer ${token}`, "--header", `X-Baton-Project: ${project.id}`],
      dir,
    );
    if (!added.ok) throw new Problem(`Claude Code refused: ${added.output.replaceAll(token, "[token]")}`);
  }
  const state = saved();
  save({ ...state, folders: { ...state.folders, [project.id]: process.cwd() } });
  console.log(`This folder is now ${project.name}. Start a new Claude Code session here to use it.`);
}

/** @param {(string | undefined)[]} configDirs */
async function unlink(configDirs) {
  const { server, token } = saved();
  /** @type {string | undefined} */
  let project;
  for (const dir of configDirs) {
    project ??= /x-baton-project:\s*(\S+)/i.exec(claude(["mcp", "get", "baton"], dir).output)?.[1];
    claude(["mcp", "remove", "--scope", "local", "baton"], dir);
  }
  if (project) {
    await call(server, "DELETE", `/links/${encodeURIComponent(project)}`, token);
    const state = saved();
    const { [project]: _, ...folders } = state.folders ?? {};
    save({ ...state, folders });
  }
  console.log("This folder is no longer linked.");
}

async function status() {
  const { server, token } = saved();
  const got = await call(server, "GET", "/projects", token);
  /** @type {{ name: string, linked: boolean }[]} */
  const projects = got.projects;
  const linked = projects.filter((p) => p.linked).map((p) => p.name);
  console.log(`${got.machine}, connected to ${server}`);
  const { trusted } = saved();
  console.log(trusted ? `Trusted passkeys: ${trusted.keys.map((k) => k.name).join(", ")}` : "Not set up for unattended runs. Run baton work to start.");
  console.log(linked.length ? `Linked projects: ${linked.join(", ")}` : "No folders linked yet.");
}

/**
 * The one moment of trust: from here on, this machine checks signatures itself
 * and does not ask the server whose they are.
 */
async function trust() {
  const { server, token } = saved();
  /** @type {import("./worker.js").Trusted} */
  const offered = await call(server, "GET", "/passkeys", token);
  if (offered.keys.length === 0) throw new Problem("You have no passkeys yet.");
  console.log("These passkeys would be able to give this machine work, and allow commands on it:\n");
  for (const key of offered.keys) console.log(`  ${key.name}  (${fingerprint(key)})`);
  if (!process.stdin.isTTY) throw new Problem("Run baton trust in a terminal, so that you can answer.");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("\nAre these all yours? Type yes to trust them: ")).trim().toLowerCase();
  rl.close();
  if (answer !== "yes") throw new Problem("Nothing was changed.");
  save({ ...saved(), trusted: offered });
  console.log("Trusted. Run this again when you add or remove a passkey.");
}

async function work() {
  if (!saved().trusted) await trust();
  const { server, token, trusted } = saved();
  const { id, machine } = await call(server, "GET", "/projects", token);
  const worker = new Worker({
    server, machine: id, home: dirname(FILE), claude: process.env.BATON_CLAUDE,
    trusted: /** @type {import("./worker.js").Trusted} */ (trusted),
    folders: () => saved().folders ?? {},
    call: (method, path, body) => call(server, method, path, token, body),
    say: (line) => console.log(`${new Date().toLocaleTimeString()}  ${line}`),
  });
  const problem = worker.problem();
  if (problem) throw new Problem(problem);
  const wait = Number(process.env.BATON_POLL_MS) || 20_000;
  let going = true;
  /** @type {() => void} */ let wake = () => {};
  const stop = () => {
    if (!going) process.exit(1);
    going = false;
    worker.stopCurrent?.();
    wake();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(`${machine} is ready for work from ${server}. Press Ctrl+C to stop.`);
  let quiet = false;
  while (going) {
    try {
      const did = await worker.once();
      if (quiet) console.log("Connected again.");
      quiet = false;
      if (did) continue;
    } catch (err) {
      if (/does not recognise this machine/.test(/** @type {Error} */ (err).message)) throw err;
      if (!quiet) console.error(`${/** @type {Error} */ (err).message}. Still trying.`);
      quiet = true;
    }
    await /** @type {Promise<void>} */ (new Promise((r) => { wake = r; setTimeout(r, wait); }));
  }
}

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { "config-dir": { type: "string", multiple: true }, help: { type: "boolean", short: "h" } },
  });
  const [command, ...rest] = positionals;
  const dirs = values["config-dir"]?.map((d) => resolve(d)) ?? [undefined];
  if (!command || values.help) console.log(USAGE);
  else if (command === "setup") await setup(rest[0], rest[1]);
  else if (command === "link") await link(rest[0], dirs);
  else if (command === "unlink") await unlink(dirs);
  else if (command === "status") await status();
  else if (command === "trust") await trust();
  else if (command === "work") await work();
  else throw new Problem(USAGE);
} catch (err) {
  const expected = err instanceof Problem || /** @type {any} */ (err).code?.startsWith("ERR_PARSE_ARGS");
  console.error(expected ? /** @type {Error} */ (err).message : err);
  process.exitCode = 1;
}
