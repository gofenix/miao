import { describe, expect, it, vi } from "vitest";
import { VaultChat } from "../src/core/vaultChatRunner";
import type { ChatSession } from "../src/core/types";
import { ChatRuntimeBinder, resolveSessionRuntimeChoice } from "../src/runtime/chatRuntimeBind";
import { RuntimeSelection, sessionHasRememberedChoice, syncScopeChoice, type RuntimeChoice, type RuntimeDefaults } from "../src/runtime/runtimeSelection";
import {
  normalizeSettings, rememberHarnessChoice, seedPreferencesFromHistory, type Settings
} from "../src/settingsModel";
import { commentDelivery } from "../src/ui/comments";

const pi = { agent: "pi" as const, model: "", thinking: "" };
const piMuse = { agent: "pi" as const, model: "muse-ember", thinking: "high" };
const claudeHigh = { agent: "claude" as const, model: "sonnet", thinking: "high" };
const load = async () => ({ models: [], defaultEfforts: ["low", "high", "max"] });
const loaders = { pi: load, claude: load, codex: load };

function enabled() {
  return { pi: true, claude: true, codex: true, agy: true, opencode: true };
}

describe("harness memory", () => {
  it("remembers an active pick, including a return to CLI defaults", () => {
    const settings = normalizeSettings(undefined);
    rememberHarnessChoice(settings, piMuse);
    expect(settings.defaults.pi).toEqual({ model: "muse-ember", thinking: "high" });
    rememberHarnessChoice(settings, pi);
    expect(settings.defaults.pi).toEqual({ model: "", thinking: "" });
    expect(settings.agent).toBe("pi");
    expect(settings.model).toBe("");
    expect(settings.thinking).toBe("");
  });

  it("seeds a missing data.json from the latest history choice without letting blanks win", () => {
    const settings = normalizeSettings(undefined);
    expect(seedPreferencesFromHistory(settings, {
      runtimeChoice: { agent: "pi", model: "", thinking: "" },
      runtimeChoices: { pi: { model: "muse-ember", thinking: "high" }, claude: { model: "sonnet", thinking: "high" } }
    })).toBe(true);
    expect(settings.defaults.pi).toEqual({ model: "muse-ember", thinking: "high" });
    expect(settings.defaults.claude).toEqual({ model: "sonnet", thinking: "high" });

    const stale = normalizeSettings(undefined);
    expect(seedPreferencesFromHistory(stale, {
      runtimeChoice: piMuse,
      runtimeChoices: { pi: { model: "old", thinking: "low" } }
    })).toBe(true);
    expect(stale.defaults.pi).toEqual({ model: "muse-ember", thinking: "high" });
  });

  it("does not treat an existing settings file as empty history", () => {
    const settings = normalizeSettings({ agent: "claude", defaults: { claude: { model: "opus", thinking: "max" } } });
    expect(settings.defaults.claude).toEqual({ model: "opus", thinking: "max" });
    expect(normalizeSettings(undefined).defaults).toEqual({});
  });
});

