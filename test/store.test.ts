import assert from "node:assert/strict";
import { after, test } from "node:test";
import { TRASH_DAYS } from "../src/core/notebook.ts";
import { PAIRING_MS, Store } from "../src/core/store.ts";
import { Conflict, RuleError, YOU, type Actor } from "../src/core/types.ts";
import { testDb } from "./helpers.ts";

const MAC: Actor = { kind: "claude", label: "macbook" };
const PC: Actor = { kind: "claude", label: "desktop" };
const open: ReturnType<typeof testDb>[] = [];
after(() => Promise.all(open.map((db) => db.terminate())));

/** Two servers on one database, the way a new release briefly overlaps the old. */
async function setup() {
  let now = Date.parse("2027-01-10T12:00:00Z");
  const db = testDb();
  open.push(db);
  const clock = () => new Date(now);
  const [a, b] = [new Store(db, clock), new Store(db, clock)];
  await a.change((book) => book.createProject(YOU, { name: "Site", kind: "code" }));
  return { db, a, b, clock, pass: (ms: number) => (now += ms) };
}

test("what one server saves, another sees, and a fresh one loads", async () => {
  const { db, a, b, clock } = await setup();
  await a.change((book) => book.createTasks(MAC, "site", [{ key: "x", title: "one" }, { title: "two", dependsOn: ["x"] }]));
  assert.deepEqual((await b.view()).tasks().map((t) => t.title), ["one", "two"]);
  await b.change((book) => book.updateTask(YOU, 1, { title: "uno", dueOn: "2027-02-01" }));
  await b.change((book) => book.createNote(YOU, { taskId: 1, body: "hi" }));
  const expected = (await b.view()).tasks();
  assert.deepEqual((await a.view()).tasks(), expected);
  const fresh = await new Store(db, clock).view();
  assert.deepEqual(fresh.tasks(), expected);
  assert.equal(fresh.notes({ taskId: 1 })[0]!.body, "hi");
  assert.equal(fresh.task(2).blockedBy[0], 1);
});

test("two servers claiming at once get different tasks", async () => {
  const { a, b } = await setup();
  await a.change((book) => { for (let i = 0; i < 6; i++) book.createTask(YOU, "site", { title: `t${i}` }); });
  const take = (s: Store, actor: Actor) =>
    s.change((book) => book.claim(actor, { projectId: "site", machineId: null })!.task.id);
  const got = await Promise.all([take(a, MAC), take(b, PC), take(a, MAC), take(b, PC), take(a, MAC), take(b, PC)]);
  assert.deepEqual([...got].sort(), [1, 2, 3, 4, 5, 6]);
  const events = await a.events({ projectId: "site" });
  assert.equal(new Set(events.map((e) => e.id)).size, 13, "no history entry was overwritten");
});

test("a change that fails saves nothing, and the next one works", async () => {
  const { a, b } = await setup();
  await assert.rejects(a.change((book) => {
    book.createTask(YOU, "site", { title: "half" });
    throw new RuleError("no");
  }), /^Error: no/);
  assert.equal((await a.view()).tasks().length, 0);
  assert.equal((await b.view()).tasks().length, 0);
  await a.change((book) => book.createTask(YOU, "site", { title: "whole" }));
  assert.equal((await b.view()).task(1).title, "whole");
  await b.change((book) => book.updateTask(YOU, 1, { title: "theirs" }, 1));
  await assert.rejects(a.change((book) => book.updateTask(YOU, 1, { title: "mine" }, 1)), Conflict);
});

test("history is kept in order, by project, task and note", async () => {
  const { a } = await setup();
  await a.change((book) => book.createTasks(YOU, "site", [{ key: "x", title: "one" }, { title: "two" }]));
  await a.change((book) => book.updateTask(MAC, 2, { title: "zwei", dependsOn: [1] }));
  const note = await a.change((book) => book.createNote(YOU, { projectId: "site", title: "N", body: "b" }));
  const [latest] = await a.events({ taskId: 2 });
  assert.deepEqual(latest!.changes, { title: ["two", "zwei"], dependsOn: [[], [1]] });
  assert.equal((await a.events({ noteId: note.id })).length, 1);
  const all = await a.events({ projectId: "site" });
  assert.deepEqual(all.map((e) => e.id), [5, 4, 3, 2, 1]);
  assert.deepEqual((await a.events({ projectId: "site", before: 3 }, 1)).map((e) => e.id), [2]);
});

test("emptied trash is gone everywhere, along with its history", async () => {
  const { a, b, pass } = await setup();
  await a.change((book) => {
    book.createTask(YOU, "site", { title: "old" });
    book.createNote(YOU, { taskId: 1, body: "n" });
    book.createTask(YOU, "site", { title: "kept" });
  });
  await a.change((book) => book.deleteTask(YOU, 1));
  assert.equal((await b.view()).trash().length, 1);
  pass((TRASH_DAYS + 1) * 86_400_000);
  assert.equal(await a.emptyOldTrash(), 2);
  assert.deepEqual((await b.view()).trash(), []);
  assert.equal((await b.view()).records.notes.size, 0);
  assert.deepEqual(await b.events({ taskId: 1 }), []);
  assert.equal(await b.change((book) => book.createTask(YOU, "site", { title: "next" }).id), 3, "numbers are not reused");
});

test("a large note survives the trip, history included", async () => {
  const { a, b } = await setup();
  const big = "\u6f22".repeat(99_000);
  await a.change((book) => book.createNote(YOU, { projectId: "site", title: "Big", body: big }));
  await a.change((book) => book.updateNote(YOU, 1, { body: big.replaceAll("\u6f22", "\u5b57") }));
  assert.equal((await b.view()).note(1).body.length, 99_000);
  await assert.rejects(a.change((book) => book.updateNote(YOU, 1, { body: "x".repeat(300_001) })), /too long/);
});

test("a pairing code works once, soon; pairing again retires the old token", async () => {
  const { a, b, pass } = await setup();
  const code = await a.createPairingCode("My Mac");
  const typed = `${code.slice(0, 5)}-${code.slice(5)}`.toLowerCase();
  const first = await b.redeemPairingCode(typed, "darwin");
  assert.equal(first.machine.id, "my-mac");
  await assert.rejects(a.redeemPairingCode(code, null), RuleError);
  assert.equal((await a.authMachine(first.token))!.id, "my-mac");
  const late = await a.createPairingCode("Other");
  pass(PAIRING_MS + 1);
  await assert.rejects(a.redeemPairingCode(late, null), RuleError);
  await a.redeemPairingCode(await a.createPairingCode("my mac"), null);
  assert.equal(await b.authMachine(first.token), null);
  await assert.rejects(a.createPairingCode("!!!"), /letter or digit/);
});
