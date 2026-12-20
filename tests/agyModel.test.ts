import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeAdapter, claudeCatalog } from "../src/runtime/claudeAdapter";
import { CodexAdapter } from "../src/runtime/codexAdapter";
import { PiAdapter } from "../src/runtime/piAdapter";
import { parseAgyModelList, parsePiModelList } from "../src/runtime/runtimeCatalog";
import { Stdio } from "../src/runtime/stdio";

const request = { binary: "unused", cwd: process.cwd(), prompt: "private" };
const observer = { session: vi.fn(), event: vi.fn() };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

it("keeps Pi's ordinary provider explicit on collisions without blocking unrelated names or Agy itself", () => {
  const row = (provider: string, id: string) => provider.padEnd(24) + id.padEnd(40) + "128k      yes";
  const list = ["provider".padEnd(24) + "model".padEnd(40) + "context   thinking",
    row("google-antigravity", "gemini"), row("google", "gemini"),
    row("AGY", "claude"), row("other", "auto/agy-cli/claude"), row("other", "claude-sonnet"),
    row("unrelated-agy", "agy-inspired/gemini")];
  expect(parsePiModelList(list.join("\n")).map(m => m.id)).toEqual(["google/gemini", "claude-sonnet", "agy-inspired/gemini"]);
  expect(parseAgyModelList("agy-cli/gemini\tGemini")[0]?.id).toBe("agy-cli/gemini");
});

it("filters Claude picker provider, configured default and family alias independently", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "miao-claude-catalog-"));
  try {
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    await writeFile(path.join(root, "settings.json"), JSON.stringify({
      model: " AGY-CLI/claude", env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "antigravity:opus" },
      modelPicker: { replaceBuiltInOptions: true, options: [
        { model: "gemini", provider: "agy-cli" }, { model: "claude", provider: "anthropic" }
      ] }
    }));
    expect((await claudeCatalog()).models.map(m => m.id)).toEqual(["claude"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("filters Codex model IDs and providers, and stops a resumed AGY thread before turn/start", async () => {
  const codex = new CodexAdapter();
  const send = vi.fn();
  vi.spyOn(codex, "exchange").mockImplementationOnce(async (_, __, ___, handle) => {
    const done = vi.fn();
    handle({ id: 2, result: { data: [
      { id: "agy-cli/one", model: "one" }, { model: "agy/two" },
      { model: "gemini", modelProvider: "antigravity" }, { model: "gemini", provider: "google" }
    ] } }, { send, done, started: vi.fn() });
    return done.mock.calls[0]![0];
  }).mockImplementationOnce(async (_, __, ___, handle) => {
    handle({ id: 2, result: { thread: { id: "x", modelProvider: "agy-cli" } } }, { send, done: vi.fn(), started: vi.fn() });
  });
  expect((await codex.catalog({ binary: "unused", version: "", env: {} })).models.map(m => m.id)).toEqual(["gemini"]);
  await expect(codex.run({ ...request, sessionId: "x" }, observer)).rejects.toThrow("Antigravity");
  expect(send).not.toHaveBeenCalled();
});

it("blocks old and manually entered AGY namespaces before starting native adapters", async () => {
  const exchange = vi.spyOn(Stdio.prototype, "exchange").mockRejectedValue(new Error("unexpected process"));
  for (const adapter of [new PiAdapter(), new ClaudeAdapter(), new CodexAdapter()]) {
    await expect(adapter.run({ ...request, sessionId: "old", model: " AGY-cli/gemini " }, observer)).rejects.toThrow("Antigravity");
  }
  expect(exchange).not.toHaveBeenCalled();
});

it("checks Pi's actual RPC model before sending the prompt or attaching a session", async () => {
  const send = vi.fn();
  vi.spyOn(Stdio.prototype, "exchange").mockImplementation(async (_, __, initial, handle) => {
    expect(initial).toEqual({ type: "get_state" });
    handle({ type: "response", command: "get_state", success: true,
      data: { sessionId: "x", model: { id: "claude", provider: "google-antigravity" } } }, { send, done: vi.fn(), started: vi.fn() });
  });
  await expect(new PiAdapter().run({ ...request, steering: {} }, observer)).rejects.toThrow("Antigravity");
  expect(send).not.toHaveBeenCalled();
  expect(observer.session).not.toHaveBeenCalled();
});

it("refuses AGY in the Claude default and aliases, but lets a specific non-AGY choice override them", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "miao-claude-model-"));
  try {
    const env = { CLAUDE_CONFIG_DIR: root };
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    vi.stubEnv("ANTHROPIC_MODEL", "");
    vi.stubEnv("ANTHROPIC_DEFAULT_SONNET_MODEL", "");
    await writeFile(path.join(root, "settings.json"), JSON.stringify({
      model: "sonnet", env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "agy-cli/claude-sonnet" }
    }));
    expect((await claudeCatalog()).models.map(m => m.id)).not.toContain("sonnet");
    const claude = new ClaudeAdapter();
    const exchange = vi.spyOn(claude, "exchange").mockResolvedValue(undefined);
    await expect(claude.run({ ...request, env }, observer)).rejects.toThrow("Antigravity");
    await expect(claude.run({ ...request, env, model: "sonnet" }, observer)).rejects.toThrow("Antigravity");
    await expect(claude.run({ ...request, env: { ...env, ANTHROPIC_MODEL: "agy-cli/opus" } }, observer)).rejects.toThrow("Antigravity");
    expect(exchange).not.toHaveBeenCalled();
    await claude.run({ ...request, env, model: "claude-sonnet" }, observer);
    expect(exchange).toHaveBeenCalledOnce();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("rejects ambiguous Claude IDs, defaults and aliases while preserving qualified ordinary routes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "miao-claude-picker-"));
  try {
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    vi.stubEnv("ANTHROPIC_MODEL", "");
    vi.stubEnv("ANTHROPIC_DEFAULT_SONNET_MODEL", "");
    await writeFile(path.join(root, "settings.json"), JSON.stringify({
      model: "shared", env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "shared" }, modelPicker: { replaceBuiltInOptions: true, options: [
        { model: "gemini", provider: "agy-cli" },
        { model: "shared", provider: "agy-cli", label: "Excluded" },
        { model: "shared", provider: "google", label: "Ambiguous" },
        { model: "google/shared", provider: "google", label: "Ordinary" }
      ] }
    }));
    expect((await claudeCatalog()).models.map(m => m.name)).toEqual(["Ordinary"]);
    const claude = new ClaudeAdapter();
    const exchange = vi.spyOn(claude, "exchange").mockResolvedValue(undefined);
    await expect(claude.run(request, observer)).rejects.toThrow("Antigravity");
    await expect(claude.run({ ...request, model: "gemini", sessionId: "old" }, observer)).rejects.toThrow("Antigravity");
    await expect(claude.run({ ...request, model: "shared" }, observer)).rejects.toThrow("Antigravity");
    await expect(claude.run({ ...request, model: "sonnet" }, observer)).rejects.toThrow("Antigravity");
    await claude.run({ ...request, model: "google/shared" }, observer);
    expect(exchange).toHaveBeenCalledOnce();
  } finally { await rm(root, { recursive: true, force: true }); }
});
