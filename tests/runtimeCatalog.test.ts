import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { CliRuntimeCatalog, parseOpenCodeModels, parseAgyModelList, parsePiModelList } from "../src/runtime/runtimeCatalog";
import { EMPTY_PI_CATALOG, MissingCliError, PI_EFFORTS, RuntimeSelection } from "../src/runtime/runtimeSelection";

function row(provider: string, model: string, context: string, max: string, thinking: string, images: string) {
  return "  " + provider.padEnd(17) + model.padEnd(25) + context.padEnd(9) + max.padEnd(6) + thinking.padEnd(12) + images;
}
describe("Pi model catalog", () => {
  const listing = [
    "startup notice",
    row("PROVIDER", "MODEL", "CONTEXT", "MAX", "THINKING", "IMAGES"),
    row("alpha", "shared model", "128k", "32k", "yes (1–5)", "no"),
    row("alpha", "shared model", "128k", "32k", "yes (1–5)", "no"),
    row("beta", "shared model", "256k", "32k", "no", "yes"),
    row("alpha", "other/model", "64k", "4k", "YES", "no")
  ].join("\r\n");
  it("reads real fixed-column offsets, disambiguates providers and follows thinking instead of images", () => {
    expect(parsePiModelList(listing)).toEqual([
      { id: "alpha/shared model", name: "shared model · alpha", provider: "alpha", efforts: PI_EFFORTS },
      { id: "beta/shared model", name: "shared model · beta", provider: "beta", efforts: [] },
      { id: "other/model", name: "other/model", provider: "alpha", efforts: PI_EFFORTS }
    ]);
    expect(parsePiModelList("no authenticated models")).toEqual([]);
  });

  const binary = fileURLToPath(new URL("./fixtures/pi-stub.cjs", import.meta.url));
  it("stops a probe that exceeds the combined 4 MiB stream limit", async () => {
    const catalog = new CliRuntimeCatalog("pi");
    try {
      const result = await catalog.load(binary, { env: { ...process.env, MIAO_TEST_CATALOG: "overflow" } });
      expect(result).toEqual({ ...EMPTY_PI_CATALOG, status: "error" });
    } finally { catalog.dispose(); }
  });
  it("degrades after exactly ten seconds without a response", async () => {
    vi.useFakeTimers();
    const catalog = new CliRuntimeCatalog("pi");
    try {
      const done = vi.fn();
      const result = catalog.load(binary, { env: { ...process.env, MIAO_TEST_CATALOG: "idle" } }).then(done);
      await vi.advanceTimersByTimeAsync(9999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(done).toHaveBeenCalledWith({ ...EMPTY_PI_CATALOG, status: "error" });
    } finally { catalog.dispose(); vi.useRealTimers(); }
  });
  it("caches by binary for five minutes, forces refresh and gracefully degrades on probe failure", async () => {
    let now = 0;
    const catalog = new CliRuntimeCatalog("pi", () => now);
    try {
      const first = catalog.load("/path/that/does/not/exist");
      expect(catalog.load("/path/that/does/not/exist")).toBe(first);
      const refresh = catalog.load("/path/that/does/not/exist", { refresh: true });
      expect(refresh).not.toBe(first);
      expect(await refresh).toEqual({ ...EMPTY_PI_CATALOG, status: "error" });
      expect(catalog.load("/another/binary")).not.toBe(refresh);
      now = 300_000;
      expect(catalog.load("/path/that/does/not/exist")).not.toBe(refresh);
    } finally { catalog.dispose(); }
  });
});
it("keeps only registered harnesses and clears effort for a non-thinking model", async () => {
  const save = vi.fn();
  const loader = vi.fn(async () => ({ models: [{ id: "plain", name: "plain", provider: "alpha", efforts: [] }], defaultEfforts: PI_EFFORTS }));
  const runtime = new RuntimeSelection({ pi: loader }, { agent: "pi", model: "", thinking: "high" }, save);
  await runtime.load();
  expect(runtime.agents).toEqual(["pi"]);
  runtime.select({ agent: "codex" });
  expect(runtime.value.agent).toBe("pi");
  runtime.select({ model: "plain" });
  expect(runtime.efforts()).toEqual([]);
  expect(save).toHaveBeenLastCalledWith({ agent: "pi", model: "plain", thinking: "" });
  await runtime.load(true);
  expect(loader).toHaveBeenLastCalledWith(true);
});

describe("Antigravity model catalog", () => {
  it("groups only advertised thought levels, preserving plain and orchestrator IDs", () => {
    expect(parseAgyModelList([
      "Fetching available models...",
      "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
      "gemini-4-neon-low\tGemini Neon (Low)",
      "gemini-4-neon-low\tGemini Neon (Low)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
      "gemini-pro-orchestrator\tOrchestrator (Carbon)",
      "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
      "other-high\tOther High",
      "custom-ultra\tCustom (Ultra)"
    ].join("\r\n"))).toEqual([
      { id: "gemini-4-neon", name: "Gemini Neon", efforts: ["low", "xhigh"] },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: [] },
      { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", efforts: [] },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["medium"] },
      { id: "other-high", name: "Other High", efforts: [] },
      { id: "custom-ultra", name: "Custom (Ultra)", efforts: [] }
    ]);
  });
  it("invalidates pending probes on path changes and never falls back to Pi efforts", async () => {
    const catalog = new CliRuntimeCatalog("agy");
    const binary = "/path/that/does/not/exist";
    const first = catalog.load(binary);
    expect(catalog.load(binary)).toBe(first);
    catalog.invalidate();
    expect(catalog.load(binary)).not.toBe(first);
    catalog.dispose();
    expect(await first).toEqual({ models: [], defaultEfforts: [], status: "error" });
    expect(await catalog.load(binary)).toEqual({ models: [], defaultEfforts: [], status: "error" });
  });
});

it("keeps OpenCode aliases, independent providers and model-specific variants", () => {
  const models = parseOpenCodeModels(JSON.stringify({ data: [
    { providerID: "magpie", id: "zen/model", name: "Model" },
    { providerID: "openai", id: "alias", modelID: "upstream", variants: [{ id: "low" }, { id: "high" }, { id: "default" }] },
    { providerID: "opencode", id: "model", name: "Model", variants: [{ id: "minimal" }] },
    { providerID: "agy", id: "exclusive" }, { providerID: "vendor", id: "off", enabled: false },
    { providerID: "vendor", id: "embedding", type: "embedding" }
  ] }));
  expect(models).toEqual([
    { provider: "opencode", id: "opencode/model", name: "Model", efforts: ["minimal"] },
    { provider: "magpie", id: "magpie/zen/model", name: "Model", efforts: [] },
    { provider: "openai", id: "openai/alias", name: "openai/alias", efforts: ["low", "high"] }
  ]);
  expect(parseOpenCodeModels("notice\nmagpie/zen/model\nagy-cli/exclusive\nopencode/model\nopencode/model\n", true)
    .map(model => [model.id, model.efforts])).toEqual([["opencode/model", []], ["magpie/zen/model", []]]);
});

it.skipIf(process.platform === "win32")("falls back to OpenCode models without inventing thinking levels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "miao-opencode-"));
  const catalog = new CliRuntimeCatalog("opencode");
  try {
    const binary = join(dir, "opencode");
    await writeFile(binary, '#!/bin/sh\n[ "$1" = models ] || exit 1\necho opencode/native\n', { mode: 0o700 });
    expect(await catalog.load(binary)).toEqual({
      models: [{ provider: "opencode", id: "opencode/native", name: "opencode/native", efforts: [] }],
      defaultEfforts: [],
      status: "ready"
    });
  } finally {
    catalog.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("retries OpenCode api model.list when cold daemon returns empty data before falling back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "miao-opencode-retry-"));
  const catalog = new CliRuntimeCatalog("opencode", Date.now, [10, 20]);
  try {
    const countFile = join(dir, "count");
    const binary = join(dir, "opencode");
    const payload = JSON.stringify({
      data: [{
        providerID: "opencode",
        id: "deepseek-v4.1-flash-free",
        type: "chat",
        enabled: true,
        name: "DeepSeek V4.1 Flash 1214 Free",
        variants: [{ id: "low" }, { id: "high" }, { id: "max" }]
      }]
    });
    await writeFile(binary, [
      "#!/bin/sh",
      'if [ "$1" = models ]; then exit 99; fi',
      `n=$(cat "${countFile}" 2>/dev/null || echo 0)`,
      'n=$((n + 1))',
      `echo "$n" > "${countFile}"`,
      'if [ "$n" -eq 1 ]; then',
      '  printf \'%s\\n\' \'{"location":{"directory":"/tmp"},"data":[]}\'',
      'else',
      `  printf '%s\\n' '${payload}'`,
      'fi'
    ].join("\n") + "\n", { mode: 0o700 });
    expect(await catalog.load(binary)).toEqual({
      models: [{
        provider: "opencode",
        id: "opencode/deepseek-v4.1-flash-free",
        name: "DeepSeek V4.1 Flash 1214 Free",
        efforts: ["low", "high", "max"]
      }],
      defaultEfforts: [],
      status: "ready"
    });
  } finally {
    catalog.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("cancels pending OpenCode warmup retry when invalidated or disposed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "miao-opencode-cancel-"));
  const catalog = new CliRuntimeCatalog("opencode", Date.now, [5000]);
  try {
    const marker = join(dir, "models-called");
    const binary = join(dir, "opencode");
    await writeFile(binary, [
      "#!/bin/sh",
      `if [ "$1" = models ]; then echo yes > "${marker}"; exit 0; fi`,
      'printf \'%s\\n\' \'{"data":[]}\''
    ].join("\n") + "\n", { mode: 0o700 });
    const started = Date.now();
    const pending = catalog.load(binary);
    await new Promise(resolve => setTimeout(resolve, 100));
    catalog.dispose();
    expect(await pending).toEqual({ models: [], defaultEfforts: [], status: "error" });
    expect(Date.now() - started).toBeLessThan(2000);
    await expect(access(marker)).rejects.toThrow();
  } finally {
    catalog.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

describe("cached runtime selection", () => {
  const choice = { agent: "pi" as const, model: "", thinking: "high" };
  const catalog = { models: [{ id: "a", name: "A", efforts: ["high"] }], defaultEfforts: ["high"] };

  it("switches immediately to hydrated models and ignores empty initial catalogs", () => {
    const loader = vi.fn(async () => catalog);
    const runtime = new RuntimeSelection({ pi: loader, codex: loader }, choice, vi.fn(), {}, {
      initialCatalogs: { pi: EMPTY_PI_CATALOG, codex: catalog }
    });
    expect(runtime.hasCatalog("pi")).toBe(false);
    expect(runtime.hasCatalog("codex")).toBe(true);
    runtime.select({ agent: "codex" });
    expect(runtime.catalog()).toEqual({ ...catalog, status: "ready" });
    expect(loader).not.toHaveBeenCalled();
  });

  it("retains models and thinking through transient failures but evicts a missing CLI", async () => {
    const loader = vi.fn().mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ models: [], defaultEfforts: [] }).mockRejectedValueOnce(new MissingCliError());
    const onCatalogInvalidated = vi.fn();
    const onCatalogLoaded = vi.fn();
    const runtime = new RuntimeSelection({ pi: loader }, choice, vi.fn(), {}, {
      initialCatalogs: { pi: catalog }, onCatalogInvalidated, onCatalogLoaded
    });
    const previous = runtime.catalog();
    for (let i = 0; i < 2; i++) {
      await runtime.load(true);
      expect(runtime.catalog()).toBe(previous);
      expect(runtime.value.thinking).toBe("high");
    }
    expect(onCatalogInvalidated).not.toHaveBeenCalled();
    await runtime.load(true);
    expect(runtime.catalogStatus()).toBe("missing");
    expect(runtime.catalog().models).toEqual([]);
    expect(onCatalogInvalidated).toHaveBeenCalledWith("pi");
    expect(onCatalogLoaded).not.toHaveBeenCalled();
  });

  it("routes root and fork loads and invalidations to the same callbacks", async () => {
    const onCatalogLoaded = vi.fn();
    const onCatalogInvalidated = vi.fn();
    const root = new RuntimeSelection({ pi: async () => catalog }, choice, vi.fn(), {}, {
      onCatalogLoaded, onCatalogInvalidated
    });
    const fork = root.fork(choice);
    await root.load();
    await fork.load(true);
    expect(onCatalogLoaded).toHaveBeenCalledTimes(2);
    expect(onCatalogLoaded).toHaveBeenLastCalledWith("pi", { ...catalog, status: "ready" });
    fork.invalidate("pi");
    root.invalidate();
    expect(onCatalogInvalidated.mock.calls).toEqual([["pi"], [undefined]]);
  });
});
