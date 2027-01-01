import assert from "node:assert/strict";
import { after, test } from "node:test";
import { YOU } from "../src/core/types.ts";
import { start } from "./helpers.ts";

const t = await start();
after(t.stop);
await t.change((s) => s.createProject(YOU, { name: "Site", kind: "code", description: "Run tests first" }));
await t.change((s) => s.createProject(YOU, { name: "Other" }));
const mac = await t.machine("MacBook");
const pc = await t.machine("Desktop");

test("without a valid token, /mcp says how to sign in", async () => {
  for (const auth of [undefined, "Bearer nope", "Basic abc"]) {
    const res = await fetch(`${t.url}/mcp`, { method: "POST", body: "{}", headers: auth ? { authorization: auth } : {} });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate")!, /resource_metadata="http:\/\/localhost:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
});

test("pick up a task in a linked folder, work on it and report", async () => {
  const { client, call } = await t.claude(mac.token, "site");
  assert.match(client.getInstructions()!, /This folder is the project "Site"/);
  const made = await call("create_tasks", { tasks: [
    { key: "plan", title: "Plan it", body: "Think" },
    { title: "Build it", dependsOn: ["plan"], priority: "urgent" },
    { title: "On the PC", machine: "Desktop", priority: "urgent" },
  ] });
  assert.match(made, /#2 \[open\] Build it \(urgent; waits on #1\)/);
  const got = await call("claim_task");
  assert.match(got, /#1 \[in_progress\] Plan it/);
  const claim = /Claim code: (\w+)/.exec(got)![1];
  assert.match(await call("claim_task"), /Nothing is ready to start here/);
  assert.match(await call("set_task_state", { task: 1, state: "done" }), /^ERROR: .*claim code/);
  assert.match(await call("set_task_state", { task: 1, state: "done", claim, report: "Planned" }), /Saved/);
  assert.match(await call("get_task", { task: "#1" }), /Report on #1 - Claude on MacBook[\s\S]*Planned/);
  assert.equal((await t.view()).task(1).createdBy.label, "MacBook");

  const desktop = await t.claude(pc.token, "site");
  assert.match(await desktop.call("claim_task"), /#2 |#3 /);
  assert.match(await desktop.call("claim_task"), /#2 |#3 /);
  assert.match(await call("claim_task", { task: 3 }), /^ERROR: .*already being worked on by Desktop/);
  await client.close();
  await desktop.client.close();
});

test("with no folder linked, a project has to be named", async () => {
  const { call } = await t.claude(mac.token, "no-such-project");
  assert.match(await call("claim_task"), /^ERROR: say which project/);
  assert.match(await call("write_note", { project: "Other", title: "Findings", body: "Port was closed" }), /Saved note/);
  assert.match(await call("search", { words: "port closed" }), /Findings/);
  assert.match(await call("get_project", { project: "site" }), /Run tests first/);
  assert.match(await call("list_projects"), /other: Other/);
  assert.match(await call("recent_activity"), /Claude on MacBook added a note/);
  assert.match(await call("update_task", { task: 2, dueOn: "2030-05-01" }), /due 2030-05-01/);
  assert.match(await call("update_task", { task: 2, dueOn: "" }), /^Saved/);
  assert.equal((await t.view()).task(2).dueOn, null);
});

test("a removed machine is cut off, and its token never opens the website", async () => {
  const gone = await t.machine("Old");
  const res = await fetch(`${t.url}/`, { redirect: "manual", headers: { authorization: `Bearer ${gone.token}`, cookie: `baton=${gone.token}` } });
  assert.equal(res.status, 303);
  await t.change((s) => s.removeMachine("old"));
  await assert.rejects(t.claude(gone.token));
});

test("a connected Claude app can use the notebook, and its token opens nothing else", async () => {
  const token = t.claudeApp();
  const app = await t.claude(token);
  assert.match(await app.call("create_tasks", { project: "other", tasks: [{ title: "From phone" }] }), /From phone/);
  assert.match(await app.call("recent_activity"), /Claude/);
  await app.client.close();
  assert.equal((await t.browser(`baton=${token}`).get("/")).status, 303);
  const website = (await t.signedIn()).cookie().split("=")[1]!;
  await assert.rejects(t.claude(website), "and a browser's sign-in does not open /mcp");
});
