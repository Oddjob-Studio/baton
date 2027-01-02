import {
  Conflict,
  KINDS,
  NotFound,
  PRIORITIES,
  RuleError,
  STATES,
  VCS,
  type Account,
  type Actor,
  type AnswerOrder,
  type Ask,
  type Event,
  type Machine,
  type Note,
  type Priority,
  type Project,
  type ReleaseOrder,
  type Run,
  type Settings,
  type Task,
  type TaskState,
} from "./types.ts";
import { shortCode, slug } from "./util.ts";

const MINUTE = 60_000;
/**
 * How long a claim lasts without hearing from whoever holds it. Anything they
 * do to the task renews it, so this only has to outlast one quiet stretch.
 */
export const CLAIM_MS = 2 * 60 * MINUTE;
export const TRASH_DAYS = 30;
/** How long something you signed stays good for a worker to pick up. */
export const RELEASE_MS = 24 * 60 * MINUTE;
/** A busy worker checks in every half minute. */
const LOST_MS = 5 * 60_000;
export const MODELS = ["default", "sonnet", "opus"] as const;
/** Every run has to ask about these: they reach beyond its own branch. */
export const ALWAYS_ASK = ["git push", "gh", "npm publish"];

export const isActive = (r: Run): boolean => ["released", "running", "needs_me", "answered"].includes(r.state);

/** The start of a command on each line, such as "./deploy.sh" or "terraform apply". */
function commandList(value: string): string[] {
  const lines = value.split("\n").map((l) => l.trim().replace(/\s+/g, " ")).filter(Boolean);
  const bad = lines.find((l) => !/^[\w./~@:=+-]+( [\w./~@:=+-]+)*$/.test(l) || l.length > 200);
  if (bad) throw new RuleError(`"${bad}" has to be the plain start of a command, such as "./deploy.sh" or "terraform apply"`);
  return [...new Set(lines)];
}

function text(value: string, what: string, max: number, required = true): string {
  const out = value.replace(/\r\n/g, "\n").trim();
  if (required && out === "") throw new RuleError(`${what} cannot be empty`);
  const size = Buffer.byteLength(out);
  if (size > max) throw new RuleError(`${what} is too long (${size} of ${max} bytes)`);
  return out;
}
const titleText = (v: string, required = true): string =>
  text(v.replace(/\s+/g, " "), "the title", 300, required);
/** A history entry holds the text before and after, and Firestore stops at 1 MiB. */
const bodyText = (v: string, required = false): string => text(v, "the text", 300_000, required);

function oneOf<T extends string>(value: string, allowed: readonly T[], what: string): T {
  if (!allowed.includes(value as T)) {
    throw new RuleError(`${what} must be one of ${allowed.join(", ")}, not "${value}"`);
  }
  return value as T;
}

function date(value: string | null): string | null {
  if (value === null || value === "") return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new RuleError(`"${value}" is not a date; use YYYY-MM-DD`);
  }
  return value;
}

export interface TaskInput {
  title: string;
  body?: string;
  priority?: Priority;
  dueOn?: string | null;
  machineId?: string | null;
  parentId?: number | null;
  dependsOn?: number[];
}

/** A task in a batch, which may point at others in the same batch by key. */
export interface BatchTask extends Omit<TaskInput, "parentId" | "dependsOn"> {
  key?: string;
  parent?: number | string;
  dependsOn?: (number | string)[];
}

export interface TaskFilter {
  projectId?: string;
  states?: TaskState[];
  createdBy?: Actor["kind"];
  /** Only tasks that could be picked up right now. */
  ready?: boolean;
}

// What is kept, as opposed to what is worked out from it when read.
type TaskRecord = Omit<Task, "blockedBy" | "openSubtasks"> & { claim: string | null };
/** That a machine has the project, never where: the folder's path stays there. */
type ProjectRecord = Project & { machineIds: string[] };
type MachineRecord = Omit<Machine, "active"> & { tokenHash: string | null };

export interface Records {
  accounts: Map<string, Account>;
  machines: Map<string, MachineRecord>;
  projects: Map<string, ProjectRecord>;
  tasks: Map<number, TaskRecord>;
  notes: Map<number, Note>;
  runs: Map<string, Run>;
  settings: Map<string, Settings>;
}
export type Table = keyof Records;
export const TABLES: readonly Table[] = ["accounts", "machines", "projects", "tasks", "notes", "runs", "settings"];
export interface Counters {
  task: number;
  note: number;
  event: number;
}
export const emptyRecords = (): Records => ({
  accounts: new Map(), machines: new Map(), projects: new Map(), tasks: new Map(), notes: new Map(),
  runs: new Map(), settings: new Map(),
});

const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name);
const toMachine = ({ tokenHash, ...m }: MachineRecord): Machine => ({ ...m, active: tokenHash !== null });

/**
 * Every rule about projects, tasks, notes and claims, over records in memory.
 * One person's notebook is small, so it is held whole; store.ts keeps it in
 * step with Firestore.
 *
 * Changes are made on a draft() and only ever saved together, so a method may
 * throw half way through. Records are replaced, never edited in place, because
 * a draft shares them with the notebook it came from.
 */
export class Notebook {
  #records: Records;
  #now: () => Date;
  #live: Map<number, Task> | null = null;
  counters: Counters;
  /** What a draft did, for whoever saves it. */
  readonly touched = new Map<Table, Set<string | number>>();
  readonly removed = new Map<Table, Set<string | number>>();
  readonly logged: Event[] = [];

  constructor(records: Records, counters: Counters, now: () => Date) {
    this.#records = records;
    this.counters = { ...counters };
    this.#now = now;
  }

  get records(): Records {
    return this.#records;
  }

  draft(): Notebook {
    const r = this.#records;
    return new Notebook(
      {
        accounts: new Map(r.accounts), machines: new Map(r.machines), projects: new Map(r.projects),
        tasks: new Map(r.tasks), notes: new Map(r.notes), runs: new Map(r.runs), settings: new Map(r.settings),
      },
      this.counters,
      this.#now,
    );
  }

