/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "preact";
import { act } from "preact/test-utils";
import { MissingCliError, RuntimeSelection, type RuntimeCatalogSnapshot } from "../src/runtime/runtimeSelection";
import { RuntimeSelector } from "../src/ui/runtimeSelector";

const bigCatalog: RuntimeCatalogSnapshot = {
  models: [
    { id: "short", name: "Short", provider: "local", efforts: ["low", "medium"] },
    { id: "super-relay/ark/kuka-t[1m]", name: "Kuka-T", provider: "relay", efforts: ["high", "xhigh", "max"] },
    { id: "super-relay/ark/other-t[1m]", name: "Other-T", provider: "relay", efforts: ["low"] },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `bulk/model-${i}`, name: `Model ${i}`, provider: "bulk", efforts: ["medium"] as string[]
    }))
  ],
  defaultEfforts: ["low", "medium", "high"]
};

function mount(runtime: RuntimeSelection, width = 900) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 700 });
  const host = document.createElement("div");
  document.body.append(host);
  act(() => { render(<RuntimeSelector runtime={runtime} />, host); });
  return host;
}

function open(host: HTMLElement) {
  const trigger = host.querySelector("button.miao-pill") as HTMLButtonElement;
  act(() => { trigger.click(); });
  return document.querySelector(".miao-runtime-panel") as HTMLElement;
}

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  document.body.replaceChildren();
});

