import {
  KINDS,
  PRIORITIES,
  type Account,
  type Actor,
  type Ask,
  type Event,
  type Machine,
  type Note,
  type Project,
  type ReleaseOrder,
  type Run,
  type RunState,
  type Task,
  type TaskState,
} from "../core/types.ts";
import { ALWAYS_ASK, isActive, MODELS } from "../core/notebook.ts";
import { Html, html, markdown } from "./html.ts";

const STATE_LABEL: Record<TaskState, string> = {
  open: "Open",
  in_progress: "In progress",
  needs_me: "Needs you",
  review: "Review",
  done: "Done",
};
const KIND_LABEL = { code: "Code", general: "General", machine: "Machine" } as const;
const KIND_HINT = {
  code: "A codebase, worked on in a folder you link",
  general: "Research, plans, anything without a folder",
  machine: "Looking after one computer and what runs on it",
} as const;
const FIELD_LABEL: Record<string, string> = {
  dueOn: "due date", machineId: "machine", dependsOn: "depends on", body: "text", vcs: "version control",
  accountId: "account", kind: "type", askFirst: "commands to ask about",
};

/** Today in the server's time zone, which TZ sets. */
export const today = (): string => new Date().toLocaleDateString("sv-SE");

export function ago(iso: string): string {
  const mins = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  if (mins < 60 * 24) return `${Math.floor(mins / 60)}h ago`;
  if (mins < 60 * 24 * 30) return `${Math.floor(mins / 1440)}d ago`;
  return iso.slice(0, 10);
}
const time = (iso: string): Html => html`<time datetime="${iso}" title="${iso}">${ago(iso)}</time>`;
const who = (a: Actor): string => (a.kind === "you" ? "you" : `Claude on ${a.label}`);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

export function layout(title: string, body: Html, opts: { nav?: boolean; search?: string; script?: string } = {}): Html {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} · Baton</title>
<link rel="stylesheet" href="/static/app.css">
<link rel="icon" href="/static/icon.svg" type="image/svg+xml">
</head>
<body>
${opts.nav === false ? null : html`<header class="top"><div>
  <a class="brand" href="/">Baton</a>
  <nav><a href="/activity">Activity</a><a href="/settings">Settings</a></nav>
  <form action="/search" role="search"><input type="search" name="q" value="${opts.search ?? ""}"
    placeholder="Search" aria-label="Search everything"></form>
</div></header>`}
<main>${body}</main>
<script src="/static/app.js" type="module"></script>
${opts.script ? html`<script src="/static/${opts.script}.js" type="module"></script>` : null}
</body>
</html>`;
}

// ------------------------------------------------------------------- pieces

const badge = (state: TaskState): Html =>
  html`<span class="badge ${state}">${STATE_LABEL[state]}</span>`;

function due(t: Task): Html | null {
  if (!t.dueOn) return null;
  const late = t.state !== "done" && t.dueOn < today();
  return html`<span class="${late ? "late" : ""}">${late ? "overdue" : "due"} ${t.dueOn}</span>`;
}

const ref = (id: number): Html => html`<a href="/t/${id}">#${id}</a>`;
const refs = (ids: number[]): Html[] => ids.map((id, i) => html`${i ? ", " : ""}${ref(id)}`);

function facts(t: Task, machines: Map<string, string>): (Html | null)[] {
  return [
    t.priority === "normal" ? null : html`<span class="pri ${t.priority}">${t.priority}</span>`,
    due(t),
    t.state !== "done" && t.blockedBy.length > 0 ? html`<span>waits on ${refs(t.blockedBy)}</span>` : null,
    t.openSubtasks.length > 0 ? html`<span>${plural(t.openSubtasks.length, "open subtask")}</span>` : null,
    t.machineId ? html`<span>only on ${machines.get(t.machineId) ?? t.machineId}</span>` : null,
    t.claimedBy ? html`<span>${t.claimedBy}</span>` : null,
    t.createdBy.kind === "claude" ? html`<span>added by Claude</span>` : null,
  ];
}

export interface Names {
  machines: Map<string, string>;
  projects: Map<string, string>;
}

