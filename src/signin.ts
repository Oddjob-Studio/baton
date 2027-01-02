import { createHash, randomBytes } from "node:crypto";
import express, { type Request, type RequestHandler, type Response, type Router } from "express";

/**
 * Lets a tool use the shared sign-in app, for people and for Claude. Copy this
 * file into the tool as it is; the original lives in the sign-in app, in kit/.
 *
 *   const signin = createSignIn({ authUrl, id: "baton", name: "Baton", url: publicUrl });
 *   app.use(signin.routes);              // sign-in, sign-out and Claude's discovery
 *   app.use(signin.required);            // everything below needs you signed in
 *   const who = await signin.claude(token);  // in /mcp; if null, signin.refuse(res)
 */

/** The sign-in app could not be asked, which is not the same as it saying no. */
export class SignInUnavailable extends Error {
  readonly status = 503;
}

/** How long an answer is reused. Signing out or disconnecting elsewhere takes this long to reach a tool. */
const REMEMBER_MS = 60_000;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const secret = (): string => randomBytes(32).toString("base64url");

/** Only ever a path on this site, so a crafted link cannot bounce you elsewhere. */
export function safeNext(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  try {
    const url = new URL(value, "http://here.invalid");
    return url.origin === "http://here.invalid" ? url.pathname + url.search : "/";
  } catch {
    return "/";
  }
}

/** What is needed to ask for a signature from your passkeys, and to check one. */
export interface PublicKeys {
  domain: string;
  keys: { id: string; name: string; jwk: Record<string, string> }[];
}

export interface SignIn {
  routes: Router;
  /** Sends anyone who is not signed in off to do so, and brings them back. */
  required: RequestHandler;
  signedIn(req: Request): Promise<boolean>;
  /** The public halves of your passkeys. Only works while you are signed in. */
  publicKeys(req: Request): Promise<PublicKeys>;
  /** Who a token sent to /mcp belongs to, or null if it does not open this tool. */
  claude(token: string): Promise<{ clientId: string; client: string } | null>;
  /** The reply that makes Claude start signing in. */
  refuse(res: Response): void;
}

