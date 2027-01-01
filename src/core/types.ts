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