function row(t: Task, names: Names, opts: { select?: boolean; project?: boolean } = {}): Html {
  return html`<li class="row ${t.state}">
  ${opts.select ? html`<input type="checkbox" name="id" value="${t.id}" aria-label="Select #${t.id}">` : null}
  <div>
    <a class="title" href="/t/${t.id}">${t.title}</a>
    <div class="facts"><span>#${t.id}</span>
      ${opts.project ? html`<span>${names.projects.get(t.projectId) ?? t.projectId}</span>` : null}
      ${opts.project ? null : t.parentId ? html`<span>part of ${ref(t.parentId)}</span>` : null}
      ${facts(t, names.machines)}</div>
    ${t.state === "needs_me" && t.question ? html`<p class="ask">${t.question}</p>` : null}
  </div>
</li>`;
}

const list = (tasks: Task[], names: Names, opts?: Parameters<typeof row>[2]): Html =>
  html`<ul class="rows">${tasks.map((t) => row(t, names, opts))}</ul>`;

const section = (title: string, tasks: Task[], names: Names, opts?: Parameters<typeof row>[2]): Html | null =>
  tasks.length === 0
    ? null
    : html`<section><h2>${title} <small>${tasks.length}</small></h2>${list(tasks, names, opts)}</section>`;

const options = (values: [string, string][], selected: string): Html[] =>
  values.map(([v, label]) =>
    html`<option value="${v}"${v === selected ? new Html(" selected") : null}>${label}</option>`);

const capital = (s: string): string => s[0]!.toUpperCase() + s.slice(1);

function short(value: unknown): string {
  if (value === null || value === "") return "nothing";
  const s = Array.isArray(value) ? value.map((v) => `#${v}`).join(", ") || "nothing" : String(value);
  return s.length > 60 ? `${s.slice(0, 60)}…` : s;
}

function change(field: string, [before, after]: [unknown, unknown]): Html {
  const label = FIELD_LABEL[field] ?? field;
  if (field === "question") return html`<p class="ask">${String(after)}</p>`;
  if (field === "body" || field === "description") {
    return html`<details><summary>${label} changed; show what it was</summary><pre>${String(before) || "(empty)"}</pre></details>`;
  }
  return html`<div class="muted">${label}: ${short(before)} → ${short(after)}</div>`;
}

export interface HistoryItem {
  event: Event;
  title: string | null;
}

