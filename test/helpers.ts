import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Notebook } from "../src/core/notebook.ts";
import { openDb } from "../src/db.ts";
import { buildApp } from "../src/server.ts";

const sha = (b: string | Buffer): Buffer => createHash("sha256").update(b).digest();

/** A passkey in software. It signs the way a phone would. */
export class FakePasskey {
  #keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  id = randomBytes(16).toString("base64url");
  name = "Phone";
  get shared() {
    return { id: this.id, name: this.name, jwk: this.#keys.publicKey.export({ format: "jwk" }) as Record<string, string> };
  }
  sign(text: string, origin: string, opts: { domain?: string; flags?: number; type?: string } = {}) {
    const auth = Buffer.concat([sha(opts.domain ?? "localhost"), Buffer.from([opts.flags ?? 0x05]), Buffer.alloc(4)]);
    const client = Buffer.from(JSON.stringify({ type: opts.type ?? "webauthn.get", challenge: sha(text).toString("base64url"), origin, crossOrigin: false }));
    const signature = createSign("sha256").update(Buffer.concat([auth, sha(client)])).sign(this.#keys.privateKey);
    return {
      id: this.id, clientDataJSON: client.toString("base64url"),
      authenticatorData: auth.toString("base64url"), signature: signature.toString("base64url"),
    };
  }
}

/** An empty database of its own. Never the real one: only the emulator will do. */
export function testDb() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("run the tests with npm test, which starts the emulator");
  return openDb(`demo-${randomBytes(6).toString("hex")}`);
}

export async function start() {
  const passkey = new FakePasskey();
  const tokens = new Map<string, { resource: string; client: string }>();
  const authServer = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { token, resource } = JSON.parse(body || "{}") as Record<string, string>;
    const held = tokens.get(token ?? "");
    if (req.url === "/signout") tokens.delete(token ?? "");
    const active = held !== undefined && held.resource === resource;
    res.setHeader("content-type", "application/json");
    if (req.url === "/keys") {
      res.statusCode = active && resource === url ? 200 : 403;
      return void res.end(JSON.stringify({ domain: "localhost", keys: [passkey.shared] }));
    }
    res.end(JSON.stringify(active ? { active, clientId: "id", client: held.client } : { active }));
  });
  await new Promise<void>((r) => authServer.listen(0, "127.0.0.1", r));
  const authUrl = `http://localhost:${(authServer.address() as AddressInfo).port}`;
  let handler: ReturnType<typeof buildApp>["app"];
  const server: Server = createServer((req, res) => handler(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  const db = testDb();
  const built = buildApp(db, url, authUrl);
  handler = built.app;

  /** A browser with one cookie jar. */
  const browser = (cookie = "") => {
    const send = async (path: string, init: RequestInit = {}): Promise<Response> => {
      const res = await fetch(url + path, {
        redirect: "manual", ...init,
        headers: { origin: url, ...(cookie ? { cookie } : {}), ...(init.headers as object) },
      });
      const set = res.headers.getSetCookie()[0];
      if (set) cookie = set.split(";")[0]!.endsWith("=") ? "" : set.split(";")[0]!;
      return res;
    };
    return {
      send,
      get: (path: string) => send(path),
      form: (path: string, fields: Record<string, string> | [string, string][]) =>
        send(path, { method: "POST", body: new URLSearchParams(fields) }),
      json: async (path: string, body: unknown) => {
        const res = await send(path, {
          method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
        });
        return { status: res.status, body: (await res.json()) as any };
      },
      cookie: () => cookie,
    };
  };
  type Browser = ReturnType<typeof browser>;

  /** Stands in for the sign-in app, which has its own tests: it vouches for these tokens. */
  const vouch = (resource: string, client: string): string => {
    const token = randomBytes(32).toString("base64url");
    tokens.set(token, { resource, client });
    return token;
  };
  const signedIn = async (): Promise<Browser> => browser(`baton=${vouch(url, "Baton")}`);
  const claudeApp = (): string => vouch(`${url}/mcp`, "Claude");
  const claude = async (token: string, project?: string) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}`, ...(project ? { "x-baton-project": project } : {}) } },
    }));
    const call = async (name: string, args: object = {}): Promise<string> => {
      const r = (await client.callTool({ name, arguments: args as Record<string, unknown> })) as any;
      return (r.isError ? "ERROR: " : "") + r.content[0].text;
    };
    return { client, call };
  };
  const machine = async (name: string) =>
    built.store.redeemPairingCode(await built.store.createPairingCode(name), "darwin");
  const change = <T>(fn: (book: Notebook) => T): Promise<T> => built.store.change(fn);
  const stop = async (): Promise<void> => {
    authServer.closeAllConnections();
    authServer.close();
    server.closeAllConnections();
    server.close();
    await db.terminate();
  };
  return { ...built, db, passkey, url, authUrl, browser, signedIn, claudeApp, claude, machine, change, view: () => built.store.view(), stop };
}
