import { build } from "esbuild";
import { chmod, cp, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
const preview = process.argv.includes("--preview");
// The store distributes only main.js, manifest.json and styles.css.
const define = {};
if (!preview) {
  await build({
    entryPoints: ["src/cli/miao-history.ts"],
    outfile: "miao-history.cjs",
    bundle: true,
    minify: true,
    platform: "node",
    format: "cjs",
    target: "es2022",
    logLevel: "info"
  });
  await chmod("miao-history.cjs", 0o755);
  define.__MIAO_HELPERS__ = JSON.stringify({
    history: await readFile("miao-history.cjs", "utf8"),
    pi: await readFile("miao-history-pi.js", "utf8")
  });
}
const { metafile } = await build({
  define,
  entryPoints: [preview ? "preview/index.tsx" : "src/main.ts"],
  outfile: preview ? "preview/dist/app.js" : "main.js",
  bundle: true,
  minify: true,
  jsx: "automatic",
  jsxImportSource: "preact",
  platform: preview ? "browser" : "node",
  alias: preview ? { "node:fs/promises": "./preview/node.ts", "node:crypto": "./preview/node.ts" } : undefined,
  plugins: preview ? [{
    name: "preview-voice",
    setup(build) {
      build.onResolve({ filter: /(?:^|\/)voiceRecorder$/ }, () => ({ path: path.resolve("preview/node.ts") }));
    }
  }] : undefined,
  format: preview ? "iife" : "cjs",
  target: "es2022",
  external: preview ? [] : ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
  metafile: true,
  logLevel: "info"
});
if (preview) {
  await mkdir("preview/dist", { recursive: true });
  await Promise.all([cp("preview/index.html", "preview/dist/index.html"), cp("src/styles.css", "preview/dist/styles.css"), cp("preview/workspace.css", "preview/dist/workspace.css")]);
} else {
  await cp("src/styles.css", "styles.css");
  const imports = Object.values(metafile.outputs).flatMap(out => out.imports);
  const bundled = Object.keys(metafile.inputs).filter(file => /node_modules\/(?:obsidian|@codemirror|@lezer)\//.test(file));
  for (const module of ["obsidian", "@codemirror/state", "@codemirror/view"]) {
    if (!imports.some(item => item.path === module && item.external)) throw new Error(module + " must be external");
  }
  if (bundled.length) throw new Error("Host modules accidentally bundled: " + bundled.join(", "));
  console.log("Verified external modules:", imports.filter(item => item.external).map(item => item.path).join(", "));
}
