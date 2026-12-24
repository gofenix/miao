import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { localAccess } from "../src/runtime/localAccess";
import { AGENT_ORDER } from "../src/runtime/runtimeSelection";
import { normalizeSettings } from "../src/settingsModel";

let home: string;
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), "miao-access-")); });
afterEach(() => rm(home, { recursive: true, force: true }));

it("defaults all engines on and saves independent opt-outs outside synced vault settings", async () => {
  const access = localAccess("a", home);
  const all = { pi: true, claude: true, codex: true, agy: true, opencode: true };
  expect(await access.read()).toEqual(all);
  await Promise.all([access.set("pi", false), access.set("codex", false)]);
  expect(await localAccess("a", home).read()).toEqual({ ...all, pi: false, codex: false });
  expect(await localAccess("b", home).read()).toEqual(all);
  expect(await localAccess("a", path.join(home, "other")).read()).toEqual(all);
  expect(normalizeSettings({ fullAccess: all })).not.toHaveProperty("fullAccess");
  await Promise.all(AGENT_ORDER.map(agent => access.set(agent, false)));
  expect(Object.values(await access.read())).toEqual(AGENT_ORDER.map(() => false));
  expect((await access.set("pi", true)).codex).toBe(false);
});

it("respects legacy booleans and fails closed on unreadable settings", async () => {
  const access = localAccess("a", home);
  await access.set("agy", false);
  const dir = path.join(home, ".config/miao/permissions");
  const [name] = await readdir(dir);
  const file = path.join(dir, name!);
  for (const value of [true, false]) {
    await writeFile(file, JSON.stringify({ fullAccess: value }));
    expect(Object.values(await access.read())).toEqual(AGENT_ORDER.map(() => value));
  }
  await writeFile(file, "{");
  expect(Object.values(await access.read())).toEqual(AGENT_ORDER.map(() => false));
});
