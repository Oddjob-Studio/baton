import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * Checking that you signed something with your passkey. The website uses this,
 * and so does the worker, which takes nobody's word for it.
 *
 * What gets signed is a piece of text. Its hash is the challenge your passkey
 * answers, so a proof for one text is worth nothing for another.
 */

/** @typedef {{ id: string, name: string, jwk: Record<string, string> }} PublicKey */
/** @typedef {{ id: string, clientDataJSON: string, authenticatorData: string, signature: string }} Proof */

/** @param {string | Buffer} value */
const sha = (value) => createHash("sha256").update(value).digest();
/** @param {unknown} value */
const bytes = (value) => Buffer.from(String(value), "base64url");

/** @param {string} text */
export const challengeFor = (text) => sha(text).toString("base64url");

/** Short enough to compare by eye. @param {PublicKey} key */
export const fingerprint = (key) =>
  /** @type {string[]} */ (sha(JSON.stringify(Object.entries(key.jwk).sort())).toString("hex").slice(0, 16).match(/.{4}/g)).join(" ");

/**
 * Throws unless one of these passkeys signed exactly this text, on this site,
 * after checking it was you.
 *
 * @param {string} text
 * @param {Proof} proof
 * @param {{ domain: string, keys: PublicKey[] }} trusted
 * @param {string} origin
 */
export function checkSigned(text, proof, trusted, origin) {
  const key = trusted.keys.find((k) => k.id === proof?.id);
  if (!key) throw new Error("it was signed with a passkey that is not trusted here");
  const client = bytes(proof.clientDataJSON);
  const said = JSON.parse(client.toString("utf8"));
  if (said.type !== "webauthn.get") throw new Error("that is not a signature");
  if (said.challenge !== challengeFor(text)) throw new Error("the signature is for something else");
  if (said.origin !== origin || said.crossOrigin === true) throw new Error("it was signed on another site");

  const auth = bytes(proof.authenticatorData);
  if (auth.length < 37 || !auth.subarray(0, 32).equals(sha(trusted.domain))) throw new Error("the signature is for another domain");
  const PRESENT = 0x01, VERIFIED = 0x04;
  const flags = /** @type {number} */ (auth[32]);
  if (!(flags & PRESENT) || !(flags & VERIFIED)) throw new Error("the device did not check that it was you");

  const publicKey = createPublicKey({ key: key.jwk, format: "jwk" });
  // Ed25519 does its own hashing; the others want to be told.
  const ok = verify(key.jwk.kty === "OKP" ? null : "sha256", Buffer.concat([auth, sha(client)]), publicKey, bytes(proof.signature));
  if (!ok) throw new Error("the signature is wrong");
}
