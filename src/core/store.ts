import type { Firestore, Query, Transaction } from "@google-cloud/firestore";
import { Notebook, TABLES, emptyRecords, type Counters, type Records, type Table } from "./notebook.ts";
import { RuleError, type Event, type Machine } from "./types.ts";
import { secret, sha256, shortCode } from "./util.ts";

const MINUTE = 60_000;
export const PAIRING_MS = 15 * MINUTE;

interface Meta extends Counters {
  /** Goes up by one with every saved change. */
  rev: number;
  /** The rev at which something was last removed for good. */
  clearedAt: number;
}

/**
 * Keeps the notebook in Firestore.
 *
 * Every record carries the rev that last wrote it, and meta/notebook holds the
 * latest one. So a server keeps the whole notebook in memory and, to be sure it
 * is current, reads that one document plus whatever changed since. Every change
 * also goes through that document, which puts them in a single order: two
 * servers, or two sessions, cannot both act on the same old state.
 */
export class Store {
  #db: Firestore;
  #now: () => Date;
  #book: Notebook;
  /** -1 until the first load. */
  #rev = -1;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(db: Firestore, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#now = now;
    this.#book = new Notebook(emptyRecords(), { task: 0, note: 0, event: 0 }, now);
  }

  /** One at a time, so what is in memory only ever moves forward. */
  #alone<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  get #meta() {
    return this.#db.doc("meta/notebook");
  }

  async #catchUp(meta: Meta): Promise<void> {
    if (meta.rev === this.#rev) return;
    // A removed record leaves nothing behind to be told by, so start over.
    const afresh = this.#rev < meta.clearedAt;
    const since = afresh ? -1 : this.#rev;
    const records: Records = afresh ? emptyRecords() : this.#book.draft().records;
    await Promise.all(TABLES.map(async (table) => {
      const { docs } = await this.#db.collection(table).where("rev", ">", since).get();
      const into = records[table] as Map<string | number, unknown>;
      for (const doc of docs) {
        const { rev: _, ...record } = doc.data();
        into.set(record.id as string | number, record);
      }
    }));
    this.#book = new Notebook(records, meta, this.#now);
    this.#rev = meta.rev;
  }

  /** The notebook as it stands. For reading only: changes to it are not saved. */
  view(): Promise<Notebook> {
    return this.#alone(async () => {
      await this.#catchUp(toMeta((await this.#meta.get()).data()));
      // A new one each time, since what has lapsed depends on when you ask.
      return this.#book.draft();
    });
  }

  /**
   * Saves everything `fn` does, or nothing if it throws. It can run more than
   * once when the save has to be retried, so it must only touch the notebook.
   */
  change<T>(fn: (book: Notebook) => T): Promise<T> {
    return this.#change(async () => undefined, fn);
  }

  #change<P, T>(
    first: (tx: Transaction) => Promise<P>,
    fn: (book: Notebook, found: P) => T,
    also?: (tx: Transaction) => void,
  ): Promise<T> {
    return this.#alone(async () => {
      const { result, draft, rev } = await this.#db.runTransaction(async (tx) => {
        // Reading this document holds every other change back until we finish.
        const meta = toMeta((await tx.get(this.#meta)).data());
        const found = await first(tx);
        await this.#catchUp(meta);
        const draft = this.#book.draft();
        draft.expireClaims();
        const result = fn(draft, found);

        const { touched, removed, logged } = draft;
        also?.(tx);
        if (touched.size + removed.size + logged.length === 0) return { result, draft, rev: meta.rev };
        const rev = meta.rev + 1;
        for (const [table, ids] of touched) {
          for (const id of ids) {
            const record = (draft.records[table] as Map<string | number, object>).get(id)!;
            tx.set(this.#doc(table, id), { ...record, rev });
          }
        }
        for (const [table, ids] of removed) for (const id of ids) tx.delete(this.#doc(table, id));
        for (const e of logged) tx.set(this.#db.doc(`events/${e.id}`), fromEvent(e));
        tx.set(this.#meta, { ...draft.counters, rev, clearedAt: removed.size > 0 ? rev : meta.clearedAt });
        return { result, draft, rev };
      });
      this.#book = draft.draft();
      this.#rev = rev;
      return result;
    });
  }

  #doc(table: Table, id: string | number) {
    return this.#db.collection(table).doc(String(id));
  }

  // ---------------------------------------------------------------- history

  /** Newest first. Not held in memory: it only grows, and is rarely read. */
  async events(
    on: { projectId?: string; taskId?: number; noteId?: number; before?: number } = {},
    limit = 50,
  ): Promise<Event[]> {
    // Each of these, combined with the order, needs its index in firestore.indexes.json.
    let query: Query = this.#db.collection("events");
    if (on.taskId !== undefined) query = query.where("taskId", "==", on.taskId);
    else if (on.noteId !== undefined) query = query.where("noteId", "==", on.noteId);
    else if (on.projectId !== undefined) query = query.where("projectId", "==", on.projectId);
    if (on.before !== undefined) query = query.where("id", "<", on.before);
    const { docs } = await query.orderBy("id", "desc").limit(limit).get();
    return docs.map((d) => toEvent(d.data()));
  }

  /** Permanently removes what has been in the trash too long, history included. */
  async emptyOldTrash(): Promise<number> {
    const { tasks, notes } = (await this.view()).expiredTrash();
    if (tasks.length + notes.length === 0) return 0;
    const about = [...tasks.map((id) => ["taskId", id] as const), ...notes.map((id) => ["noteId", id] as const)];
    for (const [field, id] of about) {
      await deleteAll(this.#db, this.#db.collection("events").where(field, "==", id));
    }
    return this.change((book) => book.emptyOldTrash());
  }

  // --------------------------------------------------------------- machines

  /** A short code to type on the machine itself. It works once. */
  async createPairingCode(machineName: string): Promise<string> {
    const name = this.#book.machineName(machineName);
    const code = shortCode(10);
    const expiresAt = new Date(this.#now().getTime() + PAIRING_MS).toISOString();
    await this.#db.doc(`pairing/${sha256(code)}`).create({ name, expiresAt });
    return code;
  }

  /** Trades a code for a token, which is stored only as a hash. */
  async redeemPairingCode(code: string, platform: string | null): Promise<{ machine: Machine; token: string }> {
    const ref = this.#db.doc(`pairing/${sha256(code.toUpperCase().replace(/[^A-Z0-9]/g, ""))}`);
    const token = `baton_${secret()}`;
    const machine = await this.#change(
      async (tx) => (await tx.get(ref)).data(),
      (book, found) => {
        if (!found || String(found.expiresAt) <= this.#now().toISOString()) {
          throw new RuleError("that code is wrong, used or expired; get a new one from Settings");
        }
        return book.addMachine(String(found.name), platform, sha256(token));
      },
      (tx) => tx.delete(ref),
    );
    return { machine, token };
  }

  async authMachine(token: string): Promise<Machine | null> {
    const machine = (await this.view()).machineByToken(sha256(token));
    if (!machine) return null;
    const now = this.#now();
    if (machine.lastSeenAt === null || machine.lastSeenAt < new Date(now.getTime() - MINUTE).toISOString()) {
      const lastSeenAt = now.toISOString();
      // Straight to the record, without a rev: nothing depends on it, and it
      // should not make every server reload.
      await this.#db.doc(`machines/${machine.id}`).update({ lastSeenAt });
      const { machines } = this.#book.records;
      const held = machines.get(machine.id);
      if (held) machines.set(machine.id, { ...held, lastSeenAt });
    }
    return machine;
  }
}

const toMeta = (d: Record<string, unknown> | undefined): Meta => ({
  rev: 0, clearedAt: 0, task: 0, note: 0, event: 0, ...(d as Partial<Meta> | undefined),
});

// Firestore has no arrays of arrays, which is what [before, after] would be for
// a list of dependencies.
const fromEvent = (e: Event): object => ({
  ...e,
  changes: e.changes && Object.fromEntries(
    Object.entries(e.changes).map(([field, [from, to]]) => [field, { from: from ?? null, to: to ?? null }])),
});
const toEvent = (d: Record<string, unknown>): Event => ({
  ...(d as unknown as Event),
  changes: d.changes === null ? null : Object.fromEntries(
    Object.entries(d.changes as Record<string, { from: unknown; to: unknown }>).map(
      ([field, { from, to }]) => [field, [from, to]])),
});

/** Deletes everything a query finds, a few hundred at a time. */
export async function deleteAll(db: Firestore, query: Query): Promise<void> {
  for (;;) {
    const { docs } = await query.limit(300).get();
    if (docs.length === 0) return;
    const batch = db.batch();
    for (const d of docs) batch.delete(d.ref);
    await batch.commit();
  }
}