export function history(items: HistoryItem[], names: Names, where: "everywhere" | "project" | "item"): Html {
  return html`<ul class="history">${items.map(({ event: e, title }) => {
    const link = e.taskId !== null ? `/t/${e.taskId}` : e.noteId !== null ? `/n/${e.noteId}` : null;
    return html`<li>${time(e.createdAt)} <span><b>${who(e.actor)}</b> ${e.action}
      ${where !== "item" && link ? html` <a href="${link}">${e.taskId ? `#${e.taskId} ` : ""}${title}</a>` : null}
      ${where === "everywhere" && e.projectId
        ? html` <span class="muted">in ${names.projects.get(e.projectId) ?? e.projectId}</span>` : null}
      ${Object.entries(e.changes ?? {}).map(([f, c]) => change(f, c))}</span></li>`;
  })}</ul>`;
}

// -------------------------------------------------------------------- pages

export interface ProjectCard {
  project: Project;
  open: number;
  attention: number;
  working: number;
}

export function homePage(data: {
  needs: Task[];
  review: Task[];
  working: Task[];
  projects: ProjectCard[];
  names: Names;
}): Html {
  const { names } = data;
  const quiet = data.needs.length + data.review.length + data.working.length === 0;
  return layout("Home", html`
${section("Needs you", data.needs, names, { project: true })}
${section("Ready for review", data.review, names, { project: true })}
${section("In progress", data.working, names, { project: true })}
${quiet && data.projects.length > 0 ? html`<p class="muted">Nothing is waiting on you, and nothing is being worked on.</p>` : null}
<section>
  <div class="bar"><h2>Projects</h2><a class="button" href="/projects/new">New project</a></div>
  ${data.projects.length === 0
    ? html`<p class="muted">No projects yet. Add one here, or ask Claude to.</p>`
    : html`<ul class="cards">${data.projects.map(({ project: p, open, attention, working }) => html`
      <li><a href="/p/${p.id}"><b>${p.name}</b>
        <span class="facts"><span>${KIND_LABEL[p.kind]}</span><span>${open} open</span>
        ${working ? html`<span>${working} in progress</span>` : null}
        ${attention ? html`<span class="late">${attention} waiting on you</span>` : null}</span></a></li>`)}</ul>`}
</section>`);
}

export function projectForm(opts: {
  project?: Project;
  accounts: Account[];
  values?: Record<string, string>;
  error?: string;
}): Html {
  const p = opts.project;
  const v = (key: string, fallback: string): string => opts.values?.[key] ?? fallback;
  const kind = v("kind", p?.kind ?? "code");
  return layout(p ? `Edit ${p.name}` : "New project", html`
<h1>${p ? "Edit project" : "New project"}</h1>
${opts.error ? html`<p class="error">${opts.error}</p>` : null}
<form method="post" class="stack">
  ${p ? html`<input type="hidden" name="version" value="${p.version}">` : null}
  <label>Name <input name="name" value="${v("name", p?.name ?? "")}" required maxlength="300"${p ? null : new Html(" autofocus")}></label>
  <fieldset><legend>Type</legend>${KINDS.map((k) => html`
    <label class="choice"><input type="radio" name="kind" value="${k}"${k === kind ? new Html(" checked") : null}>
      <span><b>${KIND_LABEL[k]}</b> <span class="muted">${KIND_HINT[k]}</span></span></label>`)}</fieldset>
  <label>Version control <select name="vcs">${options([["git", "Git"], ["none", "None"]], v("vcs", p?.vcs ?? "git"))}</select></label>
  <label>Usual account <select name="accountId">${options(
    [["", "Any"], ...opts.accounts.map((a): [string, string] => [a.id, a.name])],
    v("accountId", p?.accountId ?? ""))}</select></label>
  <label>About <span class="muted">Claude reads this before working on the project. Markdown works.</span>
    <textarea name="description" rows="6">${v("description", p?.description ?? "")}</textarea></label>
  ${p ? html`<label>Ask me first <span class="muted">Commands an unattended run must stop and ask about, one to a line, such as
    <code>./deploy.sh</code>. Always included: ${ALWAYS_ASK.join(", ")}.</span>
    <textarea name="askFirst" rows="3" spellcheck="false">${v("askFirst", p.askFirst ?? "")}</textarea></label>` : null}
  <div class="actions"><button>${p ? "Save" : "Create project"}</button>
    <a href="${p ? `/p/${p.id}` : "/"}">Cancel</a></div>
</form>`);
}

function taskFields(t: Partial<Task>, machines: Machine[], v?: Record<string, string>): Html {
  const val = (key: string, fallback: string): string => v?.[key] ?? fallback;
  return html`
  <label>Details <span class="muted">Markdown works</span>
    <textarea name="body" rows="6">${val("body", t.body ?? "")}</textarea></label>
  <div class="grid">
    <label>Priority <select name="priority">${options(
      PRIORITIES.map((p): [string, string] => [p, capital(p)]), val("priority", t.priority ?? "normal"))}</select></label>
    <label>Due <input type="date" name="dueOn" value="${val("dueOn", t.dueOn ?? "")}"></label>
    <label>Machine <select name="machineId">${options(
      [["", "Any"], ...machines.map((m): [string, string] => [m.id, m.name])],
      val("machineId", t.machineId ?? ""))}</select></label>
    <label>Waits on <input name="dependsOn" value="${val("dependsOn", (t.dependsOn ?? []).map((d) => `#${d}`).join(", "))}"
      placeholder="#12, #14" pattern="[#0-9, ]*" title="Task numbers, such as #12, #14"></label>
    <label>Part of <input name="parentId" value="${val("parentId", t.parentId ? `#${t.parentId}` : "")}"
      placeholder="#10" pattern="#?[0-9]*" title="One task number, such as #10"></label>
  </div>`;
}

const noteCard = (n: Note, opts: { link?: boolean } = {}): Html => html`
<article class="note" id="note-${n.id}">
  <header>${n.title
    ? opts.link ? html`<a class="title" href="/n/${n.id}">${n.title}</a>` : html`<b>${n.title}</b>` : null}
    <span class="facts"><span>${who(n.createdBy)}</span><span>${time(n.updatedAt)}</span>
    ${opts.link ? null : html`<a href="/n/${n.id}/edit">Edit</a>`}</span></header>
  ${opts.link ? null : markdown(n.body)}
</article>`;

export function projectPage(data: {
  project: Project;
  account: Account | null;
  linked: Machine[];
  machines: Machine[];
  tasks: Task[];
  notes: Note[];
  history: HistoryItem[];
  names: Names;
  by: string;
}): Html {
  const { project: p, names, by } = data;
  const inState = (s: TaskState): Task[] => data.tasks.filter((t) => t.state === s);
  const open = inState("open");
  const done = inState("done").sort((a, b) => (b.doneAt ?? "").localeCompare(a.doneAt ?? ""));
  const select = { select: true };
  return layout(p.name, html`
<div class="bar"><h1>${p.name}</h1>${p.archivedAt
    ? html`<form method="post" action="/p/${p.id}/restore"><button>Restore</button></form>`
    : html`<a class="button" href="/p/${p.id}/edit">Edit</a>`}</div>
<p class="facts"><span>${KIND_LABEL[p.kind]}</span>${p.vcs === "git" ? html`<span>Git</span>` : null}
  ${data.account ? html`<span>${data.account.name} account</span>` : null}
  <span>${data.linked.length ? `linked on ${data.linked.map((m) => m.name).join(", ")}` : "not linked to a folder"}</span>
  ${p.archivedAt ? html`<span class="late">archived</span>` : null}</p>
${p.description ? markdown(p.description) : null}

${p.archivedAt ? null : html`<form method="post" action="/p/${p.id}/tasks" class="add">
  <div class="inline"><input name="title" placeholder="Add a task" aria-label="New task" required maxlength="300"><button>Add</button></div>
  <details><summary>More options</summary>${taskFields({}, data.machines)}</details>
</form>`}

<nav class="tabs" aria-label="Filter tasks">${[["", "All"], ["you", "Added by you"], ["claude", "Added by Claude"]].map(([value, label]) =>
    html`<a href="/p/${p.id}${value ? `?by=${value}` : ""}"${by === value ? new Html(' aria-current="page"') : null}>${label}</a>`)}</nav>

<form method="post" action="/p/${p.id}/bulk">
  ${section("Needs you", inState("needs_me"), names, select)}
  ${section("Ready for review", inState("review"), names, select)}
  ${section("In progress", inState("in_progress"), names, select)}
  ${section("Open", open.filter((t) => t.blockedBy.length === 0), names, select)}
  ${section("Blocked", open.filter((t) => t.blockedBy.length > 0), names, select)}
  ${data.tasks.length === 0 ? html`<p class="muted">${by ? "No tasks here." : "No tasks yet."}</p>` : null}
  ${done.length === 0 ? null : html`<details class="done"><summary><h2>Done <small>${done.length}</small></h2></summary>${list(done, names, select)}</details>`}
  ${data.tasks.length === 0 ? null : html`<div class="bulk"><span class="muted">With selected:</span>
    <button name="do" value="done" class="quiet">Mark done</button>
    <button name="do" value="open" class="quiet">Reopen</button>
    <button name="do" value="delete" class="quiet danger">Delete</button></div>`}
</form>

<section>
  <div class="bar"><h2>Notes</h2>${p.archivedAt ? null : html`<a class="button" href="/p/${p.id}/notes/new">New note</a>`}</div>
  ${data.notes.length === 0 ? html`<p class="muted">No notes yet.</p>` : data.notes.map((n) => noteCard(n, { link: true }))}
</section>

<section><h2>History</h2>${history(data.history, names, "project")}
  <p><a href="/activity?project=${p.id}">All history</a></p></section>

<section class="foot">
  <details><summary>Link a folder</summary>
    <p>On a machine you have <a href="/settings">added</a>, run this inside the project's folder:</p>
    <pre>baton link ${p.id}</pre>
    <p class="muted">Claude Code sessions there will then know which project they are in.</p></details>
  ${p.archivedAt ? null : html`<form method="post" action="/p/${p.id}/archive"><button class="quiet">Archive project</button></form>`}
</section>`);
}

const STATE_BUTTONS: Record<TaskState, [TaskState, string][]> = {
  open: [["done", "Mark done"], ["in_progress", "I'm on it"]],
  in_progress: [["done", "Mark done"], ["open", "Stop"]],
  needs_me: [["done", "Mark done"], ["open", "Back to open"]],
  review: [["done", "Approve"], ["open", "Reopen"]],
  done: [["open", "Reopen"]],
};

export function taskPage(data: {
  task: Task;
  project: Project;
  parent: Task | null;
  subtasks: Task[];
  dependsOn: Task[];
  dependents: Task[];
  runs: Run[];
  canRun: boolean;
  notes: Note[];
  history: HistoryItem[];
  names: Names;
}): Html {
  const { task: t, project: p, names } = data;
  const active = data.runs.find(isActive);
  return layout(t.title, html`
<p class="crumbs"><a href="/p/${p.id}">${p.name}</a>${data.parent ? html` / <a href="/t/${data.parent.id}">${data.parent.title}</a>` : null}</p>
<div class="bar"><h1>${t.title}</h1><a class="button" href="/t/${t.id}/edit">Edit</a></div>
<p class="facts">${badge(t.state)}<span>#${t.id}</span>
  ${facts(t, names.machines).slice(0, 5)}
  ${t.claimedBy ? html`<span>being worked on by ${t.claimedBy}</span>` : null}
  <span>added by ${who(t.createdBy)} ${time(t.createdAt)}</span></p>

${active ? html`<section class="callout"><p><b>${RUN_LABEL[active.state]}</b> ${active.state === "needs_me" ? t.question : null}</p>
  <div class="actions"><a class="button" href="/r/${active.id}">${active.state === "needs_me" ? "Answer it" : "See the run"}</a></div></section>` : null}
${t.state === "needs_me" && !active ? html`<section class="callout"><h2>Needs you</h2>
  ${t.question ? markdown(t.question) : null}
  <form method="post" action="/t/${t.id}/answer" class="stack">
    <label>Your answer <textarea name="body" rows="3" required></textarea></label>
    <div class="actions"><button>Answer and reopen</button></div>
  </form></section>` : null}

${t.body ? markdown(t.body) : html`<p class="muted">No details.</p>`}

${active ? null : html`<form method="post" action="/t/${t.id}/state" class="actions">${STATE_BUTTONS[t.state].map(([to, label], i) =>
    html`<button name="to" value="${to}" class="${i ? "quiet" : ""}">${label}</button>`)}
  ${data.canRun && t.state === "open" && t.blockedBy.length + t.openSubtasks.length === 0
    ? html`<a class="button" href="/t/${t.id}/release">Run unattended</a>` : null}</form>`}
${data.runs.some((r) => r !== active) ? html`<details><summary>Earlier runs</summary><ul>${data.runs.filter((r) => r !== active).map((r) =>
    html`<li><a href="/r/${r.id}">${RUN_LABEL[r.state]}</a> ${time(r.updatedAt)}</li>`)}</ul></details>` : null}

${data.dependsOn.length ? html`<section><h2>Waits on</h2>${list(data.dependsOn, names)}</section>` : null}
${data.dependents.length ? html`<section><h2>Holding up</h2>${list(data.dependents, names)}</section>` : null}

<section><h2>Subtasks ${data.subtasks.length ? html`<small>${data.subtasks.filter((s) => s.state === "done").length} of ${data.subtasks.length} done</small>` : null}</h2>
  ${data.subtasks.length ? list(data.subtasks, names) : null}
  <form method="post" action="/p/${p.id}/tasks" class="inline">
    <input type="hidden" name="parentId" value="${t.id}"><input type="hidden" name="back" value="${t.id}">
    <input name="title" placeholder="Add a subtask" aria-label="New subtask" required maxlength="300"><button>Add</button></form>
</section>

<section><h2>Notes</h2>
  ${data.notes.map((n) => noteCard(n))}
  <form method="post" action="/t/${t.id}/notes" class="stack">
    <label><span class="muted">Add a note</span><textarea name="body" rows="3" required></textarea></label>
    <div class="actions"><button>Add note</button></div></form>
</section>

<section><h2>History</h2>${history(data.history, names, "item")}</section>
<section class="foot"><form method="post" action="/t/${t.id}/delete"><button class="quiet danger">Delete task</button></form></section>`);
}

// ---------------------------------------------------------- unattended runs

const RUN_LABEL: Record<RunState, string> = {
  released: "Waiting for its machine", running: "Running", needs_me: "Needs you", answered: "Answered, about to carry on",
  done: "Finished", failed: "Could not finish", stopped: "Stopped",
};

/** Everything the signature covers, so that nothing is agreed to unseen. */
const ordered = (o: ReleaseOrder): Html => html`
  <h3>${o.task.title}</h3>
  ${o.task.body ? markdown(o.task.body) : html`<p class="muted">The task has no details.</p>`}
  ${o.task.notes.length ? html`<h3>Notes on the task</h3>${o.task.notes.map((n) => html`<div class="note">${markdown(n)}</div>`)}` : null}
  ${o.project.about ? html`<h3>About ${o.project.name}</h3>${markdown(o.project.about)}` : null}`;

export function releasePage(data: { order: ReleaseOrder; machines: Machine[] }): Html {
  const { order: o } = data;
  return layout(`Run #${o.task.id}`, html`
<p class="crumbs"><a href="/p/${o.project.id}">${o.project.name}</a> / <a href="/t/${o.task.id}">#${o.task.id}</a></p>
<h1>Run this unattended</h1>
<p>Claude will work on it alone, on a branch of its own, and tell you when it finishes or needs you.</p>
<form class="stack" data-sign="/t/${o.task.id}/release">
  <div class="grid">
    <label>Machine <select name="machineId">${options(data.machines.map((m): [string, string] => [m.id, m.name]), o.machine)}</select></label>
    <label>Model <select name="model">${options(MODELS.map((m): [string, string] => [m, capital(m)]), "default")}</select></label>
  </div>
  <label>Anything to add <textarea name="instruction" rows="3"></textarea></label>
  <p>It will stop and ask before ${o.askFirst.map((c, i) => html`${i ? ", " : ""}<code>${c}</code>`)}.
    <a href="/p/${o.project.id}/edit">Change</a></p>
  <p class="muted">Those are matched by how a command is written, so they are not a wall. Keep logins for anything important off the machine.</p>
  <p class="error" data-problem hidden></p>
  <div class="actions"><button>Release with passkey</button><a href="/t/${o.task.id}">Cancel</a></div>
</form>
<section><h2>What Claude will be given</h2>${ordered(o)}</section>`, { script: "sign" });
}

/** The command itself when it is one, and otherwise everything about the call. */
function wanted(a: Ask): string {
  const input = JSON.parse(a.input) as Record<string, unknown>;
  return typeof input.command === "string" ? input.command : `${a.tool} ${JSON.stringify(input, null, 2)}`;
}

export function runPage(data: { run: Run; order: ReleaseOrder; machine: Machine }): Html {
  const { run: r, order: o, machine } = data;
  const quiet = machine.lastSeenAt === null || Date.parse(machine.lastSeenAt) < Date.now() - 3 * 60_000;
  return layout(`Run of #${o.task.id}`, html`
<p class="crumbs"><a href="/p/${o.project.id}">${o.project.name}</a> / <a href="/t/${o.task.id}">#${o.task.id}</a></p>
<h1>${o.task.title}</h1>
<p class="facts"><span class="badge ${r.state === "needs_me" || r.state === "failed" ? "needs_me" : "in_progress"}">${RUN_LABEL[r.state]}</span>
  <span>on ${machine.name}</span><span>released ${time(r.createdAt)}</span>
  ${r.state === "running" && r.beatAt ? html`<span>heard from ${time(r.beatAt)}</span>` : null}
  ${r.branch ? html`<span>branch <code>${r.branch}</code></span>` : null}
  ${r.commit ? html`<span>at <code>${r.commit.slice(0, 9)}</code></span>` : null}</p>
${isActive(r) && r.state !== "needs_me" && quiet ? html`<p class="late">${machine.name} is not checking in. Is <code>baton work</code> running there?</p>` : null}

${r.state === "needs_me" ? html`<section class="callout"><h2>Needs you</h2>
  ${r.question ? markdown(r.question) : null}
  <form class="stack" data-sign="/r/${r.id}/answer">
    ${r.asks.map((a) => html`<label class="choice"><input type="checkbox" name="allow" value="${a.id}">
      <span>Allow this once<pre>${wanted(a)}</pre></span></label>`)}
    ${r.asks.length ? html`<p class="muted">Anything you leave unticked is refused. This applies to commit <code>${(r.commit ?? "").slice(0, 9)}</code> on
      <code>${r.branch}</code>; if that has changed, nothing is allowed.</p>` : null}
    <label>${r.question ? "Your answer" : "Anything to add"} <textarea name="message" rows="3"${r.question ? new Html(" required") : null}></textarea></label>
    <p class="error" data-problem hidden></p>
    <div class="actions"><button>Answer with passkey</button></div>
  </form></section>` : null}

${r.report ? html`<section><h2>Report</h2>${markdown(r.report)}</section>` : null}
${isActive(r) ? html`<form method="post" action="/r/${r.id}/stop" class="actions"><button class="quiet danger">Stop this run</button></form>` : null}
<section><details><summary>What you released</summary>
  <p class="facts"><span>model: ${o.model}</span><span>asks before: ${o.askFirst.join(", ")}</span></p>
  ${o.instruction ? markdown(o.instruction) : null}${ordered(o)}</details></section>`, { script: "sign" });
}

export function taskForm(t: Task, machines: Machine[], values?: Record<string, string>, error?: string): Html {
  return layout(`Edit #${t.id}`, html`
<h1>Edit task #${t.id}</h1>
${error ? html`<p class="error">${error}</p>` : null}
<form method="post" class="stack">
  <input type="hidden" name="version" value="${t.version}">
  <label>Title <input name="title" value="${values?.title ?? t.title}" required maxlength="300"></label>
  ${taskFields(t, machines, values)}
  <div class="actions"><button>Save</button><a href="/t/${t.id}">Cancel</a></div>
</form>`);
}

export function notePage(n: Note, project: Project, items: HistoryItem[], names: Names): Html {
  return layout(n.title || "Note", html`
<p class="crumbs"><a href="/p/${project.id}">${project.name}</a>${n.taskId ? html` / <a href="/t/${n.taskId}">#${n.taskId}</a>` : null}</p>
<div class="bar"><h1>${n.title || "Note"}</h1><a class="button" href="/n/${n.id}/edit">Edit</a></div>
<p class="facts"><span>${who(n.createdBy)}</span><span>updated ${time(n.updatedAt)}</span></p>
${markdown(n.body)}
<section><h2>History</h2>${history(items, names, "item")}</section>
<section class="foot"><form method="post" action="/n/${n.id}/delete"><button class="quiet danger">Delete note</button></form></section>`);
}

export function noteForm(opts: {
  note?: Note;
  project: Project;
  values?: Record<string, string>;
  error?: string;
}): Html {
  const { note: n, project } = opts;
  return layout(n ? "Edit note" : "New note", html`
<p class="crumbs"><a href="/p/${project.id}">${project.name}</a></p>
<h1>${n ? "Edit note" : "New note"}</h1>
${opts.error ? html`<p class="error">${opts.error}</p>` : null}
<form method="post" class="stack">
  ${n ? html`<input type="hidden" name="version" value="${n.version}">` : null}
  <label>Title <input name="title" value="${opts.values?.title ?? n?.title ?? ""}" maxlength="300"${n?.taskId ? null : new Html(" required")}></label>
  <label>Text <span class="muted">Markdown works</span>
    <textarea name="body" rows="16" required>${opts.values?.body ?? n?.body ?? ""}</textarea></label>
  <div class="actions"><button>Save</button><a href="${n ? `/n/${n.id}` : `/p/${project.id}`}">Cancel</a></div>
</form>`);
}

export function searchPage(q: string, found: { tasks: Task[]; notes: Note[] }, names: Names): Html {
  const none = found.tasks.length + found.notes.length === 0;
  return layout("Search", html`
<h1>${q ? `Results for “${q}”` : "Search"}</h1>
${none ? html`<p class="muted">${q ? "Nothing matches." : "Type something in the search box."}</p>` : null}
${section("Tasks", found.tasks, names, { project: true })}
${found.notes.length ? html`<section><h2>Notes <small>${found.notes.length}</small></h2>${found.notes.map((n) => html`
  <article class="note"><a class="title" href="/n/${n.id}">${n.title || "Note"}</a>
    <span class="facts"><span>${names.projects.get(n.projectId)}</span>${n.taskId ? html`<span>on ${ref(n.taskId)}</span>` : null}<span>${time(n.updatedAt)}</span></span>
    <p class="muted">${n.body.slice(0, 200)}</p></article>`)}</section>` : null}`, { search: q });
}

export function activityPage(items: HistoryItem[], names: Names, project: Project | null, older: string | null): Html {
  return layout("Activity", html`
<h1>Activity${project ? ` in ${project.name}` : ""}</h1>
${items.length ? history(items, names, project ? "project" : "everywhere") : html`<p class="muted">Nothing yet.</p>`}
${older ? html`<p><a href="${older}">Older</a></p>` : null}`);
}

export function trashPage(
  items: { kind: string; id: number; title: string; projectId: string; deletedAt: string }[],
  names: Names,
  days: number,
): Html {
  return layout("Trash", html`
<h1>Trash</h1>
<p class="muted">Deleted tasks and notes stay here for ${days} days.</p>
${items.length === 0 ? html`<p>Nothing here.</p>` : html`<ul class="rows">${items.map((i) => html`<li class="row"><div>
  <span class="title">${i.title}</span>
  <div class="facts"><span>${i.kind === "task" ? `#${i.id}` : "note"}</span><span>${names.projects.get(i.projectId) ?? i.projectId}</span><span>deleted ${time(i.deletedAt)}</span></div></div>
  <form method="post" action="/trash/${i.kind}/${i.id}/restore"><button class="quiet">Restore</button></form></li>`)}</ul>`}`);
}

export function settingsPage(data: {
  machines: Machine[];
  accounts: Account[];
  authUrl: string;
  archived: Project[];
  pairing?: { name: string; code: string };
  base: string;
  notifyUrl: string;
}): Html {
  const remove = (action: string, id: string, label = "Remove"): Html =>
    html`<form method="post" action="${action}"><input type="hidden" name="id" value="${id}"><button class="quiet danger">${label}</button></form>`;
  const item = (title: string, details: (Html | string | null)[], action: Html): Html =>
    html`<li class="row"><div><span class="title">${title}</span><div class="facts">${details.map((d) => (d ? html`<span>${d}</span>` : null))}</div></div>${action}</li>`;
  const { pairing } = data;
  return layout("Settings", html`
<h1>Settings</h1>

<section><h2>Machines</h2>
  ${pairing ? html`<div class="callout"><p>In a terminal on <b>${pairing.name}</b>, install the <code>baton</code> command, unless it is there already:</p>
    <pre>npm install -g ${data.base}/baton.tgz</pre>
    <p>Then run this within 15 minutes:</p>
    <pre>baton setup ${data.base} ${pairing.code.slice(0, 5)}-${pairing.code.slice(5)}</pre>
    <p class="muted">The code works once and is not shown again.</p>
    <p>Then, inside each project's folder:</p>
    <pre>baton link</pre></div>` : null}
  <ul class="rows">${data.machines.map((m) => item(m.name,
    [m.platform, m.lastSeenAt ? html`seen ${time(m.lastSeenAt)}` : "not seen yet"], remove("/settings/machines/remove", m.id)))}</ul>
  <form method="post" action="/settings/machines" class="inline">
    <input name="name" placeholder="Name, such as MacBook Pro" aria-label="Machine name" required maxlength="60"><button>Add machine</button></form>
  <p class="muted">Adding a name already in the list replaces that machine's access.</p>
</section>

<section><h2>Notifications</h2>
  <p class="muted">For unattended runs: one when a run finishes or needs you. Install the <a href="https://ntfy.sh">ntfy</a> app, subscribe to a
    topic with a long, random name, and put its address here. Anyone who knows the name can read it, so messages give only a task number.</p>
  <form method="post" action="/settings/notify" class="inline">
    <input name="notifyUrl" type="url" value="${data.notifyUrl}" placeholder="https://ntfy.sh/your-topic" aria-label="Notification address"><button>Save and test</button></form>
</section>

<section><h2>Claude accounts</h2>
  <p class="muted">Labels only. Logins stay on your machines.</p>
  <ul class="rows">${data.accounts.map((a) => item(a.name, [a.provider], remove("/settings/accounts/remove", a.id)))}</ul>
  <form method="post" action="/settings/accounts" class="inline">
    <input name="name" placeholder="Name, such as Agency" aria-label="Account name" required maxlength="60"><button>Add account</button></form>
</section>

<section><h2>Claude apps and signing in</h2>
  <p>In the Claude app, add a custom connector with this address:</p>
  <pre>${data.base}/mcp</pre>
  <p>Passkeys and connected apps are shared by all your tools, and live in the <a href="${data.authUrl}">sign-in app</a>.</p>
</section>

${data.archived.length ? html`<section><h2>Archived projects</h2><ul class="rows">${data.archived.map((p) =>
    html`<li class="row"><a class="title" href="/p/${p.id}">${p.name}</a></li>`)}</ul></section>` : null}

<section class="foot"><a href="/trash">Trash</a>
  <form method="post" action="/logout"><button class="quiet">Sign out</button></form></section>`);
}

export const messagePage = (title: string, message: string, back = "/"): Html =>
  layout(title, html`<h1>${title}</h1><p>${message}</p><p><a href="${back}">Go back</a></p>`);
