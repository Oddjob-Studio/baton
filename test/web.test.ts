import assert from "node:assert/strict";
import { after, test } from "node:test";
import { YOU } from "../src/core/types.ts";
import { markdown } from "../src/web/html.ts";
import { safeNext } from "../src/signin.ts";
import { start } from "./helpers.ts";

const t = await start();
after(t.stop);
const MAC = { kind: "claude" as const, label: "mac" };

test("nothing but the sign-in pages opens without signing in", async () => {
  const b = t.browser();
  for (const path of ["/", "/p/x", "/t/1", "/settings", "/trash", "/search?q=a", "/activity"]) {
    const res = await b.get(path);
    assert.equal(res.status, 303, path);
    assert.equal(res.headers.get("location"), `/login?next=${encodeURIComponent(path)}`);
  }
  assert.equal((await b.form("/projects/new", { name: "Sneaky" })).status, 303);
  assert.equal((await t.view()).projects().length, 0);
});

test("a form posted from another site is refused", async () => {
  const b = await t.signedIn();
  for (const origin of ["https://evil.example", "null", ""]) {
    const res = await b.send("/projects/new", {
      method: "POST", body: new URLSearchParams({ name: "Forged" }), headers: { origin },
    });
    assert.equal(res.status, 403);
  }
  assert.equal((await t.view()).projects().length, 0);
});

