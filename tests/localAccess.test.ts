import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { localAccess } from "../src/runtime/localAccess";
import { normalizeSettings } from "../src/settingsModel";

let home: string;
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), "miao-access-")); });
afterEach(() => rm(home, { recursive: true, force: true }));

it("defaults the vault grant on and writes an explicit boolean outside synced settings", async () => {
  const access = localAccess("a", home);
  expect(await access.read()).toEqual({ fullAccess: true });
  await access.set(false);
  expect(await localAccess("a", home).read()).toEqual({ fullAccess: false });
  const dir = path.join(home, ".config/miao/permissions");
  const [name] = await readdir(dir);
  expect(JSON.parse(await readFile(path.join(dir, name!), "utf8"))).toEqual({ fullAccess: false });
  expect(await localAccess("b", home).read()).toEqual({ fullAccess: true });
  expect(await localAccess("a", path.join(home, "other")).read()).toEqual({ fullAccess: true });
  expect(normalizeSettings({ fullAccess: false })).not.toHaveProperty("fullAccess");
  expect(await access.set(true)).toEqual({ fullAccess: true });
});

it("reads legacy booleans and per-agent objects, then writes the vault-level grant", async () => {
  const access = localAccess("a", home);
  await access.set(true);
  const dir = path.join(home, ".config/miao/permissions");
  const [name] = await readdir(dir);
  const file = path.join(dir, name!);
  for (const value of [true, false]) {
    await writeFile(file, JSON.stringify({ fullAccess: value }));
    expect(await access.read()).toEqual({ fullAccess: value });
  }
  await writeFile(file, JSON.stringify({ fullAccess: { pi: true, claude: true, codex: true, agy: true, opencode: true } }));
  expect(await access.read()).toEqual({ fullAccess: true });
  await writeFile(file, JSON.stringify({ fullAccess: { pi: false, claude: true, codex: true, agy: true, opencode: true } }));
  expect(await access.read()).toEqual({ fullAccess: false });
  await access.set(false);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ fullAccess: false });
  await writeFile(file, "{");
  expect(await access.read()).toEqual({ fullAccess: false });
});
