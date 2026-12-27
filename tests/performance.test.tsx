/** @vitest-environment happy-dom */
import { options, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { ChatStore } from "../src/core/chatStore";
import { CommentStore } from "../src/core/commentStore";
import { PluginStorage } from "../src/core/storage";
import { threeWayMerge } from "../src/core/threeWayMerge";
import { VaultChat } from "../src/core/vaultChatRunner";
import { Comments } from "../src/core/comments";
import { message } from "../src/core/types";
import { RuntimeDiscovery } from "../src/runtime/runtimeDiscovery";
import { resetNodeCommandCache, resolveNodeCommand } from "../src/runtime/nodeBinary";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { ChatView, type ChatProps } from "../src/ui/chat";
import { dayLabel, MarkdownBlock, ReplyBody, sameLocalDay } from "../src/ui/reply";
import { loadPlugin } from "./pluginHost";
import { revealQuoteSource } from "../src/ui/quoteDraft";
import { Draft } from "../src/ui/shared";

it("retries failed probes after 15 seconds and keeps successful probes for five minutes", async () => {
  let now = 0;
  const version = vi.fn(async () => "1").mockRejectedValueOnce(new Error("missing"));
  const discovery = new RuntimeDiscovery({ ttlMs: 300_000, now: () => now, version,
    directories: async () => [], executable: async () => true, platform: "linux" });
  await expect(discovery.detect("/bin/pi")).rejects.toThrow("missing");
  now = 14_999;
  await expect(discovery.detect("/bin/pi")).rejects.toThrow("missing");
  expect(version).toHaveBeenCalledTimes(1);
  now++;
  const result = await discovery.detect("/bin/pi");
  now += 299_999;
  expect(await discovery.detect("/bin/pi")).toBe(result);
  now++;
  await discovery.detect("/bin/pi");
  expect(version).toHaveBeenCalledTimes(3);
});

it("shares Electron node probes by PATH, retries errors and resets explicitly", async () => {
  const original = Object.getOwnPropertyDescriptor(process.versions, "electron");
  Object.defineProperty(process.versions, "electron", { configurable: true, value: "test" });
  const detect = vi.spyOn(RuntimeDiscovery.prototype, "detect")
    .mockResolvedValue({ binary: "/bin/node", version: "20", env: {} }).mockRejectedValueOnce(new Error("missing"));
  try {
    await expect(resolveNodeCommand({ PATH: "/a" })).rejects.toThrow("missing");
    await Promise.all([resolveNodeCommand({ PATH: "/a" }), resolveNodeCommand({ Path: "/a" })]);
    expect(await resolveNodeCommand({ PATH: "/a" })).toBe("/bin/node");
    expect(detect).toHaveBeenCalledTimes(2);
    await resolveNodeCommand({ PATH: "/b" });
    resetNodeCommandCache();
    await resolveNodeCommand({ PATH: "/b" });
    expect(detect).toHaveBeenCalledTimes(4);
  } finally {
    detect.mockRestore();
    resetNodeCommandCache();
    if (original) Object.defineProperty(process.versions, "electron", original);
    else Reflect.deleteProperty(process.versions, "electron");
  }
});

it("does not publish edits to an uncommented note", async () => {
  const comments = new Comments({
    get: async () => ({ id: "n", threads: [] }), save: vi.fn(), rename: vi.fn(), delete: vi.fn()
  }, { read: async () => "", update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("n.md");
  const listener = vi.fn();
  comments.subscribe(listener);
  const before = comments.contentRevision;
  comments.contentsEdited();
  expect(comments.contentRevision).toBe(before);
  expect(listener).not.toHaveBeenCalled();
  comments.dispose();
});

it("refreshes mounted reading layers on contentsEdited without rescanning toolbar actions", async () => {
  const Plugin = await loadPlugin();
  const plugin = new Plugin();
  const comments = new Comments({
    get: async () => ({ id: "n", threads: [] }), save: vi.fn(), rename: vi.fn(), delete: vi.fn()
  }, { read: async () => "", update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("n.md");
  try {
    comments.startDraft({ quote: "q", prefix: "", suffix: "", offsetHint: 0, status: "anchored" });
    plugin.comments = comments;
    plugin.syncCommentActions = vi.fn();
    plugin.syncReading = vi.fn();
    plugin.syncCommentViews();
    const refresh = vi.fn();
    plugin.readings.set({}, { refresh });
    comments.subscribe(() => plugin.syncCommentViews(false));
    comments.contentsEdited();
    expect(refresh).toHaveBeenCalledOnce();
    expect(plugin.syncCommentActions).toHaveBeenCalledOnce();
  } finally { comments.dispose(); }
});

it("groups local dates consistently across midnight, month and year changes", () => {
  const base = new Date(2025, 11, 31, 23, 59).getTime();
  for (const minutes of [-2880, -60, 0, 1, 1441, 4320]) {
    const time = base + minutes * 60_000;
    expect(sameLocalDay(base, time)).toBe(dayLabel(base, base) === dayLabel(time, base));
  }
});

it("windows chat history, preserves scroll position and skips idle and streaming history renders", () => {
  const messages = Array.from({ length: 82 }, (_, i) => message(i % 2 ? "assistant" : "user", String(i)));
  messages.forEach((m, i) => {
    if (m.role === "user") m.replyId = messages[i + 1]!.id;
    else m.status = "done";
  });
  let publish!: () => void;
  const chat = { session: { id: "s", messages }, queue: [], active: undefined as { chatId: string } | undefined,
    subscribe(fn: () => void) { publish = fn; return () => {}; } };
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const host = document.body.appendChild(document.createElement("div"));
  const rows = () => host.querySelectorAll(".miao-message");
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe(el: Element) { if (el.classList.contains("miao-chat-log")) resize = this.callback; }
    disconnect() {}
  });
  const original = options.diffed;
  let renders = 0;
  options.diffed = node => { if (node.type === ReplyBody) renders++; original?.(node); };
  try {
    act(() => render(<ChatView chat={chat as unknown as ChatProps["chat"]} shape="expanded" setShape={vi.fn()}
      currentNote={() => undefined} openFile={vi.fn()} draft={new Draft()} runtime={runtime}
      actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
    expect(rows()).toHaveLength(40);
    expect(rows()[0]?.getAttribute("data-miao-message")).toBe(messages[42]!.id);
    renders = 0;
    act(publish);
    expect(renders).toBe(0);
    const log = host.querySelector<HTMLElement>(".miao-chat-log")!;
    Object.defineProperty(log, "scrollHeight", { get: () => rows().length * 100 });
    expect(rows()[0]?.previousElementSibling?.textContent).toBe(dayLabel(messages[42]!.at));
    Object.defineProperty(log, "clientHeight", { value: 500 });
    log.getBoundingClientRect = () => new DOMRect(0, 20, 300, 500);
    const first = rows()[0]!;
    let extra = 0;
    first.getBoundingClientRect = () => new DOMRect(0, 20 + [...rows()].indexOf(first) * 100 + extra - log.scrollTop, 300, 100);
    log.scrollTop = 50;
    act(() => { log.dispatchEvent(new Event("scroll")); });
    expect(rows()).toHaveLength(80);
    expect(log.scrollTop).toBe(4050);
    extra = 75;
    act(resize);
    expect(log.scrollTop).toBe(4125);
    const top = rows()[0];
    messages.push(message("user", "next"), message("assistant", "answer"));
    act(publish);
    expect(rows()[0]).toBe(top);
    expect(rows()).toHaveLength(82);
    act(() => host.querySelector<HTMLButtonElement>(".miao-earlier")!.click());
    expect(rows()).toHaveLength(84);
    chat.active = { chatId: "s" };
    const live = messages.at(-1)!;
    live.status = undefined;
    act(publish);
    renders = 0;
    live.text += " more";
    act(publish);
    expect(renders).toBe(1);
    chat.session.id = "other";
    act(publish);
    expect(rows()).toHaveLength(40);
  } finally {
    options.diffed = original;
    vi.unstubAllGlobals();
    act(() => render(null, host));
    host.remove();
  }
});

it("previews offscreen markdown and renders once on intersection", () => {
  const host = document.createElement("div");
  host.className = "miao-chat-log";
  Object.defineProperty(host, "clientHeight", { value: 500 });
  let intersect!: () => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) {
      intersect = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe() {}
    disconnect() {}
  });
  let ready!: () => void;
  const markdown = vi.fn((_: string, el: HTMLElement, source: string, done?: () => void) => {
    el.textContent = source;
    ready = done!;
    return () => {};
  });
  try {
    act(() => {
      render(<MarkdownBlock lazy text="preview" source="rendered" actions={{ markdown, attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host);
      expect(host.textContent).toBe("preview");
      expect(host.querySelector(".markdown-rendered[hidden]")).toBeTruthy();
    });
    expect(host.textContent).toBe("preview");
    expect(markdown).not.toHaveBeenCalled();
    act(intersect);
    act(intersect);
    expect(markdown).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".miao-markdown:not([hidden])")?.textContent).toBe("preview");
    act(ready);
    expect(host.textContent).toBe("rendered");
  } finally {
    act(() => render(null, host));
    vi.unstubAllGlobals();
  }
});

it("reveals old findings and quoted rows, keeping missing messages unread", async () => {
  const Plugin = await loadPlugin();
  const plugin = new Plugin();
  const chat = new VaultChat({ list: async () => [], get: async () => undefined, save: vi.fn(), delete: async () => [] },
    vi.fn(), vi.fn(), vi.fn());
  chat.newChat(undefined, undefined, false);
  const { id, messages } = chat.session!;
  messages.push(...Array.from({ length: 100 }, (_, i) => message("user", "row " + i)));
  messages[3]!.text = "row3";
  const host = document.body.appendChild(document.createElement("div"));
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  const row = (i: number) => host.querySelector(`[data-miao-message="${messages[i]!.id}"]`);
  const mount = () => act(() => render(<ChatView chat={chat} shape="expanded" setShape={vi.fn()}
      currentNote={() => undefined} openFile={vi.fn()} draft={new Draft()} runtime={runtime}
      actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
  try {
    mount();
    plugin.chat = chat;
    plugin.setShape = vi.fn();
    plugin.companion = { seen: vi.fn() };
    expect(row(25)).toBeNull();
    const finding = { kind: "chat", target: id, message: messages[25]!.id };
    const jump = plugin.chatProps().companion.jump;
    jump(finding);
    await vi.waitFor(() => expect(plugin.companion.seen).toHaveBeenCalledWith(finding));
    expect(row(21)).toBeTruthy();
    expect(row(20)).toBeNull();
    expect(scroll.mock.contexts).toContain(row(25));
    expect(chat.revealRequest).toBeUndefined();
    act(() => render(null, host));
    scroll.mockClear();
    mount();
    expect(row(25)).toBeNull();
    expect(scroll).not.toHaveBeenCalled();
    const mounted = row(90)!;
    mounted.innerHTML = "<p>first</p><p>second</p>";
    expect(revealQuoteSource(document, { messageId: messages[90]!.id, excerpt: "first second" }, "first second", row(95))).toBe(true);
    expect(mounted.classList.contains("miao-quote-flash")).toBe(true);
    expect(scroll.mock.contexts).toContain(mounted);
    expect(row(3)).toBeNull();
    act(() => { expect(revealQuoteSource(document, { messageId: messages[3]!.id, excerpt: "row 3" }, "row 3", row(90))).toBe(true); });
    await vi.waitFor(() => expect(row(3)?.classList.contains("miao-quote-flash")).toBe(true));
    expect(scroll.mock.contexts).toContain(row(3));
    const log = host.querySelector<HTMLElement>(".miao-chat-log")!;
    Object.defineProperties(log, { clientHeight: { value: 500 }, scrollHeight: { value: 5000 } });
    log.scrollTop = 1500;
    act(() => { log.dispatchEvent(new Event("scroll")); });
    expect(host.querySelector(".miao-latest")).toBeTruthy();
    scroll.mockImplementationOnce(() => { log.scrollTop = 4490; });
    act(() => chat.requestReveal(id, messages[99]!.id));
    act(() => { log.dispatchEvent(new Event("scroll")); });
    expect(host.querySelector(".miao-latest")).toBeNull();
    const requests = vi.spyOn(chat, "requestReveal");
    jump({ ...finding, message: "deleted" });
    await vi.waitFor(() => expect(requests).toHaveBeenCalledWith(id, "deleted"));
    await vi.waitFor(() => expect(chat.revealRequest).toBeUndefined());
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    expect(plugin.companion.seen).toHaveBeenCalledOnce();
  } finally {
    scroll.mockRestore();
    act(() => render(null, host));
    host.remove();
    chat.dispose();
  }
});

it("starts snapshot and history binding while the first save is still pending", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const save = vi.fn(() => pending);
  const snapshot = vi.fn(async () => { await pending; return new Map<string, string | undefined>(); });
  const bind = vi.fn(async () => { await pending; return undefined; });
  const execute = vi.fn(async () => {});
  const chat = new VaultChat(
    { list: async () => [], get: async () => undefined, save, delete: async () => [] },
    execute, vi.fn(), vi.fn(), { snapshot, disk: vi.fn(), resolveTarget: vi.fn(), removeCreated: vi.fn(), update: vi.fn() }, bind
  );
  try {
    const choice = { agent: "pi" as const, model: "", thinking: "" };
    chat.newChat(choice, undefined, false);
    chat.send("hello", [], undefined, choice);
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(bind).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(chat.active).toBeUndefined(), { interval: 1 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(2);
  } finally {
    finish();
    chat.dispose();
  }
});

it("skips pinned changes during prepend and tracks the new reading row through delayed reflow", () => {
  const messages = Array.from({ length: 120 }, (_, i) => message("user", String(i)));
  messages[10] = { ...message("assistant", "edit"), status: "done", fileUndo: [{ path: "a.md", before: "", after: "a" }] };
  const chat = { session: { id: "s", messages }, queue: [], subscribe: () => () => {} };
  const host = document.body.appendChild(document.createElement("div"));
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe(el: Element) { if (el.classList.contains("miao-chat-log")) resize = this.callback; }
    disconnect() {}
  });
  vi.useFakeTimers();
  try {
    act(() => render(<ChatView chat={chat as unknown as VaultChat} shape="expanded" setShape={vi.fn()}
      currentNote={() => undefined} openFile={vi.fn()} draft={new Draft()} runtime={runtime}
      actions={{ attach: vi.fn(), remove: vi.fn(), report: vi.fn() }} />, host));
    const log = host.querySelector<HTMLElement>(".miao-chat-log")!;
    const rows = () => [...log.querySelectorAll<HTMLElement>("[data-miao-message]")];
    Object.defineProperties(log, { clientHeight: { value: 500 }, scrollHeight: { get: () => rows().length * 100 } });
    log.getBoundingClientRect = () => new DOMRect(0, 20, 300, 500);
    let extra = 0;
    const layout = () => rows().forEach((row, i) => {
      row.getBoundingClientRect = () => new DOMRect(0, 20 + rows().indexOf(row) * 100 + (i >= 44 ? extra : 0) - log.scrollTop, 300, 100);
    });
    // Only the pinned change is visible. Repeated scroll events must not page history.
    rows().forEach((row, i) => {
      row.getBoundingClientRect = () => new DOMRect(0, 20 + i * 800 - log.scrollTop, 300, i ? 100 : 800);
    });
    for (const top of [100, 50, 0]) {
      log.scrollTop = top;
      act(() => { log.dispatchEvent(new Event("scroll")); });
      expect(rows()).toHaveLength(41);
    }
    act(() => host.querySelector<HTMLButtonElement>(".miao-earlier")!.click());
    expect(rows()).toHaveLength(81);
    layout();
    expect(rows()[0]?.closest("[data-miao-pinned]")).toBeTruthy();
    const first = rows()[1]!;
    act(() => host.querySelector<HTMLButtonElement>(".miao-earlier")!.click());
    expect(first.getBoundingClientRect().top).toBe(120);
    expect(log.scrollTop).toBe(3900);
    layout();
    act(() => { log.dispatchEvent(new Event("scroll")); });
    log.scrollTop = 4450;
    act(() => { log.dispatchEvent(new Event("scroll")); });
    vi.advanceTimersByTime(750);
    extra = 90;
    act(resize);
    expect(rows()[44]!.getBoundingClientRect().top).toBe(-30);
    expect(log.scrollTop).toBe(4540);
    act(() => { log.dispatchEvent(new Event("scroll")); });
    host.remove();
    extra += 40;
    act(resize);
    expect(log.scrollTop).toBe(4540);
    document.body.appendChild(host);
    act(resize);
    expect(log.scrollTop).toBe(4580);
  } finally {
    act(() => render(null, host));
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("rejects ambiguous duplicate suffixes during a three-way merge", () => {
  expect(threeWayMerge("A\nx\n", "A\nx\nC\n", "x\nB\nx\n").kind).toBe("conflict");
});

it("retains intervening writes from another chat and comment store instance", async () => {
  const files = new Map<string, string>();
  const storage = new PluginStorage({
    exists: async path => files.has(path), read: async path => files.get(path)!,
    write: async (path, value) => { files.set(path, value); },
    mkdir: vi.fn(), remove: vi.fn(), writeBinary: vi.fn(),
  }, "test");
  const a = new ChatStore(storage), b = new ChatStore(storage);
  const c = new CommentStore(storage), d = new CommentStore(storage);
  for (const [id, chats, comments] of [["one", a, c], ["two", b, d], ["three", a, c]] as const) {
    await chats.save({ id, title: id, updatedAt: 1, messages: [] });
    await comments.save(id, []);
  }
  expect((await new ChatStore(storage).list()).map(entry => entry.id).sort()).toEqual(["one", "three", "two"]);
  for (const id of ["one", "two", "three"]) expect(await new CommentStore(storage).get(id)).toBeDefined();
});