describe("RuntimeSelector continuous panel", () => {
  it("stays open across three consecutive picks and applies the choice to the runner selection", async () => {
    const parent = new RuntimeSelection(
      { pi: async () => bigCatalog, claude: async () => bigCatalog, codex: async () => bigCatalog, agy: async () => bigCatalog, opencode: async () => bigCatalog },
      { agent: "pi", model: "", thinking: "" },
      vi.fn(),
      { claude: { model: "", thinking: "" } }
    );
    await parent.load();
    const chat = parent.fork({ agent: "pi", model: "", thinking: "" });
    const host = mount(chat);
    const panel = open(host);
    expect(panel).toBeTruthy();
    expect(panel.classList.contains("is-narrow")).toBe(false);
    expect(panel.querySelector(".miao-runtime-models .miao-runtime-partner")?.textContent).toBe("Pi");
    expect(panel.querySelector(".miao-runtime-header .miao-runtime-partner")).toBeNull();

    const agents = [...panel.querySelectorAll(".miao-runtime-agent")] as HTMLButtonElement[];
    expect(agents.map(btn => btn.getAttribute("aria-label"))).toEqual(["Pi", "Claude Code", "Codex", "Antigravity", "OpenCode"]);
    act(() => { agents[3]!.click(); });
    expect(chat.value.agent).toBe("agy");
    expect(document.querySelector(".miao-runtime-models .miao-runtime-partner")?.textContent).toBe("Antigravity");
    act(() => { agents[4]!.click(); });
    expect(chat.value.agent).toBe("opencode");
    expect(agents[4]!.getAttribute("aria-selected")).toBe("true");

    act(() => { agents[1]!.click(); });
    expect(chat.value.agent).toBe("claude");
    expect(document.querySelector(".miao-runtime-panel")).toBeTruthy();

    await act(async () => { await chat.load(); });
    const models = [...document.querySelectorAll(".miao-runtime-models .miao-menu-item")] as HTMLButtonElement[];
    const kuka = models.find(el => (el.getAttribute("title") ?? "").includes("kuka-t"));
    act(() => { (kuka ?? models[1])!.click(); });
    expect(chat.value.model).toBeTruthy();
    expect(document.querySelector(".miao-runtime-panel")).toBeTruthy();

    const thinking = [...document.querySelectorAll(".miao-runtime-thinking .miao-menu-item")] as HTMLButtonElement[];
    expect(thinking.length).toBeGreaterThan(1);
    act(() => { thinking[thinking.length - 1]!.click(); });
    expect(chat.value.thinking).toBeTruthy();
    expect(document.querySelector(".miao-runtime-panel")).toBeTruthy();

    const chosen = chat.value;
    act(() => { agents[0]!.click(); });
    act(() => { agents[2]!.click(); });
    act(() => { agents[1]!.click(); });
    expect(document.querySelector(".miao-runtime-panel")).toBeTruthy();
    expect(chat.value).toEqual(chosen);
  });

  it("closes on Escape and outside pointer, and stacks on a truly narrow window", async () => {
    const parent = new RuntimeSelection(
      { pi: async () => bigCatalog, claude: async () => bigCatalog },
      { agent: "pi", model: "", thinking: "" },
      vi.fn()
    );
    await parent.load();
    const host = mount(parent.fork(parent.value), 360);
    const panel = open(host);
    expect(panel.classList.contains("is-narrow")).toBe(true);
    expect(document.activeElement).toBe(panel.querySelector(".miao-model-search"));

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector(".miao-runtime-panel")).toBeNull();
    expect(document.activeElement).toBe(host.querySelector("button.miao-pill"));

    open(host);
    expect(document.querySelector(".miao-runtime-panel")).toBeTruthy();
    act(() => {
      document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(document.querySelector(".miao-runtime-panel")).toBeNull();
  });

  it("filters a large catalog locally and keeps long ids in the title for disambiguation", async () => {
    const parent = new RuntimeSelection(
      { pi: async () => bigCatalog },
      { agent: "pi", model: "", thinking: "" },
      vi.fn()
    );
    await parent.load();
    const host = mount(parent.fork(parent.value));
    open(host);
    const search = document.querySelector(".miao-model-search") as HTMLInputElement;
    expect(search).toBeTruthy();
    act(() => {
      search.value = "kuka";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const rows = [...document.querySelectorAll(".miao-runtime-models .miao-menu-item")] as HTMLButtonElement[];
    expect(document.querySelector(".miao-runtime-source")).toBeNull();
    expect(document.querySelector(".miao-runtime-models .miao-menu-subtext")?.textContent).toContain("relay");
    expect(rows.some(row => row.getAttribute("aria-label") === "super-relay/ark/kuka-t[1m]")).toBe(true);
    expect(rows.every(row => {
      const tip = row.getAttribute("aria-label") ?? "";
      return tip.toLowerCase().includes("kuka") || (row.textContent ?? "").toLowerCase().includes("kuka");
    })).toBe(true);
  });

  it("selects a filtered model with arrows and Enter, then closes and restores focus", async () => {
    const parent = new RuntimeSelection(
      { pi: async () => bigCatalog },
      { agent: "pi", model: "", thinking: "" },
      vi.fn()
    );
    await parent.load();
    const chat = parent.fork(parent.value);
    const host = mount(chat);
    open(host);
    const search = document.querySelector(".miao-model-search") as HTMLInputElement;
    act(() => {
      search.value = "kuka";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
    expect(document.querySelector('.miao-model-list [aria-selected="true"]')?.getAttribute("aria-label")).toContain("kuka-t");
    act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(chat.value.model).toBe("super-relay/ark/kuka-t[1m]");
    expect(document.querySelector(".miao-runtime-panel")).toBeNull();
  });

  it("toggling the trigger closes without changing the committed choice", async () => {
    const parent = new RuntimeSelection(
      { pi: async () => bigCatalog },
      { agent: "pi", model: "short", thinking: "medium" },
      vi.fn()
    );
    await parent.load();
    const chat = parent.fork(parent.value);
    const host = mount(chat);
    open(host);
    const trigger = host.querySelector("button.miao-pill") as HTMLButtonElement;
    act(() => { trigger.click(); });
    expect(document.querySelector(".miao-runtime-panel")).toBeNull();
    expect(chat.value).toEqual({ agent: "pi", model: "short", thinking: "medium" });
  });
});

it("remembers local model choices across widget redraws without sharing them across sessions", () => {
  const defaults = { pi: { model: "short", thinking: "low" } };
  const root = new RuntimeSelection(
    { pi: async () => bigCatalog, claude: async () => bigCatalog },
    { agent: "pi", ...defaults.pi }, vi.fn(), defaults
  );
  const session = {};
  const picker = root.fork(root.value);
  picker.useScope(session);
  picker.select({ model: "bulk/model-2", thinking: "medium" });
  picker.select({ agent: "claude" });
  const redraw = root.fork(picker.value);
  redraw.useScope(session);
  redraw.select({ agent: "pi" });
  expect(redraw.value).toEqual({ agent: "pi", model: "bulk/model-2", thinking: "medium" });
  redraw.select({ agent: "claude" });
  redraw.useScope({});
  redraw.select({ agent: "pi" });
  expect(redraw.value).toEqual({ agent: "pi", model: "short", thinking: "low" });
  expect(root.value).toEqual(redraw.value);
});

it.each(["", "relay/long-model"])("keeps comment selectors aligned with chat and full model details accessible (%s)", model => {
  const runtime = new RuntimeSelection({ pi: async () => bigCatalog }, { agent: "pi", model, thinking: "high" }, vi.fn());
  const host = document.createElement("div");
  document.body.append(host);
  act(() => render(<RuntimeSelector runtime={runtime} onPersonal={() => {}} />, host));
  const button = host.querySelector("button")!;
  expect(button.querySelector(".miao-agent-icon, svg")).toBeTruthy();
  expect(button.textContent).toMatch(model ? /Kuka-T|long-model|relay/ : /Pi/);
  expect(button.getAttribute("aria-label")).toBe("伙伴与模型 · Pi · " + (model || "默认") + " · 高");
  act(() => button.click());
  expect(document.querySelector('[aria-label="仅保存评论"]')).toBeTruthy();
  act(() => render(null, host));
});

it("shows one header per engine and compact provider details with distinct model ids", async () => {
  const entries = ["auto/model", "auto/first", "auto/second"].map((id, i) => ({
    id, provider: "magpie", name: i ? "Same" : "Model", efforts: []
  }));
  const runtime = new RuntimeSelection(
    { pi: async () => ({ models: entries, defaultEfforts: [] }), claude: async () => bigCatalog },
    { agent: "pi", model: "auto/model", thinking: "" }, vi.fn()
  );
  await runtime.load();
  const panel = open(mount(runtime, 568));
  expect(panel.classList.contains("is-narrow")).toBe(false);
  expect(panel.querySelector(".miao-runtime-agents")?.textContent).toBe("");
  expect(panel.querySelectorAll(".miao-runtime-agent svg")).toHaveLength(2);
  expect(panel.querySelectorAll(".miao-model-list .miao-agent-icon")).toHaveLength(0);
  expect(panel.querySelector(".miao-model-search")).toBeTruthy();
  expect(panel.style.width).toBe("440px");
  expect(panel.style.maxHeight).toBe("346px");
  expect(panel.querySelector(".miao-runtime-refresh")?.getAttribute("aria-label")).toBe("刷新模型列表");
  expect(panel.querySelector(".miao-runtime-refresh svg")).toBeTruthy();
  expect(panel.querySelector(".miao-runtime-source")).toBeNull();
  expect(panel.querySelector(".miao-runtime-thinking .miao-menu-caption")?.textContent).toBe("思考深度");
  expect(panel.querySelector('[aria-label="auto/model"] .miao-menu-subtext')?.textContent).toBe("magpie");
  expect(panel.querySelector('[aria-label="auto/first"]')?.textContent).not.toBe(panel.querySelector('[aria-label="auto/second"]')?.textContent);
});

it("does not attribute a source to models missing provider information", async () => {
  const models = [{ id: "first", name: "First", provider: "magpie", efforts: [] }, { id: "second", name: "Second", efforts: [] }];
  const runtime = new RuntimeSelection(
    { pi: async () => ({ models, defaultEfforts: [] }) },
    { agent: "pi", model: "", thinking: "" }, vi.fn()
  );
  await runtime.load();
  const panel = open(mount(runtime));
  expect(panel.querySelector(".miao-runtime-source")).toBeNull();
  expect(panel.querySelector('[aria-label="first"] .miao-menu-subtext')?.textContent).toBe("magpie");
});

it.each([1, 10])("shows the provider once above a shared catalog of %i models, independent of search", async count => {
  const models = Array.from({ length: count }, (_, index) => ({
    id: "auto/model-" + index, name: "Model " + index, provider: "magpie", efforts: []
  }));
  const runtime = new RuntimeSelection(
    { pi: async () => ({ models, defaultEfforts: [] }) },
    { agent: "pi", model: "", thinking: "" }, vi.fn()
  );
  await runtime.load();
  const panel = open(mount(runtime, 360));
  const source = panel.querySelector(".miao-runtime-source");
  if (count === 1) {
    expect(source).toBeNull();
    expect(panel.querySelector(".miao-menu-subtext")?.textContent).toBe("magpie");
    return;
  }
  expect(source?.textContent).toBe("magpie");
  expect(source?.previousElementSibling?.classList.contains("miao-model-search")).toBe(true);
  expect(panel.querySelector(".miao-menu-subtext")).toBeNull();
  const input = panel.querySelector<HTMLInputElement>(".miao-model-search")!;
  act(() => {
    input.value = "Model 3";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(panel.querySelector(".miao-runtime-source")).toBe(source);
  expect(panel.querySelectorAll(".miao-model-list button")).toHaveLength(1);
  expect(panel.querySelector('[aria-label="auto/model-3"]')?.textContent).toBe("Model 3");
});

it("highlights the first real match while searching and distinguishes missing CLIs from fetch failures", async () => {
  const missing = new RuntimeSelection({
    pi: async () => { throw new MissingCliError("Pi is not installed."); }
  }, { agent: "pi", model: "", thinking: "" }, vi.fn());
  await missing.load();
  expect(missing.catalogStatus()).toBe("missing");
  const failed = new RuntimeSelection({
    pi: async () => { throw new Error("timeout"); }
  }, { agent: "pi", model: "", thinking: "" }, vi.fn());
  await failed.load();
  expect(failed.catalogStatus()).toBe("error");
  const host = mount(missing.fork(missing.value));
  open(host);
  expect(document.querySelector(".miao-menu-empty")?.textContent).toContain("还没找到这位伙伴");
  document.body.replaceChildren();
  const parent = new RuntimeSelection({ pi: async () => bigCatalog }, { agent: "pi", model: "", thinking: "" }, vi.fn());
  await parent.load();
  const chat = parent.fork(parent.value);
  const picker = mount(chat);
  open(picker);
  const search = document.querySelector(".miao-model-search") as HTMLInputElement;
  act(() => {
    search.value = "kuka";
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.querySelector('.miao-model-list [aria-selected="true"]')?.getAttribute("aria-label")).toContain("kuka-t");
  act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(chat.value.model).toBe("super-relay/ark/kuka-t[1m]");
});

it("opens and switches agents with cached models without showing a loading message", () => {
  const loader = vi.fn(async () => bigCatalog);
  const choice = { agent: "pi" as const, model: "", thinking: "" };
  const root = new RuntimeSelection({ pi: loader, codex: loader }, choice, vi.fn(), {}, {
    initialCatalogs: {
      pi: bigCatalog,
      codex: { models: [{ id: "cached-codex", name: "Cached Codex", efforts: [] }], defaultEfforts: [] }
    }
  });
  const panel = open(mount(root.fork(choice)));
  expect(panel.querySelector(".miao-model-list button[aria-label*='kuka-t']")).toBeTruthy();
  expect(panel.textContent).not.toMatch(/Loading models|正在获取模型/);
  act(() => { panel.querySelector<HTMLButtonElement>('.miao-runtime-agent[aria-label="Codex"]')!.click(); });
  expect(panel.querySelector(".miao-model-list button[aria-label*='cached-codex']")).toBeTruthy();
  expect(panel.textContent).not.toMatch(/Loading models|正在获取模型/);
  expect(loader).not.toHaveBeenCalled();
});

it("spins during manual refresh while cached models remain selectable", async () => {
  let finish!: (value: RuntimeCatalogSnapshot) => void;
  const loader = vi.fn(() => new Promise<RuntimeCatalogSnapshot>(resolve => { finish = resolve; }));
  const choice = { agent: "pi" as const, model: "", thinking: "" };
  const runtime = new RuntimeSelection({ pi: loader }, choice, vi.fn(), {}, {
    initialCatalogs: { pi: bigCatalog }
  }).fork(choice);
  const panel = open(mount(runtime));
  const refresh = panel.querySelector<HTMLButtonElement>(".miao-runtime-refresh")!;
  act(() => { refresh.click(); });
  expect(loader).toHaveBeenCalledWith(true);
  expect(refresh.classList.contains("is-loading")).toBe(true);
  act(() => { panel.querySelector<HTMLButtonElement>(".miao-model-list button[aria-label*='kuka-t']")!.click(); });
  expect(runtime.value.model).toBe("super-relay/ark/kuka-t[1m]");
  await act(async () => { finish(bigCatalog); });
  expect(refresh.classList.contains("is-loading")).toBe(false);
});

it("updates an open fork when the root finishes a background warm-up", async () => {
  const choice = { agent: "pi" as const, model: "", thinking: "" };
  const root = new RuntimeSelection({ pi: async () => bigCatalog }, choice, vi.fn());
  const pending = root.load();
  const panel = open(mount(root.fork(choice)));
  await act(async () => { await pending; });
  expect(panel.querySelector(".miao-model-list button[aria-label*='kuka-t']")).toBeTruthy();
  expect(panel.querySelector(".miao-runtime-refresh.is-loading")).toBeNull();
});
