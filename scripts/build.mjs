import { build } from "esbuild";
import { execFile } from "node:child_process";
import { access, chmod, cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const preview = process.argv.includes("--preview");
const requireSpeech = process.env.MIAO_REQUIRE_SPEECH === "1";
const speechSource = "native/MiaoSpeech.swift";

async function run(command, args) {
  try {
    return await execFileAsync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    throw new Error([error.stderr, error.stdout, error.message].filter(Boolean).join("\n").trim() || String(error));
  }
}

async function compileSpeechHelper() {
  if (preview) return "";
  const hasSource = await access(speechSource).then(() => true, () => false);
  if (!hasSource) {
    if (requireSpeech) throw new Error(speechSource + " is required for this build");
    return "";
  }
  if (process.platform !== "darwin") {
    if (requireSpeech) throw new Error("Apple Speech helper can only be compiled on macOS");
    console.warn("Skipping Apple Speech helper: compile on macOS.");
    return "";
  }
  let sdkVersion = "", sdkPath = "";
  try {
    sdkVersion = (await run("xcrun", ["--sdk", "macosx", "--show-sdk-version"])).stdout.trim();
    sdkPath = (await run("xcrun", ["--sdk", "macosx", "--show-sdk-path"])).stdout.trim();
  } catch (error) {
    if (requireSpeech) throw error;
    console.warn("Skipping Apple Speech helper:", error.message);
    return "";
  }
  if (!(Number.parseInt(sdkVersion, 10) >= 26)) {
    const message = `Apple Speech helper needs macOS SDK 26+, found ${sdkVersion || "unknown"}`;
    if (requireSpeech) throw new Error(message);
    console.warn("Skipping Apple Speech helper:", message);
    return "";
  }
  const dir = await mkdtemp(path.join(tmpdir(), "miao-speech-build-"));
  const outfile = path.join(dir, "miao-speech");
  try {
    await run("xcrun", ["swiftc", "-parse-as-library", "-O", "-target", "arm64-apple-macosx26.0", "-sdk", sdkPath, speechSource, "-o", outfile]);
    const bytes = await readFile(outfile);
    if (bytes.length < 8 || bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x0100000c) {
      throw new Error("Speech helper is not an arm64 Mach-O binary");
    }
    console.log(`Embedded Apple Speech helper (${bytes.length} bytes, SDK ${sdkVersion})`);
    return bytes.toString("base64");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// The store distributes only main.js, manifest.json and styles.css.
const define = {};
let speech = "";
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
  speech = await compileSpeechHelper();
  define.__MIAO_HELPERS__ = JSON.stringify({
    history: await readFile("miao-history.cjs", "utf8"),
    pi: await readFile("miao-history-pi.js", "utf8"),
    speech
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
  const main = await readFile("main.js", "utf8");
  if (speech && !main.includes(speech.slice(0, 80))) throw new Error("Apple Speech helper was not embedded in main.js");
  if (requireSpeech && !speech) throw new Error("Release build is missing the Apple Speech helper");
  console.log("Verified external modules:", imports.filter(item => item.external).map(item => item.path).join(", "));
}
