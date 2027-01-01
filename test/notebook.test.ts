import assert from "node:assert/strict";
import { test } from "node:test";
import { CLAIM_MS, Notebook, TRASH_DAYS, emptyRecords } from "../src/core/notebook.ts";
import { Conflict, NotFound, RuleError, YOU, type Actor, type Event } from "../src/core/types.ts";

const MAC: Actor = { kind: "claude", label: "macbook" };
const PC: Actor = { kind: "claude", label: "desktop" };

type Book = Notebook & { history(): Event[] };

/** Saves like the real store does, each call whole or not at all, but in memory. */
function setup() {
  let now = Date.parse("2027-01-10T12:00:00Z");
  let book = new Notebook(emptyRecords(), { task: 0, note: 0, event: 0 }, () => new Date(now));
  const saved: Event[] = [];
  const store = new Proxy({} as Book, {
    get: (_, name: string) => (...args: unknown[]) => {
      if (name === "history") return [...saved].reverse();
      const draft = book.draft();
      draft.expireClaims();
      const out = (draft as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args);
      book = draft.draft();
      saved.push(...draft.logged);
      return out;
    },
  });
  store.createProject(YOU, { name: "Site", kind: "code" });
  return { store, pass: (ms: number) => (now += ms) };
}
const add = (s: Book, title: string, more = {}) => s.createTask(YOU, "site", { title, ...more });
const next = (s: Book, actor = MAC, machineId: string | null = null) =>
  s.claim(actor, { projectId: "site", machineId });

test("the next task goes by priority, then due date, then age", () => {
  const { store } = setup();
  add(store, "plain");
  add(store, "later", { priority: "high", dueOn: "2027-03-01" });
  add(store, "sooner", { priority: "high", dueOn: "2027-02-01" });
  add(store, "undated", { priority: "high" });
  const order = [1, 2, 3, 4].map(() => next(store)!.task.title);
  assert.deepEqual(order, ["sooner", "later", "undated", "plain"]);
  assert.equal(next(store), null);
});

test("a dependency blocks until it is done, and covers subtasks too", () => {
  const { store } = setup();
  const first = add(store, "first", { priority: "low" });
  const parent = add(store, "parent", { priority: "urgent", dependsOn: [first.id] });
  const child = add(store, "child", { priority: "urgent", parentId: parent.id });
  assert.deepEqual(store.task(child.id).blockedBy, [first.id]);
  assert.equal(next(store)!.task.id, first.id);
  store.setState(YOU, first.id, "review");
  assert.equal(next(store), null, "waiting for review is not done");
  store.setState(YOU, first.id, "done");
  assert.equal(next(store)!.task.id, child.id, "subtasks come before their parent");
  store.setState(YOU, child.id, "done");
  assert.equal(next(store)!.task.id, parent.id);
  store.setState(YOU, first.id, "open");
  assert.deepEqual(store.task(parent.id).blockedBy, [first.id], "reopening blocks again");
});

test("loops are refused and leave nothing behind", () => {
  const { store } = setup();
  const a = add(store, "a");
  const b = add(store, "b", { dependsOn: [a.id] });
  const c = add(store, "c", { parentId: b.id });
  assert.throws(() => store.updateTask(YOU, a.id, { dependsOn: [b.id] }), RuleError);
  assert.throws(() => store.updateTask(YOU, a.id, { dependsOn: [a.id] }), RuleError);
  assert.throws(() => store.updateTask(YOU, b.id, { parentId: c.id }), RuleError);
  assert.throws(() => store.updateTask(YOU, c.id, { dependsOn: [b.id] }), RuleError, "child waits on parent");
  assert.throws(() => store.updateTask(YOU, a.id, { dependsOn: [c.id] }), RuleError, "through a subtask");
  assert.deepEqual(store.task(a.id).dependsOn, []);
  assert.equal(store.task(b.id).parentId, null);
});

test("a pinned task waits for its machine unless it is named", () => {
  const { store } = setup();
  const machine = store.addMachine("Desktop", "win32", "hash");
  const t = add(store, "plex", { machineId: machine.id });
  assert.equal(next(store, MAC, "macbook"), null);
  assert.equal(next(store, PC, "desktop")!.task.id, t.id);
  store.setState(YOU, t.id, "open");
  assert.equal(store.claim(MAC, { taskId: t.id })!.task.id, t.id);
});

