import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { YOU, type Run } from "../src/core/types.ts";
import { checkSigned } from "../src/machine/signed.js";
import { bundled, gate, Worker } from "../src/machine/worker.js";
import { FakePasskey, start } from "./helpers.ts";

const t = await start();
after(t.stop);
const dir = mkdtempSync(join(tmpdir(), "baton-runs-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const log = join(dir, "log");
process.env.FAKE_LOG = log;
process.env.SSH_AUTH_SOCK = "/tmp/your-agent";

// What would reach your phone.
const sent: { topic: string; title: string; message: string; click: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (to: string, init: RequestInit) => {
  if (!String(to).startsWith("https://ntfy.example")) return realFetch(to, init);
  sent.push(JSON.parse(String(init.body)));
  return new Response("{}");
}) as typeof fetch;
after(() => void (globalThis.fetch = realFetch));

const repo = join(dir, "site");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
execFileSync("git", ["init", "-q", "-b", "main", repo]);
git("config", "user.email", "t@example.com");
git("config", "user.name", "T");
git("commit", "-q", "--allow-empty", "-m", "start");

const { machine, token } = await t.machine("Studio");
const call = async (method: string, path: string, body?: unknown, as = token) => {
  const res = await realFetch(`${t.url}/api${path}`, {
    method, headers: { authorization: `Bearer ${as}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const got = (await res.json()) as any;
  if (!res.ok) throw new Error(got.error);
  return got;
};
const worker = (over: object = {}) => new Worker({
  server: t.url, machine: machine.id, home: join(dir, "home"), work: join(dir, "work"), claude: join(import.meta.dirname, "fake-claude.mjs"),
  trusted: { domain: "localhost", keys: [t.passkey.shared] }, folders: () => ({ site: repo }), call, beatMs: 100, ...over,
});
await t.change((b) => {
  b.createProject(YOU, { name: "Site", kind: "code", description: "About it" });
  b.linkMachine("site", machine.id);
  b.updateProject(YOU, "site", { askFirst: "./deploy.sh\n" });
  b.setNotifyUrl("https://ntfy.example/topic-name");
});
const you = await t.signedIn();

/** Presses the button, as sign.js does, and returns what came back. */
async function sign(path: string, fields: Record<string, string> | [string, string][], with_ = t.passkey) {
  const asked = await (await you.form(path, fields)).json() as { order: string; challenge: string; keys: string[]; error?: string };
  if (asked.error) return { status: 400, body: { error: asked.error } };
  return you.json("/runs", { order: asked.order, proof: with_.sign(asked.order, t.url) });
}
const task = (body: string) => t.change((b) => b.createTask(YOU, "site", { title: "A job", body }).id);
async function release(body: string): Promise<{ id: string; taskId: number }> {
  const taskId = await task(body);
  const res = await sign(`/t/${taskId}/release`, { machineId: machine.id, model: "sonnet", instruction: "Be brief" });
  assert.equal(res.status, 200, res.body.error);
  return { id: res.body.next.slice(3), taskId };
}
const runOf = async (id: string): Promise<Run> => (await t.view()).run(id);
const logged = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const ran = () => logged().filter((l) => l.ran).map((l) => l.ran);
beforeEach(() => { rmSync(log, { force: true }); sent.length = 0; });

test("release, get blocked, allow one thing, and finish", async () => {
  const { id, taskId } = await release([
    "WRITE a.txt", "RUN ./deploy.sh staging && ls", "RUN ./deploy.sh staging", "RUN npm test", "RUN git push origin main", "RUN danger", "WRITE b.txt",
  ].join("\n"));
  assert.equal((await t.view()).task(taskId).state, "in_progress");
  assert.match(await (await you.get(`/r/${id}`)).text(), /Waiting for its machine/);

  assert.equal(await worker().once(), true);
  let run = await runOf(id);
  assert.equal(run.state, "needs_me");
  assert.deepEqual(ran(), ["npm test"], "nothing that needed you has run");
  assert.deepEqual(run.asks.map((a) => JSON.parse(a.input).command), ["./deploy.sh staging", "git push origin main"]);
  assert.match(run.report, /Blocked for another reason[\s\S]*danger/);
  assert.deepEqual(sent.map((s) => [s.title, s.message, s.click]), [["Baton needs you", `Task #${taskId}`, `${t.url}/r/${id}`]]);
  assert.equal((await t.view()).task(taskId).state, "needs_me");
  const page = await (await you.get(`/r/${id}`)).text();
  assert.match(page, /\.\/deploy\.sh staging/);
  assert.equal(await worker().once(), false, "it waits for you");

  const answered = await sign(`/r/${id}/answer`, [["allow", run.asks[0]!.id], ["message", "Not the push"]]);
  assert.equal(answered.status, 200, answered.body.error);
  // A new worker, as after a restart: what it needs is on disk and in the signature.
  await worker().once();
  run = await runOf(id);
  assert.deepEqual(ran(), ["npm test", "./deploy.sh staging"], "once, although it was tried twice");
  assert.equal(run.state, "needs_me", "and the second try has to be asked about again");
  const [first, , second] = logged();
  assert.match(first.prompt, /Be brief[\s\S]*About it/);
  assert.equal(first.ssh, null);
  assert.equal(second === undefined, false);
  const resumed = logged().findLast((l) => l.args);
  assert.equal(resumed.args[resumed.args.indexOf("--resume") + 1], first.args[first.args.indexOf("--session-id") + 1]);
  assert.match(resumed.prompt, /said no[\s\S]*git push origin main[\s\S]*Not the push/);

  assert.equal((await sign(`/r/${id}/answer`, { message: "SAY all good" })).status, 200);
  await worker().once();
  run = await runOf(id);
  assert.equal(run.state, "done");
  assert.equal(git("rev-parse", run.branch!), run.commit);
  assert.deepEqual(git("ls-tree", "--name-only", run.branch!).split("\n"), ["a.txt", "b.txt"]);
  assert.equal(git("status", "--porcelain"), "", "your own copy is left alone");
  assert.equal(git("branch", "--show-current"), "main");
  assert.ok(!existsSync(join(dir, "work", id)));
  const book = await t.view();
  assert.equal(book.task(taskId).state, "review");
  assert.match(book.notes({ taskId })[0]!.body, /all good[\s\S]*baton\/task-/);
  assert.equal(sent.length, 3);
});

test("the worker takes nobody's word for it", async () => {
  /** Changes the saved run the way someone with the database could. */
  const meddle = async (body: string, change: (run: Run) => Partial<Run>, over = {}): Promise<Run> => {
    const { id } = await release(body);
    const run = await runOf(id);
    await t.change((b) => { b.records.runs.set(id, { ...run, ...change(run) }); b.beat(id); });
    await worker(over).once();
    return runOf(id);
  };
  const stranger = new FakePasskey();
  const edited = (run: Run) => run.order.replace("npm test", "rm -rf /");
  for (const [change, why] of [
    [(r: Run) => ({ order: edited(r) }), /for something else/],
    [(r: Run) => ({ order: edited(r), proof: JSON.stringify(stranger.sign(edited(r), t.url)) }), /not trusted here/],
    [(r: Run) => ({ proof: JSON.stringify(t.passkey.sign(r.order, "https://evil.example")) }), /another site/],
    [(r: Run) => { const order = r.order.replace(`"machine":"studio"`, `"machine":"other"`); return { order, proof: JSON.stringify(t.passkey.sign(order, t.url)) }; }, /another machine/],
    [(r: Run) => { const order = r.order.replace(/"expiresAt":"[^"]+"/, `"expiresAt":"2020-01-01T00:00:00.000Z"`); return { order, proof: JSON.stringify(t.passkey.sign(order, t.url)) }; }, /too long ago/],
  ] as const) {
    const run = await meddle("RUN npm test", change);
    assert.equal(run.state, "failed");
    assert.match(run.report, why);
  }
  const unlinked = await meddle("RUN npm test", () => ({}), { folders: () => ({}) });
  assert.match(unlinked.report, /no folder is linked/);
  assert.deepEqual(ran(), []);
});

test("a signature cannot be used again, or for something else", async () => {
  const { id } = await release("RUN ./deploy.sh staging\nRUN git push");
  const before = await runOf(id);
  await worker().once();
  const run = await runOf(id);
  const again = async (change: Partial<Run>): Promise<Run> => {
    await t.change((b) => { b.records.runs.set(id, { ...run, ...change }); b.beat(id); });
    await worker().once();
    return runOf(id);
  };
  const answer = (over: object): Partial<Run> => {
    const order = JSON.stringify({
      baton: 1, kind: "answer", run: id, server: t.url, round: run.round, commit: run.commit, allow: [run.asks[0]], refuse: [run.asks[1]],
      message: "", issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), ...over,
    });
    return { state: "answered", answer: order, answerProof: JSON.stringify(t.passkey.sign(order, t.url)) };
  };
  // Each of these is really signed by you, and still not good for this.
  const swapped = { ...run.asks[0]!, input: JSON.stringify({ command: "./deploy.sh production" }) };
  assert.match((await again(answer({ allow: [swapped] }))).report, /does not match what was asked/);
  assert.match((await again(answer({ round: 7 }))).report, /did not ask/);
  assert.match((await again(answer({ run: "x" }))).report, /another run/);
  assert.match((await again(answer({ commit: "0".repeat(40) }))).report, /does not match/);
  assert.match((await again({ ...before, state: "released" })).report, /already been started here/);
  assert.deepEqual(ran(), []);

  // The branch moved on after you looked, so what you allowed no longer applies.
  const work = join(dir, "work", id);
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "moved"], { cwd: work });
  assert.equal((await again(answer({}))).state, "needs_me");
  assert.deepEqual(ran(), []);
});

test("Claude and a machine's token can neither release nor allow anything", async () => {
  const id = await task("RUN npm test");
  const claude = await t.claude(token, "site");
  assert.match(await claude.call("update_project", { project: "site", askFirst: "", description: "x" }), /Saved/);
  assert.equal((await t.view()).project("site").askFirst, "./deploy.sh");
  await assert.rejects(t.change((b) => b.updateProject({ kind: "claude", label: "x" }, "site", { askFirst: "" })), /only the user/);

  const order = JSON.stringify((await t.view()).draftRelease(id, { run: crypto.randomUUID(), server: t.url, machineId: machine.id, instruction: "", model: "opus" }));
  const post = (headers: Record<string, string>) => realFetch(`${t.url}/runs`, {
    method: "POST", redirect: "manual", body: JSON.stringify({ order, proof: t.passkey.sign(order, t.url) }),
    headers: { origin: t.url, "content-type": "application/json", ...headers },
  });
  assert.equal((await post({ authorization: `Bearer ${token}` })).status, 303);
  assert.equal((await post({ cookie: `baton=${token}` })).status, 303);
  const unsigned = await sign(`/t/${id}/release`, { machineId: machine.id, model: "opus" }, new FakePasskey());
  assert.match(unsigned.body.error, /not trusted/);

  const run = await release("RUN ./deploy.sh staging");
  assert.match(await claude.call("claim_task", { task: run.taskId }), /ERROR.*unattended run/);
  assert.match(await claude.call("set_task_state", { task: run.taskId, state: "done" }), /ERROR.*unattended run/);
  assert.equal((await you.form(`/t/${run.taskId}/delete`, {})).status, 400);
  const other = await t.machine("Other");
  await assert.rejects(call("POST", `/worker/runs/${run.id}/beat`, {}, other.token), /no such run/);
  await you.form(`/r/${run.id}/stop`, {});
  assert.equal((await t.view()).task(run.taskId).state, "open");
});

test("changes made while you were reading have to be looked at again", async () => {
  const id = await task("RUN npm test");
  const asked = await (await you.form(`/t/${id}/release`, { machineId: machine.id, model: "default" })).json() as { order: string };
  await t.change((b) => b.updateTask({ kind: "claude", label: "x" }, id, { body: "RUN something else" }));
  const res = await you.json("/runs", { order: asked.order, proof: t.passkey.sign(asked.order, t.url) });
  assert.match(res.body.error, /changed while you were releasing/);
  assert.equal((await t.view()).runs({ taskId: id }).length, 0);
});

test("stopping a run ends it, and errors are passed on", async () => {
  const { id, taskId } = await release("WRITE half.txt\nWAIT");
  const going = worker().once();
  while (!logged().length) await new Promise((r) => setTimeout(r, 50));
  await you.form(`/r/${id}/stop`, {});
  await going;
  assert.equal((await runOf(id)).state, "stopped");
  assert.equal((await t.view()).task(taskId).state, "open");
  assert.equal(sent.length, 0, "you know already");

  const crashed = await release("CRASH OAuth session expired and could not be refreshed: Failed to authenticate");
  await worker().once();
  const run = await runOf(crashed.id);
  assert.equal(run.state, "failed");
  assert.match(run.report, /claude auth login/);
  assert.equal(sent[0]!.title, "Baton could not finish");

  process.env.FAKE_VERSION = "2.1.116";
  assert.match(worker().problem()!, /too old/);
  delete process.env.FAKE_VERSION;
  assert.equal(worker().problem(), null);
});

test("a question reaches you, and needs an answer", async () => {
  const { id } = await release("SAY Looked around.\nSAY QUESTION: Which colour?");
  await worker().once();
  assert.equal((await runOf(id)).question, "Which colour?");
  assert.match((await sign(`/r/${id}/answer`, {})).body.error, /write an answer/);
  assert.equal((await sign(`/r/${id}/answer`, { message: "Blue" })).status, 200);
  await worker().once();
  assert.equal((await runOf(id)).state, "done");
});

test("signatures: only the right text, site, domain and a check that it was you", () => {
  const key = new FakePasskey();
  const trusted = { domain: "localhost", keys: [key.shared] };
  const at = "http://localhost:1";
  checkSigned("text", key.sign("text", at), trusted, at);
  for (const proof of [
    key.sign("other", at), key.sign("text", "http://localhost:2"), key.sign("text", at, { domain: "example.com" }),
    key.sign("text", at, { flags: 0x01 }), key.sign("text", at, { type: "webauthn.create" }), new FakePasskey().sign("text", at),
    { ...key.sign("text", at), signature: key.sign("other", at).signature }, { ...new FakePasskey().sign("text", at), id: key.id },
  ]) assert.throws(() => checkSigned("text", proof, trusted, at));
});

test("joined commands are spotted, and single ones left alone", () => {
  const ask = ["git push", "./deploy.sh"];
  for (const c of ["npm test && git push", "git push; ls", "ls | ./deploy.sh x", "a\ngit push origin", "(ls; git push)", "git push && ls"]) assert.ok(bundled(c, ask), c);
  for (const c of ["git push", "git push origin main 2>&1", "git commit -m 'x && git push'", 'git push -o "a; b"', "git pushy && ls", "npm test && ls"]) assert.ok(!bundled(c, ask), c);
});

test("one approval is one run, even for two calls at once, and only for what is on the list", async () => {
  const call = { tool: "Bash", input: { command: "git push" } };
  const door = await gate({ askFirst: ["git push"], allow: [call], holds: () => true });
  const hook = async (event: string, id: string, command = "git push"): Promise<any> => ((await (await realFetch(door.url, {
    method: "POST", body: JSON.stringify({ hook_event_name: event, tool_name: "Bash", tool_input: { command }, tool_use_id: id }),
  })).json()) as any).hookSpecificOutput;
  assert.equal((await hook("PreToolUse", "a")).permissionDecision, "allow");
  assert.equal(await hook("PreToolUse", "b"), undefined);
  assert.equal((await hook("PermissionRequest", "a")).decision.behavior, "allow");
  assert.equal(await hook("PermissionRequest", "b"), undefined);
  assert.equal(await hook("PermissionRequest", "c", "rm -rf /"), undefined);
  door.close();
  assert.deepEqual([door.asked.length, door.refused.map((c) => c.input.command)], [1, ["rm -rf /"]]);
});

test("a run whose worker died is given up on, and a busy one is not", async () => {
  const { id, taskId } = await release("SAY hi");
  await call("POST", "/worker/next", {});
  assert.equal((await call("POST", "/worker/next", {})).run, null);
  assert.equal((await runOf(id)).state, "running");
  await t.change((b) => void b.records.runs.set(id, { ...b.run(id), beatAt: new Date(Date.now() - 6 * 60_000).toISOString() }));
  await call("POST", "/worker/next", {});
  const run = await runOf(id);
  assert.equal(run.state, "failed");
  assert.match(run.report, /cut off/);
  assert.equal((await t.view()).task(taskId).state, "needs_me");
  assert.equal(sent.at(-1)!.title, "Baton could not finish");
});
