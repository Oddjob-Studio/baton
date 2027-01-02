import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const read = (path: string): string => readFileSync(join(import.meta.dirname, path), "utf8");

/** One file in a tar archive: a 512-byte header, then the text padded to 512. */
function entry(name: string, text: string): Buffer {
  const body = Buffer.from(text);
  const header = Buffer.alloc(512);
  const octal = (value: number, at: number, length: number): void =>
    void header.write(value.toString(8).padStart(length - 1, "0"), at);
  header.write(name, 0);
  octal(0o755, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(body.length, 124, 12);
  octal(0, 136, 12);
  header.write("0", 156);
  header.write("ustar\u000000", 257);
  // The checksum is worked out as though its own field were spaces.
  header.fill(" ", 148, 156);
  octal(header.reduce((sum, byte) => sum + byte, 0), 148, 7);
  header[154] = 0;
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

let built: Buffer | undefined;

/**
 * The baton command as a package npm can install straight from this server's
 * address. Nothing to publish, and it always matches the server it talks to.
 */
export function batonPackage(): Buffer {
  if (built) return built;
  const { version } = JSON.parse(read("../../package.json")) as { version: string };
  built = gzipSync(Buffer.concat([
    entry("package/package.json", JSON.stringify({
      // Scoped, because plain "baton" on npm is somebody else's.
      name: "@oddjob-studio/baton",
      version,
      description: "Connects this machine to your Baton notebook",
      type: "module",
      bin: { baton: "baton.js" },
      engines: { node: ">=20" },
    }, null, 2)),
    entry("package/baton.js", read("cli.js")),
    entry("package/worker.js", read("worker.js")),
    entry("package/signed.js", read("signed.js")),
    Buffer.alloc(1024),
  ]));
  return built;
}
