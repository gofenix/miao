import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
await mkdir(".smoke", { recursive: true });
await build({ entryPoints: ["scripts/smoke-pi.ts"], outfile: ".smoke/smoke.cjs", bundle: true, platform: "node", format: "cjs" });
await createRequire(import.meta.url)("../.smoke/smoke.cjs").smoke();
