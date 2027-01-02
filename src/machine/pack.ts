import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packageFiles } from "./package.ts";

// Writes the baton command out as a folder, for npm to publish.
const dir = process.argv[2];
if (!dir) throw new Error("usage: node src/machine/pack.ts FOLDER");
mkdirSync(dir, { recursive: true });
for (const [name, text] of Object.entries(packageFiles())) writeFileSync(join(dir, name), text, { mode: 0o755 });
