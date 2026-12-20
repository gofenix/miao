import { describe, expect, it, vi } from "vitest";
import { VaultChat } from "../src/core/vaultChatRunner";
import type { ChatSession } from "../src/core/types";
import { supportsSteer, ChatRuntimeBinder, choiceEquals, resolveSessionRuntimeChoice } from "../src/runtime/chatRuntimeBind";
import { RuntimeSelection, type AgentKind, type RuntimeChoice } from "../src/runtime/runtimeSelection";
import type { TurnRequest } from "../src/runtime/runTurn";

const pi = { agent: "pi" as const, model: "", thinking: "" };
const claudeHigh = { agent: "claude" as const, model: "sonnet", thinking: "high" };
const codexMed = { agent: "codex" as const, model: "gpt", thinking: "medium" };

function enabled(all = true): Partial<Record<AgentKind, boolean>> {
  return { pi: all, claude: all, codex: all, agy: all, opencode: all };
}

describe("resolveSessionRuntimeChoice", () => {
  it("prefers stored runtimeChoice over runtimeAgent", () => {
    const session: ChatSession = {
      id: "1", title: "t", updatedAt: 1, messages: [],
      runtimeAgent: "pi", runtimeChoice: claudeHigh
    };
    expect(resolveSessionRuntimeChoice(session, {
      enabled: enabled(),
      entryChoice: pi,
      choiceFor: agent => ({ agent, model: "fallback", thinking: "" })
    })).toEqual(claudeHigh);
  });

  it("falls back to choiceFor(runtimeAgent) for legacy sessions", () => {
    const session: ChatSession = {
      id: "1", title: "t", updatedAt: 1, messages: [], runtimeAgent: "codex"
    };
    expect(resolveSessionRuntimeChoice(session, {
      enabled: enabled(),
      entryChoice: pi,
      choiceFor: agent => ({ agent, model: "x", thinking: "low" })
    })).toEqual({ agent: "codex", model: "x", thinking: "low" });
  });

  it("uses entry defaults for new/empty sessions without a stored choice", () => {
    expect(resolveSessionRuntimeChoice(
      { id: "n", title: "新对话", updatedAt: 1, messages: [] },
      { enabled: enabled(), entryChoice: claudeHigh, choiceFor: () => pi }
    )).toEqual(claudeHigh);
  });

  it("skips disabled stored agents and entry-falls back", () => {
    const session: ChatSession = {
      id: "1", title: "t", updatedAt: 1, messages: [],
      runtimeChoice: claudeHigh, runtimeAgent: "claude"
    };
    expect(resolveSessionRuntimeChoice(session, {
      enabled: { pi: true, claude: false, codex: true },
      entryChoice: pi,
      choiceFor: () => codexMed
    })).toEqual(pi);
  });
});

describe("ChatRuntimeBinder", () => {
  it("does not reset selection across streaming publishes on the same session", () => {
    let session: ChatSession = {
      id: "a", title: "对话", updatedAt: 1, messages: [{ id: "1", role: "user", text: "hi", at: 1 }],
      runtimeAgent: "pi", runtimeChoice: pi
    };
    let current: RuntimeChoice = { ...pi };
    const apply = vi.fn((choice: RuntimeChoice) => { current = { ...choice }; });
    const binder = new ChatRuntimeBinder(
      () => session,
      s => resolveSessionRuntimeChoice(s, {
        enabled: enabled(),
        entryChoice: pi,
        choiceFor: agent => ({ agent, model: "", thinking: "" })
      }),
      apply,
      () => current
    );
    binder.sync();
    expect(apply).not.toHaveBeenCalled();
    // User picks Claude while Pi is still the last runner agent.
    current = { ...claudeHigh };
    session = { ...session, runtimeChoice: claudeHigh };
    for (let i = 0; i < 8; i++) binder.sync();
    expect(apply).not.toHaveBeenCalled();
    expect(current).toEqual(claudeHigh);
  });

  it("restores the full choice when switching back to a native session", () => {
    const sessions: Record<string, ChatSession> = {
      a: { id: "a", title: "A", updatedAt: 1, messages: [], runtimeChoice: claudeHigh },
      b: { id: "b", title: "B", updatedAt: 2, messages: [], runtimeChoice: codexMed }
    };
    let open = sessions.a;
    let current: RuntimeChoice = { ...pi };
    const apply = vi.fn((choice: RuntimeChoice) => { current = { ...choice }; });
    const binder = new ChatRuntimeBinder(
      () => open,
      s => resolveSessionRuntimeChoice(s, {
        enabled: enabled(), entryChoice: pi, choiceFor: agent => ({ agent, model: "", thinking: "" })
      }),
      apply,
      () => current
    );
    binder.sync();
    expect(current).toEqual(claudeHigh);
    open = sessions.b;
    binder.sync();
    expect(current).toEqual(codexMed);
    open = sessions.a;
    binder.sync();
    expect(current).toEqual(claudeHigh);
    expect(apply).toHaveBeenCalledTimes(3);
  });
});

