import { build } from "esbuild";
import { cp, mkdir } from "node:fs/promises";
const preview = process.argv.includes("--preview");
const { metafile } = await build({
  entryPoints: [preview ? "preview/index.tsx" : "src/main.ts"],
  outfile: preview ? "preview/dist/app.js" : "main.js",
  bundle: true,
  minify: true,
  jsx: "automatic",
  jsxImportSource: "preact",
  platform: preview ? "browser" : "node",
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
