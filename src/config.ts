function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got ${raw}`);
  return n;
}

// Google's servers say which port to use in PORT.
const port = num("PORT", 8787);

export const config = {
  port,
  /** Loopback unless told otherwise; apphosting.yaml sets 0.0.0.0. */
  host: process.env.BATON_HOST ?? "127.0.0.1",
  /** The origin people type. The sign-in app lists it too. */
  publicUrl: (process.env.BATON_PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, ""),
  /** Where you sign in; see the sign-in app's own README. */
  authUrl: (process.env.BATON_AUTH_URL || "http://localhost:8788").replace(/\/+$/, ""),
} as const;
