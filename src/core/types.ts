export const STATES = ["open", "in_progress", "needs_me", "review", "done"] as const;
export type TaskState = (typeof STATES)[number];

export const PRIORITIES = ["urgent", "high", "normal", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const KINDS = ["code", "general", "machine"] as const;
export type ProjectKind = (typeof KINDS)[number];

export const VCS = ["git", "none"] as const;
export type Vcs = (typeof VCS)[number];

/** Whoever is making a change: you on the website, or Claude over MCP. */
export interface Actor {
  kind: "you" | "claude";
  /** "you", or where Claude is working from, such as a machine's name. */
  label: string;
}
export const YOU: Actor = { kind: "you", label: "you" };

export interface Account {
  id: string;
  name: string;
  provider: string;
}

export interface Machine {
  id: string;
  name: string;
  platform: string | null;
  lastSeenAt: string | null;
  /** False once removed; the row stays because history refers to it. */
  active: boolean;
}

export interface Project {
  id: string;
  name: string;
  kind: ProjectKind;
  vcs: Vcs;
  description: string;
  accountId: string | null;
  /** Commands an unattended run must stop and ask about, one to a line. Only you can change it. */
  askFirst?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface Task {
  id: number;
  projectId: string;
  parentId: number | null;
  title: string;
  body: string;
  state: TaskState;
  priority: Priority;
  dueOn: string | null;
  machineId: string | null;
  /** What it is waiting on you for, while the state is needs_me. */
  question: string | null;
  claimedBy: string | null;
  claimExpiresAt: string | null;
  createdBy: Actor;
  version: number;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
  deletedAt: string | null;
  dependsOn: number[];
  /** Unfinished dependencies, its own and its parents'. Empty means ready. */
  blockedBy: number[];
  /** Unfinished subtasks. A parent is not picked up until these are done. */
  openSubtasks: number[];
}

export interface Note {
  id: number;
  projectId: string;
  taskId: number | null;
  title: string;
  body: string;
  createdBy: Actor;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export const RUN_STATES = ["released", "running", "needs_me", "answered", "done", "failed", "stopped"] as const;
export type RunState = (typeof RUN_STATES)[number];

/** Something a run was stopped from doing, which you can allow once. */
export interface Ask {
  id: string;
  tool: string;
  /** What it wanted to do, as JSON. */
  input: string;
}

/** One unattended Claude session working on one task, which you released with a passkey. */
export interface Run {
  id: string;
  projectId: string;
  taskId: number;
  machineId: string;
  state: RunState;
  /** The text you signed, and the signature. The worker checks them itself. */
  order: string;
  proof: string;
  /** The same for your latest answer. */
  answer: string | null;
  answerProof: string | null;
  /** How many times it has stopped to ask. An answer is for one of them. */
  round: number;
  asks: Ask[];
  question: string | null;
  branch: string | null;
  commit: string | null;
  report: string;
  createdAt: string;
  updatedAt: string;
  /** When its worker was last heard from. */
  beatAt: string | null;
}

/** What you sign to release a run. */
export interface ReleaseOrder {
  baton: 1;
  kind: "release";
  run: string;
  server: string;
  machine: string;
  project: { id: string; name: string; about: string };
  task: { id: number; title: string; body: string; notes: string[] };
  instruction: string;
  model: string;
  askFirst: string[];
  issuedAt: string;
  expiresAt: string;
}

/** What you sign to answer one. */
export interface AnswerOrder {
  baton: 1;
  kind: "answer";
  run: string;
  server: string;
  round: number;
  commit: string | null;
  allow: Ask[];
  refuse: Ask[];
  message: string;
  issuedAt: string;
  expiresAt: string;
}

export interface Settings {
  id: "main";
  /** Where notifications go: an ntfy topic's address, or "". */
  notifyUrl: string;
  passkeys: { domain: string; keys: { id: string; name: string; jwk: Record<string, string> }[] } | null;
}

export interface Event {
  id: number;
  projectId: string | null;
  taskId: number | null;
  noteId: number | null;
  actor: Actor;
  action: string;
  changes: Record<string, [unknown, unknown]> | null;
  createdAt: string;
}

/** The request breaks a rule; the message is written to be shown. */
export class RuleError extends Error {}
export class NotFound extends Error {}
/** Someone else saved first. */
export class Conflict extends RuleError {}
