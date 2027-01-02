import type { Firestore } from "@google-cloud/firestore";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { deleteAll, Store } from "./core/store.ts";
import { NotFound, RuleError, type Ask, type Machine } from "./core/types.ts";
import { batonPackage } from "./machine/package.ts";
import { createMcpHandler, linkedProject, type Caller } from "./mcp/server.ts";
import { notify, runMessage } from "./notify.ts";
import { createSignIn } from "./signin.ts";
import { webRouter } from "./web/app.ts";

const bearer = (req: Request): string =>
  /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";

/**
 * One process, three doors onto the same store: /mcp for Claude, /api for the
 * baton command on your machines, and everything else for you in a browser.
 * The website and the Claude apps are let in by the sign-in app, and machines by
 * their own token. No credential opens more than one: nothing Claude or a
 * machine holds can sign in to the website.
 */
export function buildApp(
  db: Firestore,
  publicUrl: string,
  authUrl: string,
): { app: Express; store: Store; sweep: () => Promise<void> } {
  const store = new Store(db);
  const signin = createSignIn({ authUrl, id: "baton", name: "Baton", url: publicUrl });
  const mcp = createMcpHandler(store, publicUrl);

  const app = express();
  app.disable("x-powered-by");
  // The rate limiters key on the caller's address. App Hosting passes on
  // "<whatever the caller claimed>, <caller>, <load balancer>, <front end>", and
  // the last changes with every request, so the caller is the third from the end.
  app.set("trust proxy", 3);

  // Not /healthz: Google's front end keeps that path for itself.
  app.get("/health", (_req, res) => void res.json({ ok: true }));

  /** Everything checks expiry for itself; this only clears out what has run out. */
  const sweep = async (): Promise<void> => {
    const now = new Date().toISOString();
    await deleteAll(db, db.collection("pairing").where("expiresAt", "<", now));
    await store.emptyOldTrash();
  };
  // No timer, since the server is stopped whenever nobody is using it.
  let swept = 0;
  app.use((_req, _res, next) => {
    if (Date.now() - swept > 6 * 60 * 60 * 1000) {
      swept = Date.now();
      sweep().catch((err) => console.error("[sweep]", err));
    }
    next();
  });

  // --------------------------------------------------------------------- mcp

  async function identify(req: Request): Promise<Caller | null> {
    const token = bearer(req);
    if (!token) return null;
    const projectId = linkedProject(await store.view(), req.headers["x-baton-project"]);
    const machine = await store.authMachine(token);
    if (machine) {
      return { actor: { kind: "claude", label: machine.name }, machineId: machine.id, projectId };
    }
    const app = await signin.claude(token);
    return app && { actor: { kind: "claude", label: app.client }, machineId: null, projectId };
  }

  app.all("/mcp", async (req, res, next) => {
    // A GET would hold a connection open for messages we never send, and an
    // open connection is what Google bills for.
    if (req.method !== "POST") return void res.status(405).set("allow", "POST").json({ error: "POST only" });
    const caller = await identify(req);
    if (!caller) return signin.refuse(res);
    // Parsed only once we know who it is, so strangers cannot make us read megabytes.
    express.json({ limit: "4mb" })(req, res, (err?: unknown) => {
      if (err) return next(err);
      mcp(req, res, caller).catch(next);
    });
  });

  // ------------------------------------------------- the baton command's API

  const api = express.Router();
  const [small, large] = [express.json({ limit: "16kb" }), express.json({ limit: "400kb" })];
  api.use((req, res, next) => (req.path.startsWith("/worker/") ? large : small)(req, res, next));
  api.post(
    "/pair",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 20,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many attempts. Wait a few minutes and try again." },
    }),
    async (req, res) => {
      const { code, platform } = (req.body ?? {}) as Record<string, unknown>;
      const { machine, token } = await store.redeemPairingCode(
        String(code ?? ""), typeof platform === "string" ? platform : null,
      );
      res.json({ machine: machine.name, token });
    },
  );
  const machineOf = async (req: Request): Promise<Machine> => {
    const machine = await store.authMachine(bearer(req));
    if (!machine) throw new Unauthorized();
    return machine;
  };
  api.get("/projects", async (req, res) => {
    const { id, name } = await machineOf(req);
    const book = await store.view();
    const linked = (p: string): boolean => book.machinesFor(p).some((m) => m.id === id);
    res.json({
      id,
      machine: name,
      projects: book.projects().map((p) => ({ id: p.id, name: p.name, linked: linked(p.id) })),
    });
  });
  api.post("/projects", async (req, res) => {
    const machine = await machineOf(req);
    const got = (req.body ?? {}) as Record<string, unknown>;
    res.json(await store.change((book) => {
      const project = book.createProject(
        { kind: "claude", label: machine.name },
        { name: String(got.name ?? ""), kind: "code", vcs: typeof got.vcs === "string" ? got.vcs : undefined },
      );
      return { id: project.id, name: project.name };
    }));
  });
  api.post("/links", async (req, res) => {
    const machine = await machineOf(req);
    const wanted = String((req.body as Record<string, unknown> | undefined)?.project ?? "");
    res.json(await store.change((book) => {
      const project = book.project(wanted);
      if (project.archivedAt) throw new RuleError(`${project.name} is archived`);
      book.linkMachine(project.id, machine.id);
      return { id: project.id, name: project.name };
    }));
  });
  api.delete("/links/:project", async (req, res) => {
    const machine = await machineOf(req);
    await store.change((book) => book.unlinkMachine(book.project(req.params.project).id, machine.id));
    res.json({ ok: true });
  });

  // ---- for the worker. What it is handed it still checks for your signature.

  /** Public halves only. A worker shows them to you once, then trusts no others. */
  api.get("/passkeys", async (req, res) => {
    await machineOf(req);
    const { passkeys } = (await store.view()).settings();
    if (!passkeys) throw new RuleError("open Settings on the website once, so it can fetch your passkeys");
    res.json(passkeys);
  });
  api.post("/worker/next", async (req, res) => {
    const { id } = await machineOf(req);
    // Looking costs one read; only writing if there is something keeps idling cheap.
    const look = (await store.view()).draft();
    const waiting = look.loseRuns(id).length > 0 || look.nextRun(id) !== null;
    const { lost, run, notifyUrl } = waiting
      ? await store.change((book) => ({ lost: book.loseRuns(id), run: book.nextRun(id), notifyUrl: book.settings().notifyUrl }))
      : { lost: [], run: null, notifyUrl: "" };
    for (const r of lost) await notify(notifyUrl, runMessage(r, publicUrl));
    res.json({ run: run && { id: run.id, order: run.order, proof: run.proof, answer: run.answer, answerProof: run.answerProof } });
  });
  api.post("/worker/runs/:id/beat", async (req, res) => {
    const { id } = await machineOf(req);
    const running = (await store.view()).runFor(req.params.id, id).state === "running";
    if (running) await store.change((book) => book.beat(req.params.id));
    res.json({ stop: !running });
  });
  api.post("/worker/runs/:id/report", async (req, res) => {
    const { id } = await machineOf(req);
    const got = (req.body ?? {}) as Record<string, unknown>;
    const line = (v: unknown, max: number): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);
    const asks = (Array.isArray(got.asks) ? got.asks : []).slice(0, 50).map((a: Record<string, unknown>): Ask => ({
      id: String(a.id).slice(0, 80), tool: String(a.tool).slice(0, 200), input: String(a.input).slice(0, 20_000),
    }));
    const { run, notifyUrl } = await store.change((book) => {
      book.runFor(req.params.id, id);
      return {
        run: book.reportRun(req.params.id, {
          state: String(got.state), report: line(got.report, 200_000) ?? "", asks,
          question: line(got.question, 20_000), branch: line(got.branch, 200), commit: line(got.commit, 64),
        }),
        notifyUrl: book.settings().notifyUrl,
      };
    });
    // Before replying, because the server may be paused as soon as it has.
    if (run) await notify(notifyUrl, runMessage(run, publicUrl));
    res.json({ ok: run !== null });
  });

  api.use((_req, res) => void res.status(404).json({ error: "no such route" }));
  api.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof Unauthorized) return void res.status(401).json({ error: "this machine is not set up" });
    if (err instanceof NotFound) return void res.status(404).json({ error: err.message });
    if (err instanceof RuleError) return void res.status(400).json({ error: err.message });
    const status = (err as { status?: number } | null)?.status;
    if (status && status < 500) return void res.status(status).json({ error: "bad request" });
    console.error("[api]", err);
    res.status(500).json({ error: "internal error" });
  });
  app.use("/api", api);

  // Open to anyone, like the rest of the source: it holds no secrets, and npm
  // has no way to sign in. no-cache, so installing again always gets this version.
  app.get("/baton.tgz", (_req, res) => void res.set("cache-control", "no-cache").type("application/gzip").send(batonPackage()));

  app.use(webRouter({ store, signin, publicUrl, authUrl }));

  return { app, store, sweep };
}

class Unauthorized extends Error {}
