import { randomUUID } from "node:crypto";
import { join } from "node:path";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { TRASH_DAYS, type Notebook } from "../core/notebook.ts";
import type { Store } from "../core/store.ts";
import { Conflict, NotFound, RuleError, YOU, type AnswerOrder, type Event, type Priority, type ReleaseOrder, type Task } from "../core/types.ts";
import { challengeFor, checkSigned, type Proof } from "../machine/signed.js";
import { notify } from "../notify.ts";
import { safeNext, SignInUnavailable, type SignIn } from "../signin.ts";
import type { Html } from "./html.ts";
import * as view from "./views.ts";

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
  "base-uri 'none'; frame-ancestors 'none'";

const PAGE = 100;
type Form = Record<string, string>;

export function webRouter(opts: {
  store: Store;
  signin: SignIn;
  publicUrl: string;
  authUrl: string;
}): Router {
  const { store, signin, publicUrl, authUrl } = opts;
  const origin = new URL(publicUrl).origin;
  const secure = origin.startsWith("https:");
  const router = express.Router();

  const page = (res: Response, body: Html, status = 200): void => {
    res.status(status).type("html").send(body.value);
  };
  const form = (req: Request): Form => {
    const out: Form = {};
    for (const [k, v] of Object.entries((req.body ?? {}) as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  };
  const names = (book: Notebook): view.Names => ({
    machines: new Map(book.machines(true).map((m) => [m.id, m.name])),
    projects: new Map([...book.projects(), ...book.projects(true)].map((p) => [p.id, p.name])),
  });
  const named = (book: Notebook, events: Event[]): view.HistoryItem[] =>
    events.map((event) => ({ event, title: book.titleOf(event) }));
  const idOf = (req: Request): number => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new NotFound("there is nothing at that address");
    return id;
  };
  const projectOf = (book: Notebook, req: Request) => book.project(String(req.params.id));
  const numbers = (value: string | undefined): number[] =>
    (value ?? "").split(/[\s,]+/).filter(Boolean).map((part) => {
      const n = Number(part.replace(/^#/, ""));
      if (!Number.isSafeInteger(n) || n < 1) throw new RuleError(`"${part}" is not a task number`);
      return n;
    });
  const taskInput = (f: Form) => ({
    title: f.title ?? "",
    body: f.body ?? "",
    priority: (f.priority ?? "normal") as Priority,
    dueOn: f.dueOn || null,
    machineId: f.machineId || null,
    parentId: numbers(f.parentId)[0] ?? null,
    dependsOn: numbers(f.dependsOn),
  });

  router.use((_req, res, next) => {
    res.set({
      "content-security-policy": CSP,
      "x-content-type-options": "nosniff",
      // Not no-referrer: that turns Origin into "null" on our own form posts.
      "referrer-policy": "same-origin",
      "cache-control": "private, no-cache",
    });
    if (secure) res.set("strict-transport-security", "max-age=31536000");
    next();
  });

  router.use("/static", express.static(join(import.meta.dirname, "static"), { index: false }));

  // Every change has to come from a page on this site. SameSite cookies already
  // stop most forgeries; this covers the rest, your other tools included.
  router.use((req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    if (req.headers.origin !== origin) {
      page(res, view.messagePage("Blocked", `That request did not come from ${origin}.`), 403);
      return;
    }
    next();
  });
  router.use(express.urlencoded({ extended: false, limit: "1mb" }));

  // Signing in happens in the sign-in app. Everything below this needs it.
  router.use(signin.routes, signin.required);

  // ------------------------------------------------------------------- pages

  router.get("/", async (_req, res) => {
    const book = await store.view();
    const tasks = book.tasks();
    const inState = (...s: Task["state"][]): Task[] => tasks.filter((t) => s.includes(t.state));
    page(res, view.homePage({
      needs: inState("needs_me"),
      review: inState("review"),
      working: inState("in_progress"),
      names: names(book),
      projects: book.projects().map((project) => {
        const count = (...s: Task["state"][]): number =>
          inState(...s).filter((t) => t.projectId === project.id).length;
        return { project, open: count("open"), working: count("in_progress"), attention: count("needs_me", "review") };
      }),
    }));
  });

  router.get("/projects/new", async (_req, res) =>
    page(res, view.projectForm({ accounts: (await store.view()).accounts() })));
  router.post("/projects/new", async (req, res) => {
    const f = form(req);
    try {
      const p = await store.change((book) => book.createProject(YOU, { ...f, name: f.name ?? "" }));
      res.redirect(303, `/p/${p.id}`);
    } catch (err) {
      if (!(err instanceof RuleError)) throw err;
      const book = await store.view();
      page(res, view.projectForm({ accounts: book.accounts(), values: f, error: err.message }), 400);
    }
  });

  router.get("/p/:id", async (req, res) => {
    const book = await store.view();
    const project = projectOf(book, req);
    const by = req.query.by === "you" || req.query.by === "claude" ? req.query.by : "";
    page(res, view.projectPage({
      project,
      by,
      account: book.accounts().find((a) => a.id === project.accountId) ?? null,
      linked: book.machinesFor(project.id),
      machines: book.machines(),
      tasks: book.tasks({ projectId: project.id, createdBy: by || undefined }),
      notes: book.notes({ projectId: project.id }),
      history: named(book, await store.events({ projectId: project.id }, 10)),
      names: names(book),
    }));
  });
  router.get("/p/:id/edit", async (req, res) => {
    const book = await store.view();
    page(res, view.projectForm({ project: projectOf(book, req), accounts: book.accounts() }));
  });
  router.post("/p/:id/edit", async (req, res) => {
    const f = form(req);
    const id = String(req.params.id);
    try {
      await store.change((book) => book.updateProject(YOU, id, f, Number(f.version)));
      res.redirect(303, `/p/${id}`);
    } catch (err) {
      if (!(err instanceof RuleError)) throw err;
      const book = await store.view();
      const project = book.project(id);
      const error = err instanceof Conflict ? stale(err) : err.message;
      page(res, view.projectForm({ project, accounts: book.accounts(), values: f, error }), 409);
    }
  });
  router.post("/p/:id/archive", async (req, res) => {
    await store.change((book) => book.archiveProject(YOU, projectOf(book, req).id, true));
    res.redirect(303, "/");
  });
  router.post("/p/:id/restore", async (req, res) => {
    const book = await store.view();
    const { id } = projectOf(book, req);
    await store.change((book) => book.archiveProject(YOU, id, false));
    res.redirect(303, `/p/${id}`);
  });
  router.post("/p/:id/tasks", async (req, res) => {
    const book = await store.view();
    const f = form(req);
    const { id } = projectOf(book, req);
    await store.change((book) => book.createTask(YOU, id, taskInput(f)));
    res.redirect(303, f.back ? `/t/${numbers(f.back)[0]}` : `/p/${id}`);
  });
  router.post("/p/:id/bulk", async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ids = numbers([body.id ?? []].flat().join(","));
    const to = await store.change((book) => {
      const project = projectOf(book, req);
      for (const id of ids) {
        // Gone already if its parent was selected and deleted first.
        if (!book.tasks({ projectId: project.id }).some((t) => t.id === id)) continue;
        if (body.do === "delete") book.deleteTask(YOU, id);
        else if (body.do === "done" || body.do === "open") book.setState(YOU, id, body.do);
      }
      return project.id;
    });
    res.redirect(303, `/p/${to}`);
  });

  /** After a conflict the form keeps your words and takes the newer version number. */
  const stale = (err: Conflict): string =>
    `Not saved: ${err.message}. Your version is below; save again to replace theirs. The old text stays in the history.`;

  router.get("/t/:id", async (req, res) => {
    const book = await store.view();
    const task = book.task(idOf(req));
    page(res, view.taskPage({
      task,
      project: book.project(task.projectId),
      parent: task.parentId === null ? null : book.task(task.parentId),
      subtasks: book.subtasks(task.id),
      dependsOn: task.dependsOn.map((id) => book.task(id)),
      dependents: book.dependents(task.id),
      runs: book.runs({ taskId: task.id }),
      canRun: book.project(task.projectId).vcs === "git" && book.machinesFor(task.projectId).length > 0,
      notes: book.notes({ taskId: task.id }),
      history: named(book, await store.events({ taskId: task.id }, PAGE)),
      names: names(book),
    }));
  });
  router.get("/t/:id/edit", async (req, res) => {
    const book = await store.view();
    page(res, view.taskForm(book.task(idOf(req)), book.machines()));
  });
  router.post("/t/:id/edit", async (req, res) => {
    const f = form(req);
    const id = idOf(req);
    try {
      await store.change((book) => book.updateTask(YOU, id, taskInput(f), Number(f.version)));
      res.redirect(303, `/t/${id}`);
    } catch (err) {
      if (!(err instanceof RuleError || err instanceof NotFound)) throw err;
      const book = await store.view();
      const error = err instanceof Conflict ? stale(err) : err.message;
      page(res, view.taskForm(book.task(id), book.machines(), f, error), 409);
    }
  });
  router.post("/t/:id/state", async (req, res) => {
    const id = idOf(req);
    await store.change((book) => book.setState(YOU, id, form(req).to ?? ""));
    res.redirect(303, `/t/${id}`);
  });
  router.post("/t/:id/answer", async (req, res) => {
    const id = idOf(req);
    await store.change((book) => book.answer(YOU, id, form(req).body ?? ""));
    res.redirect(303, `/t/${id}`);
  });
  router.post("/t/:id/notes", async (req, res) => {
    const id = idOf(req);
    const note = await store.change((book) => book.createNote(YOU, { taskId: id, body: form(req).body ?? "" }));
    res.redirect(303, `/t/${id}#note-${note.id}`);
  });
  router.post("/t/:id/delete", async (req, res) => {
    const book = await store.view();
    const task = book.task(idOf(req));
    await store.change((book) => book.deleteTask(YOU, task.id));
    res.redirect(303, `/p/${task.projectId}`);
  });

  // ------------------------------------------------------- unattended runs

  /** Your passkeys' public halves, kept so that workers can be given them too. */
  const passkeys = async (req: Request) => {
    const found = await signin.publicKeys(req);
    await store.view().then((book) => {
      const draft = book.draft();
      draft.setPasskeys(found);
      return draft.touched.size ? store.change((b) => b.setPasskeys(found)) : undefined;
    });
    return found;
  };
  /** For the page's script, which wants reasons rather than pages. */
  const json = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response): Promise<void> => {
    try {
      res.json(await fn(req));
    } catch (err) {
      if (!(err instanceof RuleError || err instanceof NotFound || err instanceof SignInUnavailable)) throw err;
      res.status(err instanceof SignInUnavailable ? 503 : 400)
        .json({ error: err instanceof SignInUnavailable ? "The sign-in app is not answering. Try again in a moment." : `${capital(err.message)}.` });
    }
  };
  const capital = (s: string): string => s[0]!.toUpperCase() + s.slice(1);
  const toSign = async (req: Request, order: object) => {
    const text = JSON.stringify(order);
    if (Buffer.byteLength(text) > 300_000) throw new RuleError("that is too much text for one run; shorten the task or its notes");
    const { domain, keys } = await passkeys(req);
    return { order: text, challenge: challengeFor(text), domain, keys: keys.map((k) => k.id) };
  };

  router.get("/t/:id/release", async (req, res) => {
    const book = await store.view();
    const task = book.task(idOf(req));
    const machines = book.machinesFor(task.projectId).filter((m) => task.machineId === null || m.id === task.machineId);
    if (!machines[0]) throw new RuleError("link this project on a machine first");
    const order = book.draftRelease(task.id, { run: "", server: origin, machineId: machines[0].id, instruction: "", model: "default" });
    page(res, view.releasePage({ order, machines }));
  });
  router.post("/t/:id/release", json(async (req) => {
    const f = form(req);
    const book = await store.view();
    return toSign(req, book.draftRelease(idOf(req), {
      run: randomUUID(), server: origin, machineId: f.machineId ?? "", instruction: f.instruction ?? "", model: f.model ?? "",
    }));
  }));
  router.get("/r/:id", async (req, res) => {
    const book = await store.view();
    const run = book.run(String(req.params.id));
    page(res, view.runPage({
      run, order: JSON.parse(run.order) as ReleaseOrder, machine: book.machine(run.machineId),
    }));
  });
  router.post("/r/:id/answer", json(async (req) => {
    const { allow, message } = (req.body ?? {}) as Record<string, unknown>;
    const book = await store.view();
    return toSign(req, book.draftAnswer(String(req.params.id), {
      server: origin, allow: [allow ?? []].flat().map(String), message: String(message ?? ""),
    }));
  }));
  router.post("/r/:id/stop", async (req, res) => {
    const id = String(req.params.id);
    await store.change((book) => book.stopRun(id));
    res.redirect(303, `/r/${id}`);
  });
  /** Both kinds of signed order arrive here. */
  router.post("/runs", express.json({ limit: "500kb" }), json(async (req) => {
    const { order, proof } = (req.body ?? {}) as { order?: unknown; proof?: Proof };
    if (typeof order !== "string" || typeof proof !== "object") throw new RuleError("nothing was signed");
    const trusted = await passkeys(req);
    try {
      checkSigned(order, proof, trusted, origin);
    } catch (err) {
      throw new RuleError((err as Error).message);
    }
    const signed = { order, proof: JSON.stringify({
      id: proof.id, clientDataJSON: proof.clientDataJSON, authenticatorData: proof.authenticatorData, signature: proof.signature,
    }) };
    const said = JSON.parse(order) as ReleaseOrder | AnswerOrder;
    if (said.server !== origin) throw new RuleError("that was signed for another address");
    const run = await store.change((book) => (said.kind === "release" ? book.release(said, signed) : book.answerRun(said, signed)));
    return { next: `/r/${run.id}` };
  }));

  router.get("/p/:id/notes/new", async (req, res) =>
    page(res, view.noteForm({ project: projectOf(await store.view(), req) })));
  router.post("/p/:id/notes/new", async (req, res) => {
    const book = await store.view();
    const f = form(req);
    const project = projectOf(book, req);
    try {
      const note = await store.change((book) => book.createNote(YOU, { projectId: project.id, title: f.title, body: f.body ?? "" }));
      res.redirect(303, `/n/${note.id}`);
    } catch (err) {
      if (!(err instanceof RuleError)) throw err;
      page(res, view.noteForm({ project, values: f, error: err.message }), 400);
    }
  });
  router.get("/n/:id", async (req, res) => {
    const book = await store.view();
    const note = book.note(idOf(req));
    page(res, view.notePage(note, book.project(note.projectId), named(book, await store.events({ noteId: note.id }, PAGE)), names(book)));
  });
  router.get("/n/:id/edit", async (req, res) => {
    const book = await store.view();
    const note = book.note(idOf(req));
    page(res, view.noteForm({ note, project: book.project(note.projectId) }));
  });
  router.post("/n/:id/edit", async (req, res) => {
    const f = form(req);
    const id = idOf(req);
    try {
      await store.change((book) => book.updateNote(YOU, id, { title: f.title ?? "", body: f.body ?? "" }, Number(f.version)));
      res.redirect(303, `/n/${id}`);
    } catch (err) {
      if (!(err instanceof RuleError)) throw err;
      const book = await store.view();
      const note = book.note(id);
      const error = err instanceof Conflict ? stale(err) : err.message;
      page(res, view.noteForm({ note, project: book.project(note.projectId), values: f, error }), 409);
    }
  });
  router.post("/n/:id/delete", async (req, res) => {
    const book = await store.view();
    const note = book.note(idOf(req));
    await store.change((book) => book.deleteNote(YOU, note.id));
    res.redirect(303, note.taskId === null ? `/p/${note.projectId}` : `/t/${note.taskId}`);
  });

  router.get("/search", async (req, res) => {
    const book = await store.view();
    const q = String(req.query.q ?? "").slice(0, 200);
    page(res, view.searchPage(q, book.search(q), names(book)));
  });
  router.get("/activity", async (req, res) => {
    const book = await store.view();
    const project = typeof req.query.project === "string" ? book.project(req.query.project) : null;
    const before = Number(req.query.before) || undefined;
    const events = await store.events({ projectId: project?.id, before }, PAGE);
    const older = events.length < PAGE ? null
      : `/activity?${project ? `project=${project.id}&` : ""}before=${events.at(-1)!.id}`;
    page(res, view.activityPage(named(book, events), names(book), project, older));
  });
  router.get("/trash", async (_req, res) => {
    const book = await store.view();
    page(res, view.trashPage(book.trash(), names(book), TRASH_DAYS));
  });
  router.post("/trash/task/:id/restore", async (req, res) => {
    res.redirect(303, `/t/${(await store.change((book) => book.restoreTask(YOU, idOf(req)))).id}`);
  });
  router.post("/trash/note/:id/restore", async (req, res) => {
    res.redirect(303, `/n/${(await store.change((book) => book.restoreNote(YOU, idOf(req)))).id}`);
  });

  // ---------------------------------------------------------------- settings

  const settings = async (res: Response, pairing?: { name: string; code: string }): Promise<void> => {
    const book = await store.view();
    page(res, view.settingsPage({
      authUrl,
      machines: book.machines(),
      accounts: book.accounts(),
      archived: book.projects(true),
      base: publicUrl,
      notifyUrl: book.settings().notifyUrl,
      pairing,
    }));
  };
  router.get("/settings", async (req, res) => {
    // So that a worker has them to ask about. The page is still useful without.
    await passkeys(req).catch((err) => console.error("[passkeys]", (err as Error).message));
    await settings(res);
  });
  router.post("/settings/notify", async (req, res) => {
    const url = form(req).notifyUrl ?? "";
    await store.change((book) => book.setNotifyUrl(url));
    const sent = await notify((await store.view()).settings().notifyUrl, { title: "Baton can reach you", body: "This is a test.", link: publicUrl });
    if (url && !sent) throw new RuleError("saved, but the test message could not be sent; check the address");
    res.redirect(303, "/settings");
  });
  router.post("/settings/machines", async (req, res) => {
    const name = form(req).name ?? "";
    // Shown in this response only, never stored readable or put in a URL.
    await settings(res, { name, code: await store.createPairingCode(name) });
  });
  const change = (path: string, fn: (f: Form) => Promise<unknown>): void => {
    router.post(path, async (req, res) => {
      await fn(form(req));
      res.redirect(303, "/settings");
    });
  };
  change("/settings/machines/remove", (f) => store.change((book) => book.removeMachine(f.id ?? "")));
  change("/settings/accounts", (f) => store.change((book) => book.createAccount(f.name ?? "")));
  change("/settings/accounts/remove", (f) => store.change((book) => book.deleteAccount(f.id ?? "")));

  router.use((_req, res) => page(res, view.messagePage("Not found", "There is nothing at that address."), 404));
  router.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const back = safeNext(
      req.headers.referer?.startsWith(`${origin}/`) ? req.headers.referer.slice(origin.length) : "/");
    if (err instanceof NotFound) return page(res, view.messagePage("Not found", `Sorry, ${err.message}.`), 404);
    if (err instanceof RuleError) return page(res, view.messagePage("That did not work", `${err.message}.`, back), 400);
    const status = (err as { status?: number } | null)?.status;
    if (status && status < 500) return page(res, view.messagePage("That did not work", "The request was not understood.", back), status);
    console.error("[web]", err);
    if (err instanceof SignInUnavailable) {
      return page(res, view.messagePage("Cannot sign you in", "The sign-in app is not answering. Try again in a moment.", back), 503);
    }
    page(res, view.messagePage("Something broke", "The error is in the server's log.", back), 500);
  });
  return router;
}