  #iso(offsetMs = 0): string {
    return new Date(this.#now().getTime() + offsetMs).toISOString();
  }

  #mark(where: Map<Table, Set<string | number>>, table: Table, id: string | number): void {
    where.set(table, (where.get(table) ?? new Set()).add(id));
    this.#live = null;
  }
  #put<T extends Table>(table: T, record: Records[T] extends Map<infer _K, infer R> ? R : never): void {
    const { id } = record as { id: string | number };
    (this.#records[table] as Map<string | number, unknown>).set(id, record);
    this.#mark(this.touched, table, id);
  }
  #remove(table: Table, id: string | number): void {
    if (!(this.#records[table] as Map<string | number, unknown>).delete(id)) return;
    this.touched.get(table)?.delete(id);
    this.#mark(this.removed, table, id);
  }
  #setTask(id: number, next: Partial<TaskRecord>): void {
    this.#put("tasks", { ...this.#records.tasks.get(id)!, ...next });
  }

  #log(
    actor: Actor,
    action: string,
    on: { projectId?: string | null; taskId?: number | null; noteId?: number | null },
    changes?: Record<string, [unknown, unknown]>,
  ): void {
    this.logged.push({
      id: ++this.counters.event,
      projectId: on.projectId ?? null,
      taskId: on.taskId ?? null,
      noteId: on.noteId ?? null,
      actor: { ...actor },
      action,
      changes: changes ?? null,
      createdAt: this.#iso(),
    });
  }

  /**
   * Applies the fields that actually differ, bumps the version and returns the
   * before and after of each, or null when nothing changed.
   */
  #patch<T extends { version: number; updatedAt: string }>(
    record: T,
    next: { [K in keyof T]?: T[K] | undefined },
    expectedVersion: number | undefined,
    save: (record: T) => void,
  ): Record<string, [unknown, unknown]> | null {
    if (expectedVersion !== undefined && record.version !== expectedVersion) {
      throw new Conflict("this was changed by someone else while you were editing it");
    }
    const changes: Record<string, [unknown, unknown]> = {};
    const patched = { ...record };
    for (const key of Object.keys(next) as (keyof T & string)[]) {
      const value = next[key];
      if (value === undefined || record[key] === value) continue;
      changes[key] = [record[key], value];
      patched[key] = value;
    }
    if (Object.keys(changes).length === 0) return null;
    save({ ...patched, version: record.version + 1, updatedAt: this.#iso() });
    return changes;
  }

  // --------------------------------------------------------------- accounts

  accounts(): Account[] {
    return [...this.#records.accounts.values()].sort(byName);
  }

  createAccount(name: string, provider = "claude"): Account {
    const clean = titleText(name);
    const id = slug(clean);
    if (!id) throw new RuleError("an account name needs at least one letter or digit");
    if (this.#records.accounts.has(id)) throw new RuleError(`there is already an account called "${clean}"`);
    const account = { id, name: clean, provider: text(provider, "the provider", 40).toLowerCase() };
    this.#put("accounts", account);
    return account;
  }

  deleteAccount(id: string): void {
    this.#remove("accounts", id);
    for (const p of this.#records.projects.values()) {
      if (p.accountId === id) this.#put("projects", { ...p, accountId: null });
    }
  }

  #accountId(id: string | null): string | null {
    if (id === null || id === "") return null;
    if (!this.#records.accounts.has(id)) throw new NotFound(`no account "${id}"`);
    return id;
  }

  // --------------------------------------------------------------- machines

  machines(includeRemoved = false): Machine[] {
    return [...this.#records.machines.values()]
      .filter((m) => includeRemoved || m.tokenHash !== null).sort(byName).map(toMachine);
  }

  machine(idOrName: string): Machine {
    const found = this.#records.machines.get(idOrName) ?? this.#records.machines.get(slug(idOrName));
    if (!found) throw new NotFound(`no machine "${idOrName}"`);
    return toMachine(found);
  }

  machineByToken(tokenHash: string): Machine | null {
    for (const m of this.#records.machines.values()) if (m.tokenHash === tokenHash) return toMachine(m);
    return null;
  }

  /** What a pairing code will be for. */
  machineName(name: string): string {
    const clean = titleText(name);
    if (!slug(clean)) throw new RuleError("a machine name needs at least one letter or digit");
    return clean;
  }

  /**
   * Adding a name already in use replaces that machine's token, which is how a
   * rebuilt machine is set up again.
   */
  addMachine(name: string, platform: string | null, tokenHash: string): Machine {
    const id = slug(name);
    this.#put("machines", {
      id, name, platform: platform === null ? null : platform.slice(0, 40), tokenHash,
      lastSeenAt: this.#records.machines.get(id)?.lastSeenAt ?? null,
    });
    return this.machine(id);
  }

  /**
   * Stops its token working and releases anything pinned to it. The record
   * stays, because tasks and history refer to it.
   */
  removeMachine(id: string): void {
    const machine = this.#records.machines.get(id);
    if (!machine) return;
    for (const r of this.runs()) if (r.machineId === id && isActive(r)) this.stopRun(r.id, `${machine.name} was removed`);
    this.#put("machines", { ...machine, tokenHash: null });
    for (const t of this.#records.tasks.values()) if (t.machineId === id) this.#setTask(t.id, { machineId: null });
    for (const p of this.#records.projects.values()) this.unlinkMachine(p.id, id);
  }

  linkMachine(projectId: string, machineId: string): void {
    const p = this.#records.projects.get(projectId)!;
    if (!p.machineIds.includes(machineId)) this.#put("projects", { ...p, machineIds: [...p.machineIds, machineId] });
  }

  unlinkMachine(projectId: string, machineId: string): void {
    const p = this.#records.projects.get(projectId)!;
    if (p.machineIds.includes(machineId)) {
      this.#put("projects", { ...p, machineIds: p.machineIds.filter((m) => m !== machineId) });
    }
  }

  machinesFor(projectId: string): Machine[] {
    const ids = this.#records.projects.get(projectId)?.machineIds ?? [];
    return ids.map((id) => this.machine(id)).sort(byName);
  }

  // --------------------------------------------------------------- projects

  projects(archived = false): Project[] {
    return [...this.#records.projects.values()]
      .filter((p) => (p.archivedAt !== null) === archived).sort(byName);
  }

  #project(idOrName: string): ProjectRecord {
    const found = this.#records.projects.get(idOrName) ?? this.#records.projects.get(slug(idOrName));
    if (!found) throw new NotFound(`no project "${idOrName}"`);
    return found;
  }
  project(idOrName: string): Project {
    return this.#project(idOrName);
  }

  #activeProject(id: string): Project {
    const project = this.project(id);
    if (project.archivedAt) throw new RuleError(`${project.name} is archived; restore it first`);
    return project;
  }

  createProject(
    actor: Actor,
    input: { name: string; kind?: string; vcs?: string; description?: string; accountId?: string | null },
  ): Project {
    const name = titleText(input.name);
    const id = slug(name);
    if (!id) throw new RuleError("a project name needs at least one letter or digit");
    const clash = this.#records.projects.get(id);
    if (clash) throw new RuleError(`there is already a project called "${clash.name}"`);
    const kind = oneOf(input.kind ?? "general", KINDS, "the project type");
    const now = this.#iso();
    this.#put("projects", {
      id,
      name,
      kind,
      vcs: oneOf(input.vcs ?? (kind === "code" ? "git" : "none"), VCS, "version control"),
      description: bodyText(input.description ?? ""),
      accountId: this.#accountId(input.accountId ?? null),
      machineIds: [],
      version: 1,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    });
    this.#log(actor, "created the project", { projectId: id });
    return this.project(id);
  }

  /** The id never changes, so links and folder links survive a rename. */
  updateProject(
    actor: Actor,
    id: string,
    patch: { name?: string; kind?: string; vcs?: string; description?: string; accountId?: string | null; askFirst?: string },
    expectedVersion?: number,
  ): Project {
    const project = this.#project(id);
    const askFirst = patch.askFirst === undefined ? undefined : commandList(patch.askFirst).join("\n");
    if (askFirst !== undefined && actor.kind !== "you") throw new RuleError("only the user can change what runs must ask about");
    const changes = this.#patch(
      project,
      {
        askFirst: askFirst === (project.askFirst ?? "") ? undefined : askFirst,
        name: patch.name === undefined ? undefined : titleText(patch.name),
        kind: patch.kind === undefined ? undefined : oneOf(patch.kind, KINDS, "the project type"),
        vcs: patch.vcs === undefined ? undefined : oneOf(patch.vcs, VCS, "version control"),
        description: patch.description === undefined ? undefined : bodyText(patch.description),
        accountId: patch.accountId === undefined ? undefined : this.#accountId(patch.accountId),
      },
      expectedVersion,
      (p) => this.#put("projects", p),
    );
    if (changes) this.#log(actor, "edited the project", { projectId: project.id }, changes);
    return this.project(project.id);
  }

  archiveProject(actor: Actor, id: string, archived: boolean): void {
    const project = this.#project(id);
    if ((project.archivedAt !== null) === archived) return;
    if (archived && this.runs({ projectId: project.id }).some(isActive)) throw new RuleError("a run is going in this project; stop it first");
    this.#put("projects", { ...project, archivedAt: archived ? this.#iso() : null });
    this.#log(actor, archived ? "archived the project" : "restored the project", { projectId: project.id });
  }

  // ------------------------------------------------------------------ tasks

  #lapsed(t: TaskRecord, now: string): boolean {
    return t.state === "in_progress" && t.claimExpiresAt !== null && t.claimExpiresAt <= now;
  }

  /**
   * Gives back tasks whose session went quiet, so they can be picked up again.
   * Reading already shows them as open; this is what records it.
   */
  expireClaims(): void {
    const now = this.#iso();
    for (const t of this.#records.tasks.values()) {
      if (t.deletedAt !== null || !this.#lapsed(t, now)) continue;
      this.#setTask(t.id, { state: "open", claim: null, claimedBy: null, claimExpiresAt: null, updatedAt: now });
      this.#log({ kind: "claude", label: t.claimedBy ?? "" }, "went quiet, so the task was reopened",
        { projectId: t.projectId, taskId: t.id });
    }
  }

  /**
   * Undeleted tasks along with what blocks them. "Blocked" is deliberately not
   * a state: worked out from unfinished dependencies, it cannot go stale.
   */
  #load(): Map<number, Task> {
    if (this.#live) return this.#live;
    const now = this.#iso();
    const tasks = new Map<number, Task>();
    for (const { claim: _, ...t } of [...this.#records.tasks.values()].sort((a, b) => a.id - b.id)) {
      if (t.deletedAt !== null) continue;
      const lapsed = this.#lapsed({ ...t, claim: null }, now);
      tasks.set(t.id, {
        ...t,
        ...(lapsed ? { state: "open" as const, claimedBy: null, claimExpiresAt: null } : {}),
        blockedBy: [],
        openSubtasks: [],
      });
    }
    for (const t of tasks.values()) t.dependsOn = t.dependsOn.filter((d) => tasks.has(d)).sort((a, b) => a - b);
    for (const task of tasks.values()) {
      if (task.parentId !== null && task.state !== "done") {
        tasks.get(task.parentId)?.openSubtasks.push(task.id);
      }
      const blockers = new Set<number>();
      for (let t: Task | undefined = task; t; t = t.parentId === null ? undefined : tasks.get(t.parentId)) {
        for (const id of t.dependsOn) if (tasks.get(id)!.state !== "done") blockers.add(id);
      }
      task.blockedBy = [...blockers];
    }
    return (this.#live = tasks);
  }

  static isReady(t: Task): boolean {
    return t.state === "open" && t.blockedBy.length === 0 && t.openSubtasks.length === 0;
  }

  /** Urgency first, then the nearest due date, then the oldest. */
  tasks(filter: TaskFilter = {}): Task[] {
    const active = new Set(this.projects().map((p) => p.id));
    return [...this.#load().values()]
      .filter(
        (t) =>
          (filter.projectId === undefined ? active.has(t.projectId) : t.projectId === filter.projectId) &&
          (!filter.states || filter.states.includes(t.state)) &&
          (!filter.createdBy || t.createdBy.kind === filter.createdBy) &&
          (!filter.ready || Notebook.isReady(t)),
      )
      .sort(
        (a, b) =>
          PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) ||
          (a.dueOn ?? "9999").localeCompare(b.dueOn ?? "9999") ||
          a.id - b.id,
      );
  }

  task(id: number): Task {
    const task = this.#load().get(id);
    if (!task) throw new NotFound(`no task #${id}`);
    return task;
  }

  subtasks(id: number): Task[] {
    return [...this.#load().values()].filter((t) => t.parentId === id);
  }

  /** Tasks waiting on this one. */
  dependents(id: number): Task[] {
    return [...this.#load().values()].filter((t) => t.dependsOn.includes(id));
  }

  #machineId(id: string | null | undefined): string | null {
    if (id === null || id === undefined || id === "") return null;
    const machine = this.machine(id);
    if (!machine.active) throw new RuleError(`${machine.name} has been removed`);
    return machine.id;
  }

  /** Checks a parent and dependencies, including that they do not go in circles. */
  #setRelations(id: number, parentId: number | null | undefined, dependsOn: number[] | undefined): void {
    const before = this.task(id);
    if (parentId != null) {
      if (this.task(parentId).projectId !== before.projectId) {
        throw new RuleError(`#${parentId} is in another project, so it cannot be the parent`);
      }
    }
    if (dependsOn) for (const on of dependsOn) this.task(on);
    this.#setTask(id, {
      ...(parentId === undefined ? {} : { parentId }),
      ...(dependsOn === undefined ? {} : { dependsOn: [...new Set(dependsOn)] }),
    });
    const links = [...this.#records.tasks.values()].filter((t) => t.deletedAt === null);
    const tasks = new Map(links.map((t) => [t.id, t]));
    const task = tasks.get(id)!;

    // What has to finish before a task can: its dependencies, its parents'
    // dependencies, and its own subtasks. If that ever leads back to where it
    // started, nothing on the loop could be picked up again.
    const children = new Map<number, number[]>();
    for (const t of tasks.values()) {
      if (t.parentId !== null) children.set(t.parentId, [...(children.get(t.parentId) ?? []), t.id]);
    }
    for (let p = task.parentId, seen = new Set([id]); p !== null; p = tasks.get(p)?.parentId ?? null) {
      if (seen.has(p)) throw new RuleError(`#${id} cannot be a subtask of itself`);
      seen.add(p);
    }
    const needs = (t: TaskRecord): number[] => {
      const out = [...(children.get(t.id) ?? [])];
      for (let a: TaskRecord | undefined = t; a; a = a.parentId === null ? undefined : tasks.get(a.parentId)) {
        out.push(...a.dependsOn.filter((d) => tasks.has(d)));
      }
      return out;
    };
    const state = new Map<number, "visiting" | "clear">();
    const visit = (at: number): void => {
      if (state.get(at) === "clear") return;
      if (state.get(at) === "visiting") {
        throw new RuleError(`that would make #${id} wait on itself, through #${at}`);
      }
      state.set(at, "visiting");
      for (const next of needs(tasks.get(at)!)) visit(next);
      state.set(at, "clear");
    };
    // A new edge can close a loop through any descendant, not just this task.
    const family = [id];
    for (const at of family) family.push(...(children.get(at) ?? []));
    for (const at of family) visit(at);
  }

  createTask(actor: Actor, projectId: string, input: TaskInput): Task {
    const project = this.#activeProject(projectId);
    const now = this.#iso();
    const id = ++this.counters.task;
    this.#put("tasks", {
      id,
      projectId: project.id,
      parentId: null,
      title: titleText(input.title),
      body: bodyText(input.body ?? ""),
      state: "open",
      priority: oneOf(input.priority ?? "normal", PRIORITIES, "the priority"),
      dueOn: date(input.dueOn ?? null),
      machineId: this.#machineId(input.machineId),
      question: null,
      claim: null,
      claimedBy: null,
      claimExpiresAt: null,
      createdBy: { ...actor },
      version: 1,
      createdAt: now,
      updatedAt: now,
      doneAt: null,
      deletedAt: null,
      dependsOn: [],
    });
    if (input.parentId != null || input.dependsOn?.length) {
      this.#setRelations(id, input.parentId ?? null, input.dependsOn);
    }
    this.#log(actor, "created", { projectId: project.id, taskId: id });
    return this.task(id);
  }

  /** All of them or none, so a plan never lands half-written. */
  createTasks(actor: Actor, projectId: string, batch: BatchTask[]): Task[] {
    const byKey = new Map<string, number>();
    const ids = batch.map((input) => {
      const { id } = this.createTask(actor, projectId, {
        title: input.title,
        body: input.body,
        priority: input.priority,
        dueOn: input.dueOn,
        machineId: input.machineId,
      });
      if (input.key !== undefined) {
        if (byKey.has(input.key)) throw new RuleError(`the key "${input.key}" is used twice`);
        byKey.set(input.key, id);
      }
      return id;
    });
    const resolve = (ref: number | string): number => {
      if (typeof ref === "string" && byKey.has(ref)) return byKey.get(ref)!;
      const n = Number(typeof ref === "string" ? ref.replace(/^#/, "") : ref);
      if (!Number.isInteger(n)) throw new RuleError(`"${ref}" is not a task number or a key in this batch`);
      return n;
    };
    batch.forEach((input, i) => {
      if (input.parent === undefined && !input.dependsOn?.length) return;
      this.#setRelations(
        ids[i]!,
        input.parent === undefined ? null : resolve(input.parent),
        input.dependsOn?.map(resolve),
      );
    });
    const tasks = this.#load();
    return ids.map((id) => tasks.get(id)!);
  }

  /** Whoever holds a task keeps holding it while they are working on it. */
  #renew(actor: Actor, id: number): void {
    const t = this.#records.tasks.get(id)!;
    if (t.state === "in_progress" && t.claimedBy === actor.label && t.claimExpiresAt !== null) {
      this.#setTask(id, { claimExpiresAt: this.#iso(CLAIM_MS) });
    }
  }

  updateTask(actor: Actor, id: number, patch: Partial<TaskInput>, expectedVersion?: number): Task {
    const before = this.task(id);
    const changes =
      this.#patch(
        this.#records.tasks.get(id)!,
        {
          title: patch.title === undefined ? undefined : titleText(patch.title),
          body: patch.body === undefined ? undefined : bodyText(patch.body),
          priority: patch.priority === undefined ? undefined : oneOf(patch.priority, PRIORITIES, "the priority"),
          dueOn: patch.dueOn === undefined ? undefined : date(patch.dueOn),
          machineId: patch.machineId === undefined ? undefined : this.#machineId(patch.machineId),
        },
        expectedVersion,
        (t) => this.#put("tasks", t),
      ) ?? {};
    if (patch.parentId !== undefined || patch.dependsOn !== undefined) {
      this.#setRelations(id, patch.parentId, patch.dependsOn);
      const after = this.task(id);
      if (after.parentId !== before.parentId) changes.parent = [before.parentId, after.parentId];
      if (after.dependsOn.join() !== before.dependsOn.join()) {
        changes.dependsOn = [before.dependsOn, after.dependsOn];
      }
    }
    if (Object.keys(changes).length > 0) {
      this.#log(actor, "edited", { projectId: before.projectId, taskId: id }, changes);
    }
    this.#renew(actor, id);
    return this.task(id);
  }

  /**
   * Hands a task to a session. With no task named, it takes the next one that
   * is ready and not pinned to some other machine. Choosing and claiming are
   * saved together, so two sessions asking at once get different tasks.
   *
   * Naming a task overrides the pin and the blockers: that is you saying so.
   */
  claim(
    actor: Actor,
    want: { taskId: number; takeOver?: boolean } | { projectId: string; machineId: string | null },
  ): { task: Task; claim: string } | null {
    let task: Task | undefined;
    if ("taskId" in want) {
      task = this.task(want.taskId);
      this.#noRun(task.id);
      this.#activeProject(task.projectId);
      if (task.state === "done") throw new RuleError(`#${task.id} is done; reopen it first`);
      if (task.state === "in_progress" && !want.takeOver) {
        throw new RuleError(
          `#${task.id} is already being worked on by ${task.claimedBy}. Take it over only if ` +
            `the user says that session is finished.`,
        );
      }
    } else {
      const project = this.#activeProject(want.projectId);
      task = this.tasks({ projectId: project.id, ready: true }).find(
        (t) => t.machineId === null || t.machineId === want.machineId,
      );
      if (!task) return null;
    }
    const claim = shortCode(6);
    this.#setTask(task.id, {
      state: "in_progress", claim, claimedBy: actor.label, claimExpiresAt: this.#iso(CLAIM_MS),
      question: null, doneAt: null, updatedAt: this.#iso(),
    });
    this.#log(actor, "started", { projectId: task.projectId, taskId: task.id });
    // The question stays on the returned task, so whoever picks it up sees what
    // it had been waiting on.
    return { task: { ...this.task(task.id), question: task.question }, claim };
  }

  /**
   * Moves a task. Claude has to hold a task that is in progress to move it, so
   * a session that lost its claim cannot finish work someone else has taken.
   * You can always move anything.
   */
  setState(actor: Actor, id: number, to: string, opts: { claim?: string; question?: string } = {}): Task {
    const state = oneOf(to, STATES, "the state");
    const task = this.task(id);
    this.#noRun(id);
    if (actor.kind === "claude") {
      if (state === "in_progress") throw new RuleError("claim a task to start it");
      const held = this.#records.tasks.get(id)!.claim;
      if (task.state === "in_progress" && held !== (opts.claim?.toUpperCase() ?? "")) {
        throw new RuleError(
          `#${id} is being worked on by ${task.claimedBy}. Pass the claim code you were given ` +
            `when you started it, or leave it alone if that was not you.`,
        );
      }
    }
    if (task.state === state && state !== "needs_me") return task;
    const question = state === "needs_me" ? bodyText(opts.question ?? "") || null : null;
    if (state === "needs_me" && actor.kind === "claude" && question === null) {
      throw new RuleError("say what you need from the user");
    }
    const now = this.#iso();
    this.#setTask(id, {
      state,
      question,
      claim: null,
      claimedBy: state === "in_progress" ? actor.label : null,
      claimExpiresAt: null,
      doneAt: state === "done" ? now : null,
      updatedAt: now,
    });
    const action = {
      open: task.state === "done" || task.state === "review" ? "reopened" : "marked open",
      in_progress: "started",
      needs_me: "needs you",
      review: "sent for review",
      done: "finished",
    }[state];
    this.#log(actor, action, { projectId: task.projectId, taskId: id },
      question ? { question: [null, question] } : undefined);
    return this.task(id);
  }

  /** Your answer to a task that needs you. It goes back on the list with it. */
  answer(actor: Actor, id: number, body: string): Task {
    const task = this.task(id);
    if (task.state !== "needs_me") throw new RuleError(`#${id} is not waiting on an answer`);
    const answer = bodyText(body, true);
    this.createNote(actor, {
      projectId: task.projectId,
      taskId: id,
      title: "Answer",
      body: task.question
        ? `${task.question.split("\n").map((l) => `> ${l}`).join("\n")}\n\n${answer}`
        : answer,
    });
    return this.setState(actor, id, "open");
  }

  /** Moves a task and its subtasks to the trash. */
  deleteTask(actor: Actor, id: number): number {
    const task = this.task(id);
    const family = [task];
    for (const at of family) family.push(...this.subtasks(at.id));
    for (const t of family) this.#noRun(t.id);
    if (actor.kind === "claude") {
      const busy = family.find((t) => t.state === "in_progress");
      if (busy) throw new RuleError(`#${busy.id} is being worked on by ${busy.claimedBy}`);
    }
    const now = this.#iso();
    for (const t of family) {
      this.#setTask(t.id, {
        deletedAt: now, claim: null, claimedBy: null, claimExpiresAt: null,
        state: t.state === "in_progress" ? "open" : t.state,
      });
      this.#log(actor, "deleted", { projectId: task.projectId, taskId: t.id });
    }
    return family.length;
  }

  /** Brings back a task and the subtasks that were deleted along with it. */
  restoreTask(actor: Actor, id: number): Task {
    const task = this.#records.tasks.get(id);
    if (!task || task.deletedAt === null) throw new NotFound(`#${id} is not in the trash`);
    const family = [id];
    for (const at of family) {
      for (const t of this.#records.tasks.values()) {
        if (t.parentId === at && t.deletedAt === task.deletedAt) family.push(t.id);
      }
    }
    for (const at of family) this.#setTask(at, { deletedAt: null });
    if (task.parentId !== null && !this.#load().has(task.parentId)) this.#setTask(id, { parentId: null });
    // Dependencies may have been rearranged while it was away.
    this.#setRelations(id, undefined, undefined);
    this.#log(actor, "restored", { projectId: task.projectId, taskId: id });
    return this.task(id);
  }

  // ------------------------------------------------------------------ notes

  /** A project's own notes, latest first, or one task's, oldest first. */
  notes(on: { projectId: string } | { taskId: number }): Note[] {
    const all = [...this.#records.notes.values()].filter((n) => n.deletedAt === null);
    return "taskId" in on
      ? all.filter((n) => n.taskId === on.taskId).sort((a, b) => a.id - b.id)
      : all.filter((n) => n.projectId === on.projectId && n.taskId === null)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id);
  }

  note(id: number): Note {
    const note = this.#records.notes.get(id);
    if (!note || note.deletedAt !== null || (note.taskId !== null && !this.#load().has(note.taskId))) {
      throw new NotFound(`no note ${id}`);
    }
    return note;
  }

  createNote(
    actor: Actor,
    input: { projectId?: string; taskId?: number | null; title?: string; body: string },
  ): Note {
    const task = input.taskId == null ? null : this.task(input.taskId);
    if (!task && input.projectId === undefined) throw new RuleError("a note needs a project or a task");
    const project = this.#activeProject(task ? task.projectId : input.projectId!);
    const title = titleText(input.title ?? "", false);
    if (!task && !title) throw new RuleError("a project note needs a title");
    const now = this.#iso();
    const id = ++this.counters.note;
    this.#put("notes", {
      id, projectId: project.id, taskId: task?.id ?? null, title, body: bodyText(input.body, true),
      createdBy: { ...actor }, version: 1, createdAt: now, updatedAt: now, deletedAt: null,
    });
    this.#log(actor, "added a note", { projectId: project.id, taskId: task?.id, noteId: id });
    if (task) this.#renew(actor, task.id);
    return this.note(id);
  }

  updateNote(actor: Actor, id: number, patch: { title?: string; body?: string }, expectedVersion?: number): Note {
    const note = this.note(id);
    const changes = this.#patch(
      note,
      {
        title: patch.title === undefined ? undefined : titleText(patch.title, note.taskId === null),
        body: patch.body === undefined ? undefined : bodyText(patch.body, true),
      },
      expectedVersion,
      (n) => this.#put("notes", n),
    );
    if (changes) {
      this.#log(actor, "edited a note", { projectId: note.projectId, taskId: note.taskId, noteId: id }, changes);
    }
    if (note.taskId !== null) this.#renew(actor, note.taskId);
    return this.note(id);
  }

  deleteNote(actor: Actor, id: number): void {
    const note = this.note(id);
    this.#put("notes", { ...note, deletedAt: this.#iso() });
    this.#log(actor, "deleted a note", { projectId: note.projectId, taskId: note.taskId, noteId: id });
  }

  restoreNote(actor: Actor, id: number): Note {
    const note = this.#records.notes.get(id);
    if (!note || note.deletedAt === null) throw new NotFound(`note ${id} is not in the trash`);
    if (note.taskId !== null && !this.#load().has(note.taskId)) {
      throw new RuleError(`its task, #${note.taskId}, is in the trash; restore that first`);
    }
    this.#put("notes", { ...note, deletedAt: null });
    this.#log(actor, "restored a note", { projectId: note.projectId, taskId: note.taskId, noteId: id });
    return this.note(id);
  }

  // ------------------------------------------------------------------- runs

  /** Newest first. */
  runs(on: { projectId?: string; taskId?: number } = {}): Run[] {
    return [...this.#records.runs.values()]
      .filter((r) => (on.projectId === undefined || r.projectId === on.projectId) &&
        (on.taskId === undefined || r.taskId === on.taskId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  run(id: string): Run {
    const run = this.#records.runs.get(id);
    if (!run) throw new NotFound("there is no such run");
    return run;
  }

  /** While a run has a task, the run is what moves it. */
  #noRun(taskId: number): void {
    if (this.runs({ taskId }).some(isActive)) throw new RuleError(`#${taskId} has an unattended run on it; stop that first`);
  }

  #setRun(run: Run, next: Partial<Run>): Run {
    const saved = { ...run, ...next, updatedAt: this.#iso() };
    this.#put("runs", saved);
    return saved;
  }

  /** Puts the run's task where the run has got to. */
  #follow(run: Run, state: TaskState, action: string, question: string | null = null): void {
    const task = this.#records.tasks.get(run.taskId);
    if (!task || task.deletedAt !== null) return;
    const machine = this.machine(run.machineId).name;
    this.#setTask(task.id, {
      state, question, claim: null, claimExpiresAt: null, updatedAt: this.#iso(), doneAt: null,
      claimedBy: state === "in_progress" ? `a run on ${machine}` : null,
    });
    this.#log({ kind: "claude", label: machine }, action, { projectId: task.projectId, taskId: task.id });
  }

  /** What you would be signing. Nothing is saved until you have. */
  draftRelease(taskId: number, opts: { run: string; server: string; machineId: string; instruction: string; model: string }): ReleaseOrder {
    const task = this.task(taskId);
    const project = this.#activeProject(task.projectId);
    this.#noRun(taskId);
    if (!Notebook.isReady(task)) throw new RuleError(`#${taskId} has to be open, with nothing it is waiting on`);
    if (project.vcs !== "git") throw new RuleError("only projects that use Git can be run unattended so far");
    const machine = this.machinesFor(project.id).find((m) => m.id === opts.machineId);
    if (!machine) throw new RuleError("pick a machine this project is linked on");
    if (task.machineId !== null && task.machineId !== machine.id) throw new RuleError(`#${taskId} has to run on another machine`);
    return {
      baton: 1, kind: "release", run: opts.run, server: opts.server, machine: machine.id,
      project: { id: project.id, name: project.name, about: project.description },
      task: {
        id: task.id, title: task.title, body: task.body,
        notes: this.notes({ taskId }).map((n) => (n.title ? `${n.title}\n${n.body}` : n.body)),
      },
      instruction: text(opts.instruction, "the instruction", 20_000, false),
      model: oneOf(opts.model, MODELS, "the model"),
      askFirst: commandList(`${ALWAYS_ASK.join("\n")}\n${project.askFirst ?? ""}`),
      issuedAt: this.#iso(), expiresAt: this.#iso(RELEASE_MS),
    };
  }

  /** The signature has been checked by now; this checks that it still applies. */
  release(order: ReleaseOrder, signed: { order: string; proof: string }): Run {
    if (order.expiresAt <= this.#iso()) throw new RuleError("that took too long; release it again");
    if (this.#records.runs.has(order.run)) throw new RuleError("that run was already released");
    const now = this.draftRelease(order.task.id, { ...order, machineId: order.machine });
    const same = (o: ReleaseOrder): string => JSON.stringify([o.server, o.project, o.task, o.askFirst]);
    if (same(now) !== same(order)) throw new Conflict("the task changed while you were releasing it; look again");
    const run: Run = {
      id: order.run, projectId: order.project.id, taskId: order.task.id, machineId: order.machine, state: "released",
      ...signed, answer: null, answerProof: null, round: 0, asks: [], question: null, branch: null, commit: null, report: "",
      createdAt: this.#iso(), updatedAt: this.#iso(), beatAt: null,
    };
    this.#put("runs", run);
    this.#follow(run, "in_progress", "was released to run");
    return run;
  }

  draftAnswer(id: string, opts: { server: string; allow: string[]; message: string }): AnswerOrder {
    const run = this.run(id);
    if (run.state !== "needs_me") throw new RuleError("this run is not waiting on you");
    const message = text(opts.message, "your message", 20_000, false);
    if (run.question && !message) throw new RuleError("it asked you something; write an answer");
    const allowed = (a: Ask): boolean => opts.allow.includes(a.id);
    return {
      baton: 1, kind: "answer", run: id, server: opts.server, round: run.round, commit: run.commit,
      // Spelled out, since Firestore gives fields back in an order of its own.
      allow: run.asks.filter(allowed).map(({ id, tool, input }) => ({ id, tool, input })),
      refuse: run.asks.filter((a) => !allowed(a)).map(({ id, tool, input }) => ({ id, tool, input })), message,
      issuedAt: this.#iso(), expiresAt: this.#iso(RELEASE_MS),
    };
  }

  answerRun(order: AnswerOrder, signed: { order: string; proof: string }): Run {
    const now = this.draftAnswer(order.run, { ...order, allow: order.allow.map((a) => a.id) });
    const same = (o: AnswerOrder): string => JSON.stringify([o.server, o.round, o.commit, o.allow, o.refuse]);
    if (order.expiresAt <= this.#iso() || same(now) !== same(order)) throw new Conflict("the run has moved on; look again");
    const run = this.#setRun(this.run(order.run), { state: "answered", answer: signed.order, answerProof: signed.proof });
    this.#follow(run, "in_progress", "was answered, and carries on");
    return run;
  }

  /** Needs no passkey: stopping is always safe. */
  stopRun(id: string, why = "You stopped it"): Run {
    const run = this.run(id);
    if (!isActive(run)) return run;
    this.#follow(run, "open", "was stopped");
    return this.#setRun(run, { state: "stopped", report: run.report || `${why}.` });
  }

  /** The next thing for a worker to do. Handing it over marks it as running. */
  nextRun(machineId: string): Run | null {
    const run = this.runs().reverse().find((r) => r.machineId === machineId && (r.state === "released" || r.state === "answered"));
    return run ? this.#setRun(run, { state: "running", beatAt: this.#iso() }) : null;
  }

  /**
   * Gives up on runs whose worker died. For when that machine's worker asks for
   * work: it would not be asking if it were still busy.
   */
  loseRuns(machineId: string): Run[] {
    const since = new Date(this.#now().getTime() - LOST_MS).toISOString();
    return this.runs()
      .filter((r) => r.machineId === machineId && r.state === "running" && (r.beatAt ?? "") < since)
      .map((r) => this.reportRun(r.id, {
        state: "failed", asks: [], question: null, branch: r.branch, commit: r.commit,
        report: `The worker was cut off while this was going. Anything it committed is on the branch \`baton/task-${r.taskId}-${r.id.slice(0, 8)}\` on that machine.`,
      })!);
  }

  runFor(id: string, machineId: string): Run {
    const run = this.run(id);
    if (run.machineId !== machineId) throw new NotFound("there is no such run");
    return run;
  }

  beat(id: string): void {
    this.#put("runs", { ...this.run(id), beatAt: this.#iso() });
  }

  /** Where a run has got to. Returns null if you had already stopped it. */
  reportRun(id: string, got: { state: string; report: string; asks: Ask[]; question: string | null; branch: string | null; commit: string | null }): Run | null {
    const run = this.run(id);
    if (run.state !== "running") return null;
    const state = oneOf(got.state, ["done", "needs_me", "failed"] as const, "the state");
    const report = bodyText(got.report) || "It said nothing.";
    const next = this.#setRun(run, {
      state, report, branch: got.branch, commit: got.commit,
      round: run.round + (state === "needs_me" ? 1 : 0),
      asks: state === "needs_me" ? got.asks : [], question: state === "needs_me" ? got.question : null,
    });
    if (state === "needs_me") {
      const wants = got.asks.length ? `An unattended run wants your OK for ${got.asks.length} ${got.asks.length === 1 ? "thing" : "things"}.` : "An unattended run has a question.";
      this.#follow(next, "needs_me", "needs you", wants);
      return next;
    }
    const actor: Actor = { kind: "claude", label: this.machine(run.machineId).name };
    this.#follow(next, state === "done" ? "review" : "needs_me", state === "done" ? "sent for review" : "could not finish",
      state === "done" ? null : "The unattended run failed. Its report is in the notes.");
    if (this.#load().has(run.taskId)) {
      this.createNote(actor, { taskId: run.taskId, title: state === "done" ? "Run report" : "Run failed",
        body: `${report}${got.branch ? `\n\nBranch: \`${got.branch}\`` : ""}` });
    }
    return next;
  }

  // --------------------------------------------------------------- settings

  settings(): Settings {
    return this.#records.settings.get("main") ?? { id: "main", notifyUrl: "", passkeys: null };
  }

  setNotifyUrl(value: string): void {
    const url = value.trim();
    if (url !== "" && !(URL.canParse(url) && new URL(url).protocol === "https:" && /^\/[\w-]{1,64}$/.test(new URL(url).pathname))) {
      throw new RuleError("that should look like https://ntfy.sh/your-topic");
    }
    this.#put("settings", { ...this.settings(), notifyUrl: url });
  }

  setPasskeys(passkeys: Settings["passkeys"]): void {
    const plain = (p: Settings["passkeys"]): string =>
      JSON.stringify([p?.domain, p?.keys.map((k) => [k.id, k.name, Object.entries(k.jwk).sort()])]);
    if (plain(passkeys) !== plain(this.settings().passkeys)) this.#put("settings", { ...this.settings(), passkeys });
  }

  // ------------------------------------------------- search, history, trash

  /** Everything containing all of the words, most recently touched first. */
  search(query: string, projectId?: string, limit = 50): { tasks: Task[]; notes: Note[] } {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10);
    if (words.length === 0) return { tasks: [], notes: [] };
    const active = new Set(this.projects().map((p) => p.id));
    const live = this.#load();
    const pick = <T extends { title: string; body: string; projectId: string; updatedAt: string }>(all: T[]): T[] =>
      all
        .filter((x) => {
          if (!active.has(x.projectId) || (projectId !== undefined && x.projectId !== projectId)) return false;
          const inside = `${x.title}\n${x.body}`.toLowerCase();
          return words.every((w) => inside.includes(w));
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
    return {
      tasks: pick([...live.values()]),
      notes: pick([...this.#records.notes.values()].filter(
        (n) => n.deletedAt === null && (n.taskId === null || live.has(n.taskId)))),
    };
  }

  /** What a history entry is about, even when it has since been deleted. */
  titleOf(e: Event): string | null {
    if (e.taskId !== null) return this.#records.tasks.get(e.taskId)?.title ?? null;
    if (e.noteId !== null) return this.#records.notes.get(e.noteId)?.title ?? null;
    return null;
  }

  /** Deleted things, leaving out whatever went along with a deleted parent. */
  trash(): { kind: "task" | "note"; id: number; title: string; projectId: string; deletedAt: string }[] {
    const { tasks, notes } = this.#records;
    return [
      ...[...tasks.values()]
        .filter((t) => t.deletedAt !== null &&
          (t.parentId === null || tasks.get(t.parentId)?.deletedAt !== t.deletedAt))
        .map((t) => ({ kind: "task" as const, id: t.id, title: t.title, projectId: t.projectId, deletedAt: t.deletedAt! })),
      ...[...notes.values()]
        .filter((n) => n.deletedAt !== null)
        .map((n) => ({
          kind: "note" as const, id: n.id, title: n.title || n.body.slice(0, 80),
          projectId: n.projectId, deletedAt: n.deletedAt!,
        })),
    ].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  }

  /** What has been in the trash longer than TRASH_DAYS. */
  expiredTrash(): { tasks: number[]; notes: number[] } {
    const cutoff = this.#iso(-TRASH_DAYS * 24 * 60 * MINUTE);
    const old = (x: { deletedAt: string | null }): boolean => x.deletedAt !== null && x.deletedAt < cutoff;
    const tasks = [...this.#records.tasks.values()].filter(old).map((t) => t.id);
    return {
      tasks,
      notes: [...this.#records.notes.values()]
        .filter((n) => old(n) || (n.taskId !== null && tasks.includes(n.taskId))).map((n) => n.id),
    };
  }

  /** Removes it for good. */
  emptyOldTrash(): number {
    const { tasks, notes } = this.expiredTrash();
    for (const id of notes) this.#remove("notes", id);
    for (const id of tasks) this.#remove("tasks", id);
    for (const t of this.#records.tasks.values()) {
      if (t.parentId !== null && tasks.includes(t.parentId)) this.#setTask(t.id, { parentId: null });
    }
    return tasks.length + notes.length;
  }
}