describe("picker persistence vs programmatic restore", () => {
  it("writes user picks through persistUser and leaves select() for restore", () => {
    const defaults: RuntimeDefaults = { pi: { model: "old", thinking: "low" } };
    const persistUser = vi.fn();
    const root = new RuntimeSelection(loaders, piMuse, vi.fn(), defaults, { persistUser });
    const chat = root.fork(piMuse);
    chat.pick({ model: "muse-ember", thinking: "max" });
    expect(persistUser).toHaveBeenCalledWith({ agent: "pi", model: "muse-ember", thinking: "max" });
    persistUser.mockClear();
    chat.select(claudeHigh);
    expect(persistUser).not.toHaveBeenCalled();
    expect(defaults.pi).toEqual({ model: "old", thinking: "low" });
  });

  it("lets a later user pick overwrite a stale per-engine memory", () => {
    const session = {
      runtimeChoice: piMuse,
      runtimeChoices: { pi: { model: "old", thinking: "low" } }
    };
    const picker = new RuntimeSelection(loaders, pi, vi.fn()).fork(session.runtimeChoice);
    picker.useScope(session);
    expect(picker.value).toEqual(piMuse);
    picker.select({ agent: "claude" });
    picker.select({ agent: "pi" });
    expect(picker.value).toEqual(piMuse);
  });

  it("uses shared harness defaults for a new chat and keeps history isolated until a user pick", () => {
    const defaults: RuntimeDefaults = {
      pi: { model: "muse-ember", thinking: "high" },
      claude: { model: "sonnet", thinking: "high" }
    };
    const persistUser = vi.fn((choice: RuntimeChoice) => {
      defaults[choice.agent] = { model: choice.model, thinking: choice.thinking };
    });
    const root = new RuntimeSelection(loaders, piMuse, vi.fn(), defaults, { persistUser });
    const history: { runtimeChoice: RuntimeChoice; runtimeChoices: RuntimeDefaults } = {
      runtimeChoice: claudeHigh,
      runtimeChoices: { claude: { model: "sonnet", thinking: "high" } }
    };
    const open = root.fork(history.runtimeChoice);
    open.useScope(history);
    expect(open.value).toEqual(claudeHigh);
    expect(defaults.pi).toEqual({ model: "muse-ember", thinking: "high" });

    const created = root.fork(piMuse);
    created.useScope({});
    expect(created.choiceFor("claude")).toEqual(claudeHigh);
    created.pick({ model: "", thinking: "" });
    expect(defaults.pi).toEqual({ model: "", thinking: "" });
  });

  it("does not persist @Agent one-shots or comment personal sends", () => {
    const persistUser = vi.fn();
    const runtime = new RuntimeSelection(loaders, piMuse, vi.fn(), {
      pi: { model: "muse-ember", thinking: "high" },
      claude: { model: "sonnet", thinking: "high" }
    }, { persistUser });
    expect(commentDelivery({ runtime, sendToAgent: false }, "@Claude 改一下")).toEqual(claudeHigh);
    expect(commentDelivery({ runtime, sendToAgent: false }, "只是批注")).toBeUndefined();
    expect(runtime.value).toEqual(piMuse);
    expect(persistUser).not.toHaveBeenCalled();
  });
});

describe("session restore", () => {
  it("prefers the latest runtimeChoice over stale runtimeChoices", () => {
    const session: ChatSession = {
      id: "1", title: "t", updatedAt: 1, messages: [],
      runtimeChoice: piMuse,
      runtimeChoices: { pi: { model: "old", thinking: "low" } }
    };
    expect(resolveSessionRuntimeChoice(session, {
      enabled: enabled(),
      entryChoice: pi,
      choiceFor: agent => ({ agent, model: "", thinking: "" })
    })).toEqual(piMuse);
    expect(session.runtimeChoices?.pi).toEqual({ model: "old", thinking: "low" });
    syncScopeChoice(session);
    expect(session.runtimeChoices?.pi).toEqual({ model: "muse-ember", thinking: "high" });
  });

  it("restores a legacy session engine without rewriting new-chat defaults", async () => {
    const rows = new Map<string, ChatSession>();
    const store = {
      list: async () => [],
      get: async (id: string) => structuredClone(rows.get(id)),
      save: async (session: ChatSession) => { rows.set(session.id, structuredClone(session)); },
      delete: async () => []
    };
    const chat = new VaultChat(store, vi.fn(), vi.fn(), vi.fn());
    chat.newChat(claudeHigh);
    chat.rememberRuntime(piMuse);
    expect(chat.session?.runtimeChoice).toEqual(piMuse);
    expect(chat.session?.runtimeChoices?.pi).toEqual({ model: "muse-ember", thinking: "high" });
    const defaults: RuntimeDefaults = { pi: { model: "kept", thinking: "low" } };
    const settings = normalizeSettings({ defaults, agent: "pi" }) as Settings;
    expect(settings.defaults.pi).toEqual({ model: "kept", thinking: "low" });
  });
});