test("only the session holding a claim can finish the task", () => {
  const { store } = setup();
  const t = add(store, "work");
  const held = next(store)!;
  assert.throws(() => store.claim(PC, { taskId: t.id }), /already being worked on by macbook/);
  assert.throws(() => store.setState(PC, t.id, "done"), RuleError);
  assert.throws(() => store.setState(MAC, t.id, "done", { claim: "WRONG1" }), RuleError);
  assert.throws(() => store.deleteTask(PC, t.id), RuleError);
  const taken = store.claim(PC, { taskId: t.id, takeOver: true })!;
  assert.throws(() => store.setState(MAC, t.id, "done", { claim: held.claim }), RuleError);
  assert.equal(store.setState(PC, t.id, "done", { claim: taken.claim.toLowerCase() }).state, "done");
  assert.equal(store.setState(YOU, t.id, "open").state, "open");
  assert.equal(store.history()[0]!.action, "reopened");
});

test("a quiet session loses its claim; an active one keeps it", () => {
  const { store, pass } = setup();
  const t = add(store, "work");
  const { claim } = next(store)!;
  pass(CLAIM_MS - 1000);
  store.createNote(MAC, { taskId: t.id, body: "halfway" });
  pass(CLAIM_MS - 1000);
  assert.equal(store.task(t.id).state, "in_progress");
  pass(2000);
  assert.equal(store.task(t.id).state, "open");
  assert.equal(store.setState(MAC, t.id, "done", { claim }).state, "done", "late, but nobody else took it");
  store.setState(YOU, t.id, "in_progress");
  pass(CLAIM_MS * 50);
  assert.equal(store.task(t.id).state, "in_progress", "one you started yourself does not expire");
});

test("needing you carries a question out and an answer back", () => {
  const { store } = setup();
  const t = add(store, "work");
  const { claim } = next(store)!;
  assert.throws(() => store.setState(MAC, t.id, "needs_me", { claim }), /say what you need/);
  store.setState(MAC, t.id, "needs_me", { claim, question: "Which colour?" });
  assert.equal(next(store), null);
  store.answer(YOU, t.id, "Blue");
  assert.equal(next(store)!.task.id, t.id);
  assert.match(store.notes({ taskId: t.id })[0]!.body, /> Which colour\?\n\nBlue/);
});

test("a batch links its own tasks, and lands whole or not at all", () => {
  const { store } = setup();
  const [a, b, c] = store.createTasks(MAC, "site", [
    { key: "b", title: "build", dependsOn: ["a"] },
    { key: "a", title: "plan" },
    { title: "detail", parent: "b", dependsOn: [] },
  ]);
  assert.deepEqual(a!.dependsOn, [b!.id]);
  assert.equal(c!.parentId, a!.id);
  const before = store.tasks().length;
  assert.throws(() => store.createTasks(MAC, "site", [{ title: "ok" }, { title: "bad", dependsOn: ["nope"] }]));
  assert.throws(() => store.createTasks(MAC, "site", [{ title: "ok" }, { title: " " }]), RuleError);
  assert.equal(store.tasks().length, before);
});

test("edits made from a stale page are refused, and old text is kept", () => {
  const { store } = setup();
  const n = store.createNote(YOU, { projectId: "site", title: "Plan", body: "mine" });
  store.updateNote(MAC, n.id, { body: "theirs" }, n.version);
  assert.throws(() => store.updateNote(YOU, n.id, { body: "mine 2" }, n.version), Conflict);
  assert.deepEqual(store.history()[0]!.changes, { body: ["mine", "theirs"] });
});

