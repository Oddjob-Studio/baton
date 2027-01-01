import { createHash, randomBytes, randomInt } from "node:crypto";

export const sha256 = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

export const secret = (): string => randomBytes(32).toString("base64url");

/** No 0/O or 1/I/L: these codes get read off one screen and typed into another. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const shortCode = (length: number): string =>
  Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

/** An id from a name, or "" when the name has no letters or digits. */
export const slug = (s: string): string =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