export function createSignIn(opts: { authUrl: string; id: string; name: string; url: string }): SignIn {
  const auth = new URL(opts.authUrl).origin;
  const here = new URL(opts.url).origin;
  const secure = here.startsWith("https:");
  // __Host- makes the browser insist on HTTPS and this exact host, so no other
  // subdomain can read or plant these. It does not work on plain-http localhost.
  const prefix = secure ? "__Host-" : "";
  const SESSION = `${prefix}${opts.id}`;
  const TRIP = `${prefix}${opts.id}-trip`;
  const callback = `${here}/auth/callback`;

  const cookie = (req: Request, name: string): string => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [key, value] = part.trim().split("=", 2);
      if (key === name) return value ?? "";
    }
    return "";
  };
  const setCookie = (res: Response, name: string, value: string, maxAge: number): void =>
    void res.cookie(name, value, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge });

  const ask = async (path: string, init: RequestInit): Promise<globalThis.Response> => {
    try {
      const res = await fetch(auth + path, { ...init, method: "POST", signal: AbortSignal.timeout(20_000) });
      if (res.status >= 500 || res.status === 429) throw new Error(`it answered ${res.status}`);
      return res;
    } catch (err) {
      throw new SignInUnavailable(`the sign-in app at ${auth} could not be reached: ${(err as Error).message}`);
    }
  };
  const tell = (path: string, body: object): Promise<globalThis.Response> =>
    ask(path, { headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  type Answer = { active: boolean; clientId?: string; client?: string };
  const known = new Map<string, { answer: Answer; until: number }>();
  /** `resource` is which door the token is being used at; a token for another is refused. */
  async function check(token: string, resource: string): Promise<Answer> {
    // Everything we could have been given is 43 characters, so skip the rest.
    if (!/^[\w-]{43}$/.test(token)) return { active: false };
    const key = createHash("sha256").update(`${resource} ${token}`).digest("hex");
    const held = known.get(key);
    if (held && held.until > Date.now()) return held.answer;
    known.delete(key);
    const res = await tell("/introspect", { token, resource });
    if (!res.ok) throw new SignInUnavailable(`the sign-in app at ${auth} answered ${res.status}`);
    const answer = (await res.json()) as Answer;
    // Only a yes is worth keeping, and a stranger cannot fill this up with those.
    if (answer.active === true) {
      for (const [k, v] of known) if (v.until <= Date.now()) known.delete(k);
      known.set(key, { answer, until: Date.now() + REMEMBER_MS });
    }
    return answer;
  }

  const signedIn = async (req: Request): Promise<boolean> => (await check(cookie(req, SESSION), here)).active === true;

  const routes = express.Router();

  routes.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) => {
    res.set("access-control-allow-origin", "*").json({
      resource: `${here}/mcp`, authorization_servers: [`${auth}/`], resource_name: opts.name,
    });
  });

  routes.get("/login", async (req, res) => {
    const next = safeNext(req.query.next);
    if (await signedIn(req)) return res.redirect(303, next);
    const state = secret();
    const verifier = secret();
    // Kept in the browser that set out, so nobody can finish a sign-in they did not start.
    setCookie(res, TRIP, [state, verifier, Buffer.from(next).toString("base64url")].join("."), 15 * 60 * 1000);
    const query = new URLSearchParams({
      response_type: "code", client_id: opts.id, redirect_uri: callback, state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    });
    res.redirect(303, `${auth}/authorize?${query}`);
  });

  routes.get("/auth/callback", async (req, res) => {
    const [state, verifier, next] = cookie(req, TRIP).split(".");
    const again = (): void =>
      void res.status(400).type("html").send('<!doctype html><title>Not signed in</title><p>That sign-in did not finish. <a href="/login">Try again</a></p>');
    if (!state || !verifier || req.query.state !== state || typeof req.query.code !== "string") return again();
    setCookie(res, TRIP, "", 0);
    const traded = await ask("/token", { body: new URLSearchParams({
      grant_type: "authorization_code", code: req.query.code, client_id: opts.id, redirect_uri: callback, code_verifier: verifier,
    }) });
    if (!traded.ok) return again();
    const { access_token } = (await traded.json()) as { access_token: string };
    setCookie(res, SESSION, access_token, SESSION_MS);
    res.redirect(303, safeNext(Buffer.from(next ?? "", "base64url").toString()));
  });

  routes.post("/logout", async (req, res) => {
    if (req.headers.origin !== here) return void res.status(403).send("That request did not come from this site.");
    const token = cookie(req, SESSION);
    known.clear();
    if (token) await tell("/signout", { token });
    setCookie(res, SESSION, "", 0);
    res.redirect(303, "/login");
  });

  return {
    routes,
    signedIn,
    publicKeys: async (req) => {
      const res = await tell("/keys", { token: cookie(req, SESSION), resource: here });
      if (!res.ok) throw new SignInUnavailable(`the sign-in app at ${auth} did not share your passkeys: ${res.status}`);
      return (await res.json()) as PublicKeys;
    },
    required: async (req, res, next) => {
      if (await signedIn(req)) return next();
      res.redirect(303, `/login?next=${encodeURIComponent(req.method === "GET" ? req.originalUrl : "/")}`);
    },
    claude: async (token) => {
      const { active, clientId, client } = await check(token, `${here}/mcp`);
      return active === true && clientId ? { clientId, client: client ?? "an unnamed app" } : null;
    },
    refuse: (res) => {
      res.set("www-authenticate", `Bearer resource_metadata="${here}/.well-known/oauth-protected-resource/mcp"`);
      res.status(401).json({ error: "sign in to continue" });
    },
  };
}
