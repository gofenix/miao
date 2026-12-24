import { afterEach, expect, it } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundledHelpers } from "../src/runtime/bundledHelpers";

const home = await mkdtemp(path.join(tmpdir(), "miao helper test-"));
const sources = { history: "#!/usr/bin/env node\nconsole.log('ok')", pi: "export default function () {}" };
afterEach(() => rm(home, { recursive: true, force: true }));

it("installs lazily, repairs untrusted content, and leaves other versions untouched", async () => {
  const tools = bundledHelpers(home, sources);
  await expect(lstat(tools.historyTool)).rejects.toMatchObject({ code: "ENOENT" });
  await Promise.all([tools.ensure(), bundledHelpers(home, sources).ensure()]);
  expect(await readFile(tools.historyTool, "utf8")).toBe(sources.history);
  const original = await lstat(tools.historyTool);
  await writeFile(tools.piExtension, "tampered");
  await tools.ensure();
  expect((await lstat(tools.historyTool)).ino).toBe(original.ino);
  expect(await readFile(tools.piExtension, "utf8")).toBe(sources.pi);
  const next = bundledHelpers(home, { ...sources, pi: "new" });
  expect(next.historyTool).not.toBe(tools.historyTool);
  await next.ensure();
  expect(await readFile(tools.piExtension, "utf8")).toBe(sources.pi);
});

it.skipIf(process.platform === "win32")("rejects redirected directories and scripts without touching their targets", async () => {
  const tools = bundledHelpers(home, sources);
  const vault = path.join(home, "vault");
  await mkdir(vault, { recursive: true });
  const target = path.join(vault, "miao-history.cjs");
  await writeFile(target, "vault");
  const dir = path.dirname(tools.historyTool);
  await mkdir(path.dirname(dir), { recursive: true });
  await symlink(vault, dir);
  await expect(tools.ensure()).rejects.toThrow("目录");
  await rm(dir);
  await mkdir(dir);
  await symlink(target, tools.historyTool);
  await expect(tools.ensure()).rejects.toThrow("文件");
  expect(await readFile(target, "utf8")).toBe("vault");
});