test("a project and its tasks, from start to finish", async () => {
  const b = await t.signedIn();
  const made = await b.form("/projects/new", { name: "Vacation", kind: "general", vcs: "none", description: "**warm**" });
  assert.equal(made.headers.get("location"), "/p/vacation");
  await b.form("/p/vacation/tasks", { title: "Research towns", priority: "high", dueOn: "2030-01-02" });
  await b.form("/p/vacation/tasks", { title: "Itinerary", dependsOn: "#1" });
  let page = await (await b.get("/p/vacation")).text();
  assert.match(page, /<strong>warm<\/strong>/);
  assert.match(page, /waits on <a href="\/t\/1">#1<\/a>/);
  assert.equal((await b.form("/t/1/edit", {
    version: "1", title: "Research beach towns", body: "", priority: "low", dueOn: "", dependsOn: "", parentId: "",
  })).status, 303);
  assert.equal((await t.view()).task(1).dueOn, null);
  await b.form("/t/1/notes", { body: "Found three" });
  await b.form("/t/1/state", { to: "done" });
  assert.deepEqual((await t.view()).task(2).blockedBy, []);
  page = await (await b.get("/t/1")).text();
  assert.match(page, /Found three/);
  assert.match(page, /high → low/);
  assert.match(await (await b.get("/search?q=beach")).text(), /Research beach towns/);

  await t.change((s) => s.claim(MAC, { taskId: 2 }));
  await t.change((s) => s.setState(YOU, 2, "needs_me", { question: "Which week?" }));
  assert.match(await (await b.get("/")).text(), /Needs you[\s\S]*Which week\?/);
  await b.form("/t/2/answer", { body: "The second" });
  assert.equal((await t.view()).task(2).state, "open");

  await b.form("/p/vacation/bulk", [["id", "1"], ["id", "2"], ["do", "delete"]]);
  assert.equal((await t.view()).tasks().length, 0);
  assert.match(await (await b.get("/trash")).text(), /Research beach towns/);
  await b.form("/trash/task/1/restore", {});
  assert.equal((await t.view()).task(1).state, "done");
  for (const path of ["/", "/activity", "/activity?project=vacation", "/settings", "/p/vacation/edit", "/t/1/edit", "/p/vacation/notes/new"]) {
    assert.equal((await b.get(path)).status, 200, path);
  }
  assert.equal((await b.get("/t/999")).status, 404);
  assert.equal((await b.get("/t/abc")).status, 404);
  assert.equal((await b.form("/p/vacation/tasks", { title: " " })).status, 400);
});

test("bulk only touches the project it was sent from", async () => {
  const b = await t.signedIn();
  await t.change((s) => s.createProject(YOU, { name: "One" }));
  await t.change((s) => s.createProject(YOU, { name: "Two" }));
  const other = await t.change((s) => s.createTask(YOU, "two", { title: "safe" }));
  await b.form("/p/one/bulk", { id: String(other.id), do: "delete" });
  assert.equal((await t.view()).task(other.id).title, "safe");
});

test("a clashing edit keeps what you typed", async () => {
  const b = await t.signedIn();
  await t.change((s) => s.createProject(YOU, { name: "Clash" }));
  const n = await t.change((s) => s.createNote(YOU, { projectId: "clash", title: "Plan", body: "v1" }));
  await t.change((s) => s.updateNote(MAC, n.id, { body: "agent's" }));
  const res = await b.form(`/n/${n.id}/edit`, { version: "1", title: "Plan", body: "my words" });
  assert.equal(res.status, 409);
  const page = await res.text();
  assert.match(page, /my words/);
  assert.match(page, /name="version" value="2"/);
  assert.equal((await t.view()).note(n.id).body, "agent's");
  assert.equal((await b.form(`/n/${n.id}/edit`, { version: "2", title: "Plan", body: "my words" })).status, 303);
});

test("text written by an agent cannot become markup", async () => {
  const b = await t.signedIn();
  await t.change((s) => s.createProject(MAC, { name: "Xss", description: "<script>a()</script>" }));
  const bad = `"><img src=x onerror=alert(1)>`;
  const task = await t.change((s) => s.createTask(MAC, "xss", { title: bad, body: `${bad}\n[x](javascript:alert(1)) ![p](https://spy.example/x.png)` }));
  await t.change((s) => s.setState(YOU, task.id, "needs_me", { question: bad }));
  for (const path of ["/", "/p/xss", `/t/${task.id}`, `/t/${task.id}/edit`, "/search?q=onerror", `/search?q=${encodeURIComponent(bad)}`, "/activity"]) {
    const res = await b.get(path);
    const page = await res.text();
    assert.doesNotMatch(page, /<img|<script>a|href="javascript/, path);
    assert.match(res.headers.get("content-security-policy")!, /script-src 'self'/);
  }
  assert.match(markdown("![p](https://spy.example/x.png)").value, /<a href="https:\/\/spy/);
});

test("signing in only ever sends you to this site", () => {
  for (const bad of ["//evil.example", "https://evil.example", "/\\evil.example", "javascript:x", undefined, "/\t/evil.example"]) {
    assert.ok(!safeNext(bad).includes("evil") && safeNext(bad).startsWith("/"), String(bad));
  }
  assert.equal(safeNext("/search?q=1"), "/search?q=1");
});

test("attempts to set up a machine are counted per caller, whatever address they claim", async () => {
  const left = async (forwarded: string) => {
    const res = await fetch(`${t.url}/api/pair`, { method: "POST", headers: { "x-forwarded-for": forwarded } });
    return Number(res.headers.get("ratelimit-remaining"));
  };
  const first = await left("203.0.113.7, 198.51.100.1, 192.0.2.1");
  assert.equal(await left("9.9.9.9, 203.0.113.7, 198.51.100.1, 192.0.2.2"), first - 1);
  assert.equal(await left("203.0.113.8, 198.51.100.1, 192.0.2.3"), first, "someone else has their own count");
});

test("signing in goes through the sign-in app, and signing out ends it there", async () => {
  const out = new URL((await t.browser().get("/login?next=/t/1")).headers.get("location")!);
  assert.equal(out.origin, t.authUrl);
  assert.equal(out.searchParams.get("redirect_uri"), `${t.url}/auth/callback`);
  const b = await t.signedIn();
  assert.match(await (await b.get("/settings")).text(), new RegExp(`href="${t.authUrl}"`));
  const copy = t.browser(b.cookie());
  await b.form("/logout", {});
  assert.equal((await copy.get("/")).status, 303, "the token itself is dead, not only the cookie");
});
