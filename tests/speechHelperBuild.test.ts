import { expect, it } from "vitest";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = path.resolve(".");

async function exists(file: string) {
  try { await access(file); return true; }
  catch { return false; }
}

it("keeps the Apple Speech helper compile, embed, and release rules in the packaging files", async () => {
  const build = await readFile(path.join(root, "scripts/build.mjs"), "utf8");
  const release = await readFile(path.join(root, ".github/workflows/release.yml"), "utf8");
  const ci = await readFile(path.join(root, ".github/workflows/ci.yml"), "utf8");
  expect(build).toContain('"-parse-as-library"');
  expect(build).toContain('"-O"');
  expect(build).toContain("arm64-apple-macosx26.0");
  expect(build).toContain("native/MiaoSpeech.swift");
  expect(build).toContain("speech");
  expect(build).toContain("MIAO_REQUIRE_SPEECH");
  expect(release).toContain("runs-on: macos-26");
  expect(release).toContain("MIAO_REQUIRE_SPEECH");
  expect(release).toContain("main.js manifest.json styles.css");
  expect(release).not.toMatch(/CSC_|APPLE_ID|NOTAR|codesign|DEVELOPER_ID/i);
  expect(ci).toContain("ubuntu-latest");
  expect(ci).not.toContain("MIAO_REQUIRE_SPEECH");
  expect(await exists(path.join(root, "miao-speech"))).toBe(false);
});

it.skipIf(process.platform !== "darwin")("compiles an arm64 macOS 26 helper with the same swiftc flags as the production build", async () => {
  let sdkPath = "";
  let sdkMajor = 0;
  try {
    sdkPath = (await execFileAsync("xcrun", ["--sdk", "macosx", "--show-sdk-path"], { encoding: "utf8" })).stdout.trim();
    sdkMajor = Number.parseInt((await execFileAsync("xcrun", ["--sdk", "macosx", "--show-sdk-version"], { encoding: "utf8" })).stdout.trim(), 10);
  } catch { sdkMajor = 0; }
  if (sdkMajor < 26) return;

  const dir = await mkdtemp(path.join(tmpdir(), "miao-speech-flags-"));
  const source = path.join(dir, "MiaoSpeech.swift");
  const outfile = path.join(dir, "miao-speech");
  try {
    await writeFile(source, "@main\nstruct MiaoSpeech {\n  static func main() { print(\"miao-speech-fixture\") }\n}\n");
    await execFileAsync("xcrun", [
      "swiftc", "-parse-as-library", "-O",
      "-target", "arm64-apple-macosx26.0",
      "-sdk", sdkPath,
      source, "-o", outfile
    ]);
    const bytes = await readFile(outfile);
    expect(bytes.readUInt32LE(0)).toBe(0xfeedfacf);
    expect(bytes.readUInt32LE(4)).toBe(0x0100000c);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
