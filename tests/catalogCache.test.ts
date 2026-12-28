import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { localCatalogCache } from "../src/runtime/catalogCache";

const catalog = { models: [{ id: "a", name: "A", provider: "local", efforts: ["high"] }], defaultEfforts: [] };
let home: string;
let file: string;
let cache: ReturnType<typeof localCatalogCache>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "miao-catalog-"));
  file = join(home, ".config", "miao", "catalog-cache.json");
  cache = localCatalogCache(home);
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

it("restores a private device-local snapshot across instances", async () => {
  await cache.write("pi", catalog, "/bin/pi", 123);
  expect(await localCatalogCache(home).read()).toEqual({
    pi: { catalog: { ...catalog, status: "ready" }, pathOverride: "/bin/pi", updatedAt: 123 }
  });
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
});

it("tolerates missing, corrupt and incompatible files and recovers on write", async () => {
  await cache.remove("pi");
  expect(await cache.read()).toEqual({});
  await cache.remove();
  await writeFile(file, "{");
  expect(await cache.read()).toEqual({});
  await cache.write("pi", catalog);
  expect((await cache.read()).pi).toBeDefined();
  await writeFile(file, JSON.stringify({ version: 2, agents: await cache.read() }));
  expect(await cache.read()).toEqual({});
});

it("skips invalid entries independently and normalizes an omitted status", async () => {
  await cache.remove();
  const entry = { updatedAt: 1, catalog };
  await writeFile(file, JSON.stringify({ version: 1, agents: {
    pi: entry, unknown: entry, claude: { ...entry, updatedAt: null },
    agy: { ...entry, pathOverride: 1 },
    codex: { ...entry, catalog: { ...catalog, models: [{ ...catalog.models[0], efforts: [1] }] } },
    opencode: { ...entry, catalog: { ...catalog, status: "missing" } }
  } }));
  expect(await cache.read()).toEqual({ pi: { ...entry, catalog: { ...catalog, status: "ready" } } });
});

it("never overwrites good data with empty or failed probes", async () => {
  await cache.write("pi", catalog, "", 1);
  await cache.write("pi", { ...catalog, models: [] });
  await cache.write("pi", { ...catalog, status: "error" });
  await cache.write("pi", { ...catalog, status: "missing" });
  expect((await cache.read()).pi?.updatedAt).toBe(1);
});

it("removes one agent or resets the entire file", async () => {
  await cache.write("pi", catalog);
  await cache.write("agy", catalog);
  await cache.remove("agy");
  expect(Object.keys(await cache.read())).toEqual(["pi"]);
  await cache.remove();
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, agents: {} });
});

it("serializes overlapping read-modify-write operations", async () => {
  await Promise.all([cache.write("pi", catalog), cache.write("agy", catalog), cache.write("codex", catalog)]);
  expect(Object.keys(await cache.read()).sort()).toEqual(["agy", "codex", "pi"]);
});