test("deleting takes subtasks along and restoring brings them back", () => {
  const { store, pass } = setup();
  const p = add(store, "parent");
  const early = add(store, "early", { parentId: p.id });
  const kid = add(store, "kid", { parentId: p.id });
  const other = add(store, "other", { dependsOn: [p.id] });
  store.deleteTask(YOU, early.id);
  pass(1000);
  assert.equal(store.deleteTask(YOU, p.id), 2);
  assert.deepEqual(store.task(other.id).blockedBy, [], "a deleted task blocks nothing");
  assert.deepEqual(store.trash().map((t) => t.id), [p.id, early.id]);
  store.restoreTask(YOU, p.id);
  assert.equal(store.task(kid.id).parentId, p.id);
  assert.throws(() => store.task(early.id), NotFound, "deleted separately, so it stays deleted");
  assert.deepEqual(store.task(other.id).blockedBy, [p.id]);
});

test("restoring cannot bring back a loop", () => {
  const { store } = setup();
  const a = add(store, "a");
  const b = add(store, "b", { dependsOn: [a.id] });
  store.deleteTask(YOU, b.id);
  const c = add(store, "c");
  store.updateTask(YOU, a.id, { dependsOn: [c.id] });
  store.restoreTask(YOU, b.id);
  assert.deepEqual(store.task(b.id).blockedBy, [a.id]);
});

test("trash empties after its time and not before", () => {
  const { store, pass } = setup();
  const t = add(store, "t");
  store.createNote(YOU, { taskId: t.id, body: "n" });
  store.deleteTask(YOU, t.id);
  pass((TRASH_DAYS - 1) * 86_400_000);
  assert.equal(store.emptyOldTrash(), 0);
  pass(2 * 86_400_000);
  assert.equal(store.emptyOldTrash(), 2, "the task and its note");
  assert.deepEqual(store.trash(), []);
});

test("search matches every word, literally, and skips what is hidden", () => {
  const { store } = setup();
  add(store, "Fix 100% width bug");
  const n = store.createNote(YOU, { projectId: "site", title: "Width", body: "notes on the bug" });
  const gone = add(store, "width bug gone");
  store.deleteTask(YOU, gone.id);
  assert.equal(store.search("bug width").tasks.length, 1);
  assert.equal(store.search("bug width").notes[0]!.id, n.id);
  assert.equal(store.search("100%").tasks.length, 1);
  assert.equal(store.search("1_0").tasks.length, 0);
  assert.deepEqual(store.search("  "), { tasks: [], notes: [] });
  store.archiveProject(YOU, "site", true);
  assert.equal(store.search("width").tasks.length, 0);
  assert.equal(store.tasks().length, 0);
  assert.throws(() => add(store, "x"), /archived/);
});

test("bad input is explained rather than stored", () => {
  const { store } = setup();
  for (const bad of ["2027-02-30", "tomorrow", "2027-1-1"]) {
    assert.throws(() => add(store, "x", { dueOn: bad }), /not a date/);
  }
  assert.throws(() => add(store, "x", { priority: "asap" }), /priority must be one of/);
  assert.throws(() => store.createProject(YOU, { name: "site!" }), /already a project/);
  assert.throws(() => store.createProject(YOU, { name: "!!!" }), /letter or digit/);
  assert.equal(store.createProject(YOU, { name: "Café" }).id, "cafe");
});


test("removing a machine cuts it off and frees what was pinned to it", () => {
  const { store } = setup();
  store.addMachine("My Mac", null, "hash");
  const t = add(store, "pinned", { machineId: "my-mac" });
  store.linkMachine("site", "my-mac");
  store.removeMachine("my-mac");
  assert.equal(store.machineByToken("hash"), null);
  assert.equal(store.task(t.id).machineId, null);
  assert.deepEqual(store.machinesFor("site"), []);
  assert.throws(() => add(store, "x", { machineId: "my-mac" }), /has been removed/);
});

test("a draft never changes the notebook it came from", () => {
  const book = new Notebook(emptyRecords(), { task: 0, note: 0, event: 0 }, () => new Date());
  const first = book.draft();
  first.createProject(YOU, { name: "P" });
  const t = first.createTask(YOU, "p", { title: "a" });
  const second = first.draft();
  second.updateTask(YOU, t.id, { title: "b" });
  second.linkMachine("p", second.addMachine("m", null, "h").id);
  second.deleteTask(YOU, t.id);
  assert.equal(first.task(t.id).title, "a");
  assert.deepEqual(first.machinesFor("p"), []);
  assert.deepEqual(book.projects(), []);
});
