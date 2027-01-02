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

/** What is in the npm package, by file name. */
export function packageFiles(): Record<string, string> {
  const { version } = JSON.parse(read("../../package.json")) as { version: string };
  return {
    "package.json": JSON.stringify({
      // Scoped, because plain "baton" on npm is somebody else's.
      name: "@oddjobs/baton",
      version,
      description: "Connects this machine to your Baton notebook, and runs the tasks you release",
      type: "module",
      bin: { baton: "baton.js" },
      engines: { node: ">=20" },
      // npm checks this against the repository that publishes.
      repository: { type: "git", url: "git+https://github.com/Oddjob-Studio/baton.git" },
    }, null, 2),
    "README.md": "# baton\n\nThe command for machines that use a [Baton](https://github.com/Oddjob-Studio/baton) notebook. " +
      "It connects the machine, links folders to projects, and runs the tasks you release.\n\n" +
      "```bash\nnpm install -g @oddjobs/baton\n```\n\nRun `baton` to see what it can do.\n",
    "baton.js": read("cli.js"),
    "worker.js": read("worker.js"),
    "signed.js": read("signed.js"),
  };
}

let built: Buffer | undefined;

/**
 * The same package as one file, served by this server. It always matches the
 * server it came from, whatever npm has.
 */
export function batonPackage(): Buffer {
  return (built ??= gzipSync(Buffer.concat([
    ...Object.entries(packageFiles()).map(([name, text]) => entry(`package/${name}`, text)),
    Buffer.alloc(1024),
  ])));
}
