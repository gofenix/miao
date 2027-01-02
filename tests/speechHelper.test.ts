import { afterEach, expect, it } from "vitest";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeSpeechHelper, hasSpeechHelper, speechHelperPath } from "../src/ui/speechHelper";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

function machoArm64(fill = 0x61): string {
  const bytes = Buffer.alloc(32, fill);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x0100000c, 4);
  return bytes.toString("base64");
}

async function fakeHome() {
  const home = await mkdtemp(path.join(tmpdir(), "miao speech helper-"));
  homes.push(home);
  return home;
}

const supported = { platform: "darwin" as const, arch: "arm64", osRelease: "25.0.0", sources: { speech: machoArm64() } };

it("reports helper availability only on Darwin 25+ Apple Silicon with an embedded binary", () => {
  expect(hasSpeechHelper(supported)).toBe(true);
  expect(hasSpeechHelper({ ...supported, osRelease: "27.2.0" })).toBe(true);
  expect(hasSpeechHelper({ ...supported, osRelease: "24.6.0" })).toBe(false);
  expect(hasSpeechHelper({ ...supported, arch: "x64" })).toBe(false);
  expect(hasSpeechHelper({ ...supported, platform: "linux" })).toBe(false);
  expect(hasSpeechHelper({ ...supported, sources: { speech: "" } })).toBe(false);
  expect(hasSpeechHelper({ ...supported, sources: { speech: Buffer.from("not-macho").toString("base64") } })).toBe(false);
  expect(decodeSpeechHelper(supported.sources.speech)?.subarray(0, 4).readUInt32LE(0)).toBe(0xfeedfacf);
});

it("extracts lazily into a private helpers directory and repairs tampered copies", async () => {
  const home = await fakeHome();
  const host = { ...supported, home };
  const helper = path.join(home, ".config", "miao", "helpers");
  await expect(lstat(helper)).rejects.toMatchObject({ code: "ENOENT" });
  const first = await speechHelperPath(host);
  const second = await speechHelperPath(host);
  expect(second).toBe(first);
  expect(first.startsWith(path.join(home, ".config", "miao", "helpers") + path.sep)).toBe(true);
  expect(path.basename(first)).toBe("miao-speech");
  const expected = decodeSpeechHelper(supported.sources.speech)!;
  expect(await readFile(first)).toEqual(expected);
  expect((await lstat(first)).mode & 0o777).toBe(0o700);
  const original = await lstat(first);
  await writeFile(first, "tampered");
  await speechHelperPath(host);
  expect(await readFile(first)).toEqual(expected);
  expect((await lstat(first)).ino).not.toBe(original.ino);
  const next = await speechHelperPath({ ...host, sources: { speech: machoArm64(0x62) } });
  expect(next).not.toBe(first);
  expect(await readFile(first)).toEqual(expected);
});

it.skipIf(process.platform === "win32")("refuses redirected directories and helper files", async () => {
  const home = await fakeHome();
  const host = { ...supported, home };
  const vault = path.join(home, "vault");
  await mkdir(vault, { recursive: true });
  const planted = path.join(vault, "miao-speech");
  await writeFile(planted, "vault");
  const helper = await speechHelperPath(host);
  const dir = path.dirname(helper);
  await rm(dir, { recursive: true, force: true });
  await mkdir(path.dirname(dir), { recursive: true });
  await symlink(vault, dir);
  await expect(speechHelperPath(host)).rejects.toThrow(/目录|directory/i);
  await rm(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await symlink(planted, helper);
  await expect(speechHelperPath(host)).rejects.toThrow(/文件|path/i);
  expect(await readFile(planted, "utf8")).toBe("vault");
});

it.skipIf(process.platform === "win32")("rejects a group-writable helpers directory", async () => {
  const home = await fakeHome();
  const host = { ...supported, home };
  const base = path.join(home, ".config", "miao");
  await mkdir(base, { recursive: true, mode: 0o700 });
  await chmod(base, 0o770);
  await expect(speechHelperPath(host)).rejects.toThrow(/权限|permissions/i);
});

it("does not extract when the helper is unavailable", async () => {
  const home = await fakeHome();
  await expect(speechHelperPath({ ...supported, home, osRelease: "24.0.0" })).rejects.toThrow(/语音|speech/i);
  await expect(lstat(path.join(home, ".config", "miao"))).rejects.toMatchObject({ code: "ENOENT" });
});
