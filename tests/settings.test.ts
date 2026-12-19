import { describe, expect, it, vi } from "vitest";
import {
  agentConfigSummary, entrySummary, enabledAgents, firstEnabled, normalizeSettings, resolveEntryAgent, syncSettingMirrors
} from "../src/settingsModel";
import { RuntimeSelection, mentionedAgent, type AgentKind } from "../src/runtime/runtimeSelection";
import { commentDelivery } from "../src/ui/comments";

describe("normalizeSettings compatibility", () => {
  it("migrates legacy model/thinking into defaults[agent]", () => {
    const settings = normalizeSettings({
      agent: "claude",
      model: "sonnet",
      thinking: "high",
      commentToAgent: true
    });
    expect(settings.agent).toBe("claude");
    expect(settings.defaults.claude).toEqual({ model: "sonnet", thinking: "high" });
    expect(settings.enabled).toEqual({ pi: true, claude: true, codex: true });
    expect(settings.entryAgents).toEqual({ chat: "inherit", comment: "inherit", slash: "inherit" });
  });

  it("maps commentToAgent:false to personal without wiping paths", () => {
    const settings = normalizeSettings({
      piPath: "/opt/pi",
      claudePath: "/opt/claude",
      commentToAgent: false,
      defaults: { pi: { model: "kimi", thinking: "max" } }
    });
    expect(settings.entryAgents.comment).toBe("personal");
    expect(settings.commentToAgent).toBe(false);
    expect(settings.piPath).toBe("/opt/pi");
    expect(settings.claudePath).toBe("/opt/claude");
    expect(settings.defaults.pi).toEqual({ model: "kimi", thinking: "max" });
  });

  it("heals all-disabled engines and disabled entry overrides", () => {
    const settings = normalizeSettings({
      agent: "codex",
      enabled: { pi: false, claude: false, codex: false },
      entryAgents: { chat: "claude", comment: "codex", slash: "pi" }
    });
    expect(enabledAgents(settings.enabled).length).toBeGreaterThanOrEqual(1);
    expect(settings.enabled[settings.agent]).toBe(true);
    expect(settings.entryAgents.chat).toBe("inherit");
    expect(settings.entryAgents.slash).toBe("inherit");
  });

  it("keeps personal when entryAgents.comment is personal", () => {
    const settings = normalizeSettings({
      entryAgents: { chat: "inherit", comment: "personal", slash: "claude" },
      enabled: { pi: true, claude: true, codex: false }
    });
    expect(settings.entryAgents.comment).toBe("personal");
    expect(settings.entryAgents.slash).toBe("claude");
  });
});

describe("entry routing helpers", () => {
  it("resolves inherit to the global default", () => {
    expect(resolveEntryAgent("inherit", "codex")).toBe("codex");
    expect(resolveEntryAgent("pi", "codex")).toBe("pi");
    expect(firstEnabled({ pi: false, claude: true, codex: true }, "pi")).toBe("claude");
  });

  it("syncs legacy mirrors from defaults", () => {
    const settings = normalizeSettings({
      agent: "pi",
      defaults: { pi: { model: "a", thinking: "low" } },
      entryAgents: { chat: "inherit", comment: "personal", slash: "inherit" }
    });
    syncSettingMirrors(settings);
    expect(settings.model).toBe("a");
    expect(settings.thinking).toBe("low");
    expect(settings.commentToAgent).toBe(false);
  });
});

describe("four-layer isolation", () => {
  it("fork select does not write parent defaults or save", () => {
    const defaults = { pi: { model: "p", thinking: "low" }, claude: { model: "c", thinking: "high" } };
    const save = vi.fn();
    const parent = new RuntimeSelection(
      { pi: async () => ({ models: [], defaultEfforts: [] }), claude: async () => ({ models: [], defaultEfforts: [] }) },
      { agent: "pi", model: "p", thinking: "low" },
      save,
      defaults
    );
    const fork = parent.fork({ agent: "pi", model: "p", thinking: "low" });
    fork.select({ agent: "claude", model: "other", thinking: "max" });
    expect(save).not.toHaveBeenCalled();
    expect(parent.value).toEqual({ agent: "pi", model: "p", thinking: "low" });
    expect(defaults.claude).toEqual({ model: "c", thinking: "high" });
    expect(fork.choiceFor("claude")).toEqual({ agent: "claude", model: "c", thinking: "high" });
  });

  it("comment @Agent one-shot uses choiceFor without flipping sendToAgent", () => {
    const defaults = { claude: { model: "sonnet", thinking: "high" } };
    const runtime = new RuntimeSelection(
      { pi: async () => ({ models: [], defaultEfforts: [] }), claude: async () => ({ models: [], defaultEfforts: [] }) },
      { agent: "pi", model: "", thinking: "" },
      vi.fn(),
      defaults
    );
    const delivery = commentDelivery({ runtime, sendToAgent: false }, "@Claude 改一下");
    expect(delivery).toEqual({ agent: "claude", model: "sonnet", thinking: "high" });
    expect(runtime.value.agent).toBe("pi");
  });

  it("hides disabled agents from mention routing", () => {
    const agents: AgentKind[] = ["pi", "claude"];
    expect(mentionedAgent("@Codex 你好", agents)).toBeUndefined();
    expect(mentionedAgent("@CC 你好", agents)).toBe("claude");
  });

  it("setEnabledAgents falls back and never empties the list", () => {
    const runtime = new RuntimeSelection(
      {
        pi: async () => ({ models: [], defaultEfforts: [] }),
        claude: async () => ({ models: [], defaultEfforts: [] }),
        codex: async () => ({ models: [], defaultEfforts: [] })
      },
      { agent: "claude", model: "x", thinking: "" },
      vi.fn()
    );
    runtime.setEnabledAgents(["pi"]);
    expect(runtime.agents).toEqual(["pi"]);
    expect(runtime.value.agent).toBe("pi");
    runtime.setEnabledAgents([]);
    expect(runtime.agents.length).toBeGreaterThanOrEqual(1);
  });

  it("does not load catalogs until asked", async () => {
    const loader = vi.fn(async () => ({ models: [{ id: "m", name: "m", efforts: ["low"] }], defaultEfforts: ["low"] }));
    const runtime = new RuntimeSelection({ pi: loader }, { agent: "pi", model: "", thinking: "" }, vi.fn());
    expect(loader).not.toHaveBeenCalled();
    expect(runtime.hasCatalog("pi")).toBe(false);
    await runtime.load(false, "pi");
    expect(loader).toHaveBeenCalledTimes(1);
    runtime.invalidate("pi");
    expect(runtime.hasCatalog("pi")).toBe(false);
  });
});

it.each([
  ["", "", "CLI 默认"],
  ["relay/model", "", "model"],
  ["relay/model", "high", "model · High"],
  ["", "high", "CLI 默认 · High"]
])("summarizes model '%s' and effort '%s' without duplicate defaults", (model, thinking, expected) => {
  const settings = normalizeSettings({ defaults: { pi: { model, thinking } } });
  expect(agentConfigSummary(settings, "pi")).toBe(expected);
  expect(entrySummary(settings, "pi")).toBe("Pi · " + expected);
});