describe("acceptance regressions", () => {
  it("skips a blank latest chat and seeds from the previous real Muse choice", async () => {
    const blank: ChatSession = {
      id: "blank", title: "新对话", updatedAt: 2, messages: [],
      runtimeChoice: pi, runtimeChoices: {}
    };
    const history: ChatSession = {
      id: "hist", title: "旧对话", updatedAt: 1,
      messages: Array.from({ length: 14 }, (_, i) => ({ id: String(i), role: "user" as const, text: "q", at: i })),
      runtimeChoice: piMuse,
      runtimeChoices: { pi: { model: "deepseek", thinking: "max" } }
    };
    const rows = new Map([[blank.id, blank], [history.id, history]]);
    const chat = new VaultChat({
      list: async () => [{ id: blank.id, title: blank.title, updatedAt: 2 }, { id: history.id, title: history.title, updatedAt: 1 }],
      get: async id => structuredClone(rows.get(id)),
      save: async session => { rows.set(session.id, structuredClone(session)); },
      delete: async () => []
    }, vi.fn(), vi.fn(), vi.fn());
    await chat.init();
    expect(chat.session?.id).toBe("blank");
    expect(sessionHasRememberedChoice(chat.session)).toBe(false);
    const peeked = await chat.peek("hist");
    expect(chat.session?.id).toBe("blank");
    expect(sessionHasRememberedChoice(peeked)).toBe(true);
    const settings = normalizeSettings(undefined);
    expect(seedPreferencesFromHistory(settings, peeked)).toBe(true);
    expect(settings.defaults.pi).toEqual({ model: "muse-ember", thinking: "high" });
    expect(settings.agent).toBe("pi");
    syncScopeChoice(history);
    expect(history.runtimeChoices?.pi).toEqual({ model: "muse-ember", thinking: "high" });
    chat.rememberRuntime(piMuse);
    expect(chat.session?.runtimeChoice).toEqual(piMuse);
  });

  it("does not write the next session choice into the previous scope", () => {
    const a: ChatSession = {
      id: "a", title: "A", updatedAt: 1, messages: [],
      runtimeChoice: piMuse, runtimeChoices: { pi: { model: "muse-ember", thinking: "high" } }
    };
    const b: ChatSession = {
      id: "b", title: "B", updatedAt: 2, messages: [],
      runtimeChoice: claudeHigh, runtimeChoices: { claude: { model: "sonnet", thinking: "high" } }
    };
    let open = a;
    const root = new RuntimeSelection(loaders, pi, vi.fn());
    const picker = root.fork(pi);
    const binder = new ChatRuntimeBinder(
      () => open,
      session => resolveSessionRuntimeChoice(session, {
        enabled: enabled(), entryChoice: pi, choiceFor: agent => root.choiceFor(agent)
      }),
      choice => picker.restore(choice),
      () => picker.value
    );
    const sync = () => {
      const changed = binder.sessionId !== open.id;
      if (changed) picker.useScope(open);
      binder.sync();
    };
    sync();
    picker.select({ agent: "claude" });
    picker.select({ agent: "pi" });
    expect(picker.value).toEqual(piMuse);
    open = b;
    sync();
    expect(picker.value).toEqual(claudeHigh);
    expect(a.runtimeChoices?.pi).toEqual({ model: "muse-ember", thinking: "high" });
    expect(a.runtimeChoice).toEqual(piMuse);
    picker.select({ agent: "pi" });
    picker.select({ agent: "claude" });
    expect(picker.value).toEqual(claudeHigh);
    open = a;
    sync();
    expect(picker.value).toEqual(piMuse);
    expect(b.runtimeChoices?.claude).toEqual({ model: "sonnet", thinking: "high" });
    expect(b.runtimeChoice).toEqual(claudeHigh);
  });

  it("keeps root memory aligned after a user pick and ignores catalog or settings engine switches", async () => {
    const defaults: RuntimeDefaults = { pi: { model: "", thinking: "" }, claude: { model: "sonnet", thinking: "high" } };
    const persistUser = vi.fn((choice: RuntimeChoice) => {
      defaults[choice.agent] = { model: choice.model, thinking: choice.thinking };
      root.adopt(choice);
    });
    const root = new RuntimeSelection(loaders, pi, vi.fn(), defaults, { persistUser });
    const chat = root.fork(pi);
    chat.pick(piMuse);
    expect(root.value).toEqual(piMuse);
    expect(root.choiceFor("pi")).toEqual(piMuse);
    expect(defaults.pi).toEqual({ model: "muse-ember", thinking: "high" });

    persistUser.mockClear();
    await chat.load(true, "pi");
    expect(persistUser).not.toHaveBeenCalled();
    expect(defaults.pi).toEqual({ model: "muse-ember", thinking: "high" });

    root.adopt({ agent: "claude", model: defaults.claude!.model, thinking: defaults.claude!.thinking });
    expect(defaults.pi).toEqual({ model: "muse-ember", thinking: "high" });
    expect(root.choiceFor("pi")).toEqual(piMuse);

    const settings = normalizeSettings({
      agent: "claude",
      entryAgents: { chat: "claude", comment: "inherit", slash: "inherit" },
      defaults: { claude: { model: "opus", thinking: "max" }, pi: { model: "muse-ember", thinking: "high" } }
    });
    expect(settings.agent).toBe("claude");
    expect(settings.entryAgents.chat).toBe("claude");
  });

  it("keeps an explicit CLI default from an existing settings file", () => {
    const preserved = normalizeSettings({ agent: "pi", defaults: { pi: { model: "", thinking: "" } } });
    expect(preserved.defaults.pi).toEqual({ model: "", thinking: "" });
    expect(preserved.model).toBe("");
    expect(preserved.thinking).toBe("");
  });
});