describe("VaultChat runtime locking", () => {
  it("keeps the pre-chat selection from the first publish even with a one-shot mention", async () => {
    const run = vi.fn(async (_request: TurnRequest) => {});
    const chat = new VaultChat({
      list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => []
    }, run, vi.fn(), vi.fn());
    const seen: (RuntimeChoice | undefined)[] = [];
    chat.subscribe(() => seen.push(chat.session?.runtimeChoice));
    chat.send("@codex hello", [], undefined, codexMed, claudeHigh);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.calls[0]?.[0].runtime).toEqual(codexMed);
    expect(seen.length).toBeGreaterThan(0);
    for (const choice of seen) expect(choice).toEqual(claudeHigh);
  });

  it("locks queue item choice at enqueue and keeps @ one-shot off the remembered selector", async () => {
    const turns: TurnRequest[] = [];
    let release: (() => void) | undefined;
    const rows = new Map<string, ChatSession>();
    const chat = new VaultChat({
      list: async () => [],
      get: async id => rows.get(id),
      save: async session => { rows.set(session.id, structuredClone(session)); },
      delete: async () => []
    }, async (req, observer) => {
      turns.push(req);
      if (turns.length === 1) await new Promise<void>(resolve => { release = resolve; });
      observer.session("sid");
      observer.event({ type: "text", delta: "ok" });
    }, vi.fn(), vi.fn());

    chat.newChat();
    chat.rememberRuntime(pi);
    chat.send("first", [], undefined, pi);
    await vi.waitFor(() => expect(turns.length).toBe(1));
    expect(chat.active).toBeTruthy();
    expect(turns[0]?.runtime).toEqual(pi);

    // Switch next-message selector while streaming — must not rewrite the active turn.
    chat.rememberRuntime(claudeHigh);
    expect(chat.session?.runtimeChoice).toEqual(claudeHigh);
    expect(turns[0]?.runtime).toEqual(pi);

    // Queue with locked Codex choice, then @Claude one-shot after.
    chat.send("queued", [], undefined, codexMed);
    expect(chat.queue[0]?.runtime).toEqual(codexMed);

    release?.();
    await vi.waitFor(() => expect(turns.length).toBe(2));
    expect(turns[1]?.runtime).toEqual(codexMed);

    // @ one-shot should not overwrite remembered next-message choice.
    chat.send("@Claude 单条", [], undefined, { agent: "claude", model: "shot", thinking: "max" });
    await vi.waitFor(() => expect(turns.length).toBe(3));
    expect(turns[2]?.runtime).toEqual({ agent: "claude", model: "shot", thinking: "max" });
    expect(chat.session?.runtimeChoice).toEqual(claudeHigh);
  });

  it("rememberRuntime persists without publishing on the hot path", () => {
    const chat = new VaultChat({
      list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => []
    }, async () => {}, vi.fn(), vi.fn());
    chat.newChat();
    const ticks = vi.fn();
    chat.subscribe(ticks);
    ticks.mockClear();
    chat.rememberRuntime(claudeHigh);
    expect(ticks).not.toHaveBeenCalled();
    expect(chat.session?.runtimeChoice).toEqual(claudeHigh);
    chat.rememberRuntime(claudeHigh);
    expect(choiceEquals(chat.session!.runtimeChoice!, claudeHigh)).toBe(true);
  });
});

describe("async catalog load does not clobber fork selection", () => {
  it("keeps a forked chat choice when the parent catalog finishes loading", async () => {
    let resolveLoad!: (value: { models: { id: string; name: string; efforts: string[] }[]; defaultEfforts: string[] }) => void;
    const loader = () => new Promise<{ models: { id: string; name: string; efforts: string[] }[]; defaultEfforts: string[] }>(resolve => {
      resolveLoad = resolve;
    });
    const parent = new RuntimeSelection(
      { pi: loader, claude: loader },
      pi,
      vi.fn(),
      { claude: { model: "default-c", thinking: "low" } }
    );
    const chat = parent.fork(pi);
    chat.select({ agent: "claude", model: "sonnet", thinking: "high" });
    const pending = chat.load();
    // User keeps editing while load is in flight.
    chat.select({ thinking: "max" });
    resolveLoad({
      models: [{ id: "sonnet", name: "Sonnet", efforts: ["low", "high", "max"] }],
      defaultEfforts: ["low", "high", "max"]
    });
    await pending;
    expect(chat.value).toEqual({ agent: "claude", model: "sonnet", thinking: "max" });
    expect(parent.value).toEqual(pi);
  });
});

it("restores per-engine chat picks after a reload and does not copy them into a blank new chat", async () => {
  const rows = new Map<string, ChatSession>();
  const store = {
    list: async () => [], get: async (id: string) => structuredClone(rows.get(id)),
    save: async (session: ChatSession) => { rows.set(session.id, structuredClone(session)); }, delete: async () => []
  };
  const load = async () => ({ models: [], defaultEfforts: ["medium", "high"] });
  const root = new RuntimeSelection({ pi: load, claude: load, codex: load }, pi, vi.fn());
  const chat = new VaultChat(store, vi.fn(), vi.fn(), vi.fn());
  const picker = root.fork(pi, choice => chat.rememberRuntime(choice));
  picker.select(claudeHigh);
  picker.select(pi);
  chat.newChat(pi, picker.choices);
  const first = chat.session!.id;
  picker.useScope(chat.session);
  picker.select(codexMed);
  picker.select(pi);
  const reopened = new VaultChat(store, vi.fn(), vi.fn(), vi.fn());
  await reopened.select(first);
  const restored = root.fork(reopened.session!.runtimeChoice!);
  restored.useScope(reopened.session);
  expect(restored.choiceFor("claude")).toEqual(claudeHigh);
  restored.select({ agent: "codex" });
  expect(restored.value).toEqual(codexMed);
  restored.select(pi);
  reopened.newChat(pi);
  restored.useScope(reopened.session);
  expect(restored.choiceFor("codex")).toEqual({ agent: "codex", model: "", thinking: "" });
  expect(restored.choiceFor("claude").model).toBe("");
});

it("does not offer live steering for OpenCode", () => {
  expect(supportsSteer("opencode")).toBe(false);
  expect(supportsSteer("opencode", "acp:session")).toBe(false);
});
