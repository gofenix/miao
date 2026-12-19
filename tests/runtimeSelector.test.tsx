/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "preact";
import { act } from "preact/test-utils";
import { RuntimeSelection, type RuntimeCatalogSnapshot } from "../src/runtime/runtimeSelection";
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
      { pi: async () => bigCatalog, claude: async () => bigCatalog, codex: async () => bigCatalog },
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

    const agents = [...panel.querySelectorAll(".miao-runtime-agent")] as HTMLButtonElement[];
    expect(agents.map(btn => btn.getAttribute("aria-label"))).toEqual(["Pi", "Claude Code", "Codex"]);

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

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector(".miao-runtime-panel")).toBeNull();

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
    expect(rows.some(row => row.getAttribute("title") === "super-relay/ark/kuka-t[1m]")).toBe(true);
    expect(rows.every(row => {
      const tip = row.getAttribute("title") ?? "";
      return tip === "CLI 默认" || tip.toLowerCase().includes("kuka") || (row.textContent ?? "").toLowerCase().includes("kuka");
    })).toBe(true);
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

it.each(["", "relay/long-model"])("keeps comment recipients short and full model details accessible (%s)", model => {
  const runtime = new RuntimeSelection({ pi: async () => bigCatalog }, { agent: "pi", model, thinking: "high" }, vi.fn());
  const host = document.createElement("div");
  act(() => render(<RuntimeSelector runtime={runtime} comment />, host));
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe("发送给 Pi");
  expect(button.title).toBe("发送给 Pi · " + (model || "CLI 默认") + " · High");
  expect(button.getAttribute("aria-label")).toBe(button.title);
  act(() => render(null, host));
});
