/** @vitest-environment happy-dom */
import { Storage } from "happy-dom";
import { build } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

// The plugin's private state is driven directly through this fake Obsidian host.
type Any = any;
const CHAT_VIEW = "miao-vault-chat";
let root: string;
let Plugin: Any;
let obsidian: Any;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miao-capsule-"));
  const stub = path.join(root, "obsidian.cjs"), outfile = path.join(root, "plugin.cjs");
  await writeFile(stub, `
    class Component { load() {} unload() {} }
    class Plugin extends Component {
      constructor(app, manifest) { super(); this.app = app; this.manifest = manifest; this.cleanups = []; this.views = {}; this.commands = {}; }
      register(fn) { this.cleanups.push(fn); }
      registerEvent(ref) { this.cleanups.push(ref); }
      registerView(type, create) { this.views[type] = create; }
      registerEditorExtension() {}
      registerObsidianProtocolHandler() {}
      addSettingTab() {}
      addRibbonIcon() { return document.createElement("div"); }
      addCommand(command) { this.commands[command.id] = command; }
      async loadData() { return this.app.data; }
      async saveData(data) { this.app.data = data; }
    }
    class ItemView extends Component {
      constructor(leaf) { super(); this.leaf = leaf; this.app = leaf.app; this.contentEl = leaf.containerEl; }
    }
    class FileSystemAdapter {
      constructor(base) { this.base = base; this.files = new Map(); }
      getBasePath() { return this.base; }
      getFullPath(p) { return this.base + "/" + p; }
      getResourcePath(p) { return p; }
      async exists(p) { return this.files.has(p); }
      async mkdir(p) { this.files.set(p, null); }
      async read(p) { return this.files.get(p); }
      async write(p, v) { this.files.set(p, v); }
      async writeBinary(p, v) { this.files.set(p, v); }
      async remove(p) { this.files.delete(p); }
      async list() { return { files: [], folders: [] }; }
      async stat() { return null; }
    }
    module.exports = {
      apiVersion: "1.16.2", Platform: { isMacOS: true, isDesktop: true },
      getLanguage: () => "zh", requireApiVersion: () => true, normalizePath: p => p,
      addIcon() {}, removeIcon() {}, setIcon() {}, editorInfoField: {},
      MarkdownRenderer: { render: async (_app, text, el) => { el.textContent = text; } },
      Component, Plugin, ItemView, FileSystemAdapter,
      App: class {}, MarkdownView: class {}, TFile: class {}, TFolder: class {}, Vault: class {},
      Menu: class {}, PluginSettingTab: class {}, Modal: class { open() {} close() {} },
      Notice: class { constructor(message) { console.error(message); } hide() {} }
    };`);
  await build({
    bundle: true, platform: "node", format: "cjs", outfile, alias: { obsidian: stub },
    stdin: { contents: `export { default } from "./src/main"; export * as host from "obsidian";`, resolveDir: process.cwd() },
    define: { __MIAO_HELPERS__: JSON.stringify({ history: "", pi: "" }) }
  });
  const loaded = createRequire(import.meta.url)(outfile);
  Plugin = loaded.default;
  obsidian = loaded.host;
});

afterAll(async () => { await rm(root, { recursive: true, force: true }); });

const plugins: Any[] = [];
// Each test gets a clean device, while remounts in the same test share its geometry.
beforeEach(() => { vi.stubGlobal("localStorage", new Storage()); });
afterEach(() => {
  for (const plugin of plugins.splice(0)) {
    plugin.onunload();
    for (const cleanup of plugin.cleanups.splice(0)) cleanup?.();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function emitter() {
  const handlers = new Map<string, Set<(...args: Any[]) => void>>();
  return {
    on(name: string, fn: (...args: Any[]) => void) {
      const set = handlers.get(name) ?? new Set();
      handlers.set(name, set.add(fn));
      return () => set.delete(fn);
    },
    trigger(name: string, ...args: Any[]) { for (const fn of [...handlers.get(name) ?? []]) fn(...args); }
  };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

async function mountPlugin({ docked = true, data = {}, beforeLoad, beforeLayout }: {
  docked?: boolean; data?: Record<string, unknown>;
  beforeLoad?: (app: Any) => void; beforeLayout?: (plugin: Any, app: Any) => void;
} = {}) {
  const containerEl = document.body.appendChild(document.createElement("div"));
  Object.defineProperties(containerEl, { clientWidth: { value: 1440 }, clientHeight: { value: 900 } });
  (containerEl as Any).createDiv = ({ cls }: { cls: string }) => {
    const el = containerEl.appendChild(document.createElement("div"));
    el.className = cls;
    Object.defineProperties(el, { clientWidth: { value: 1440 }, clientHeight: { value: 900 } });
    return el;
  };
  const note = Object.assign(new obsidian.TFile(), { path: "Note.md", basename: "Note", extension: "md", stat: { ctime: 1, mtime: 1, size: 4 } });
  const noteView = Object.assign(new obsidian.MarkdownView(), {
    file: note, containerEl: document.createElement("div"), contentEl: document.createElement("div"),
    getMode: () => "source", editor: { focus() {}, getValue: () => "note", getCursor: () => ({ line: 0, ch: 0 }), posToOffset: () => 0, listSelections: () => [] }
  });
  const noteLeaf = { view: noteView };
  const leaves: Any[] = [];
  const ready: (() => void)[] = [];
  const local = new Map<string, unknown>();
  const app: Any = {
    data: { agent: "opencode", enabled: { pi: false, claude: false, codex: false, agy: false, opencode: true }, defaultShape: "expanded", lastShape: "docked", ...data },
    loadLocalStorage: (key: string) => local.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => { local.set(key, value); },
    vault: {
      ...emitter(), configDir: ".obsidian", adapter: new obsidian.FileSystemAdapter(root),
      getAbstractFileByPath: (p: string) => p === note.path ? note : null, getMarkdownFiles: () => [note]
    },
    metadataCache: { ...emitter(), getFileCache: () => null }
  };
  const plugin = new Plugin(app, { id: "miao", version: "0.1.8" });
  const createLeaf = () => {
    const leaf: Any = { app, type: "empty", containerEl: document.createElement("div") };
    leaf.getViewState = () => ({ type: leaf.type });
    leaf.setViewState = async ({ type }: { type: string }) => {
      leaf.type = type;
      leaf.view = plugin.views[type](leaf);
      await leaf.view.onOpen();
    };
    leaf.detach = () => {
      const index = leaves.indexOf(leaf);
      if (index < 0) return;
      leaves.splice(index, 1);
      void leaf.view?.onClose();
      app.workspace.trigger("layout-change");
      app.workspace.trigger("active-leaf-change", noteLeaf);
    };
    leaves.push(leaf);
    return leaf;
  };
  app.workspace = {
    ...emitter(), containerEl,
    onLayoutReady: (fn: () => void) => ready.push(fn),
    getActiveFile: () => note,
    getActiveViewOfType: (type: Any) => noteView instanceof type ? noteView : null,
    getMostRecentLeaf: () => noteLeaf,
    getLeavesOfType: (type: string) => type === "markdown" ? [noteLeaf] : leaves.filter(leaf => leaf.type === type),
    getRightLeaf: () => createLeaf(),
    revealLeaf: async () => {},
    detachLeavesOfType: (type: string) => { for (const leaf of app.workspace.getLeavesOfType(type)) leaf.detach(); }
  };
  plugin.catalogCache = { read: async () => ({}), write: async () => {}, remove: async () => {} };
  for (const runtime of Object.values<Any>(plugin.runtimes)) {
    runtime.find = async () => { throw new Error("offline"); };
    runtime.catalog = async () => ({ models: [], defaultEfforts: [] });
  }
  beforeLoad?.(app);
  await plugin.onload();
  plugins.push(plugin);
  if (docked) await createLeaf().setViewState({ type: CHAT_VIEW });
  beforeLayout?.(plugin, app);
  for (const fn of ready) fn();
  await tick();
  await tick();
  const shapes: string[] = [];
  const setShape = plugin.setShape.bind(plugin);
  plugin.setShape = (shape: string) => { shapes.push(shape); return setShape(shape); };
  return { app, plugin, shapes, float: plugin.float as HTMLElement, leaves };
}

function pointer(target: EventTarget, type: string, x = 1300, y = 850, buttons = type === "pointerup" ? 0 : 1) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX: x, clientY: y });
  Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true }, pointerType: { value: "mouse" } });
  target.dispatchEvent(event);
}

function click(target: EventTarget, x = 1300, y = 850, pointerId?: number) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y });
  if (pointerId != null) Object.defineProperty(event, "pointerId", { value: pointerId });
  target.dispatchEvent(event);
}

const capsule = (float: HTMLElement) => float.querySelector<HTMLButtonElement>(".miao-capsule")!;

it("reopens the capsule after the restored docked chat is closed, even when the host drops the click", async () => {
  const { app, plugin, shapes, float } = await mountPlugin();
  expect(plugin.shape).toBe("docked");
  expect(float.querySelector(".miao-float")).toBeNull();

  app.workspace.getLeavesOfType(CHAT_VIEW)[0].detach();
  expect(plugin.shape).toBe("minimized");
  expect(capsule(float).textContent).toBe("OpenCode");

  pointer(capsule(float).querySelector("svg")!, "pointerdown");
  app.workspace.trigger("file-open", app.workspace.getActiveFile());
  app.workspace.trigger("active-leaf-change", app.workspace.getMostRecentLeaf());
  app.workspace.trigger("layout-change");
  pointer(window, "pointerup");
  expect(plugin.shape).toBe("expanded");
  expect(float.querySelector(".miao-float-expanded .miao-chat")).toBeTruthy();
  expect(shapes).toEqual(["expanded"]);
});

it("expands once from the icon, text or blank area after collapse and minimize", async () => {
  const { plugin, shapes, float } = await mountPlugin({ docked: false });
  for (const pick of [
    (el: HTMLElement) => el.querySelector("svg")!,
    (el: HTMLElement) => el.querySelector("span")!,
    (el: HTMLElement) => el
  ]) {
    float.querySelector<HTMLButtonElement>('button[aria-label="收起对话"]')!.click();
    expect(plugin.shape).toBe("collapsed");
    float.querySelector<HTMLButtonElement>('button[aria-label="最小化对话"]')!.click();
    expect(plugin.shape).toBe("minimized");
    shapes.length = 0;
    const button = capsule(float);
    pointer(pick(button), "pointerdown");
    pointer(button, "pointermove", 1302, 851);
    pointer(button, "pointerup", 1302, 851);
    pointer(button, "lostpointercapture", 1302, 851, 0);
    const leaked = vi.fn();
    float.addEventListener("click", leaked);
    click(float.querySelector(".miao-chat")!);
    float.removeEventListener("click", leaked);
    expect(leaked).not.toHaveBeenCalled();
    expect(shapes).toEqual(["expanded"]);
  }
});

it("keeps the capsule closed after a drag and opens it on the next press", async () => {
  const { plugin, shapes, float } = await mountPlugin({ docked: false });
  await plugin.setShape("minimized");
  shapes.length = 0;
  const button = capsule(float);
  pointer(button, "pointerdown");
  pointer(button, "pointermove", 1240, 800);
  pointer(button, "pointerup", 1240, 800);
  click(button, 1240, 800);
  expect(plugin.shape).toBe("minimized");
  expect(plugin.geometry.right).toBe(80);

  pointer(button, "pointerdown", 1240, 800);
  pointer(button, "pointerup", 1240, 800);
  click(float.querySelector(".miao-chat")!, 1240, 800, 1);
  expect(shapes).toEqual(["expanded"]);
});

it("still opens from the keyboard and routes unread findings on release", async () => {
  const { plugin, float } = await mountPlugin({ docked: false });
  await plugin.setShape("minimized");
  const button = capsule(float);
  pointer(button, "pointerdown");
  pointer(button, "pointermove", 1250, 850);
  pointer(button, "pointerup", 1250, 850);
  button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  button.click();
  expect(plugin.shape).toBe("expanded");

  await plugin.setShape("minimized");
  const jump = vi.spyOn(plugin, "jumpToFinding").mockResolvedValue(true);
  plugin.companion.add({ kind: "comment", path: "Note.md", target: "t1", message: "m1", title: "评论" });
  plugin.refresh();
  const unread = capsule(float);
  pointer(unread, "pointerdown");
  pointer(unread, "pointerup");
  click(unread);
  await tick();
  expect(jump).toHaveBeenCalledOnce();
  expect(plugin.shape).toBe("minimized");
  expect(plugin.companion.hasUnread).toBe(false);
});

it("expands the current chat when an unread jump misses a missing note", async () => {
  const { plugin, shapes, float } = await mountPlugin({ docked: false });
  await plugin.setShape("minimized");
  shapes.length = 0;
  plugin.companion.add({ kind: "comment", path: "Gone.md", target: "t-missing", message: "m1", title: "评论" });
  plugin.refresh();
  const unread = capsule(float);
  pointer(unread, "pointerdown");
  pointer(unread, "pointerup");
  click(unread);
  await tick();
  await tick();
  expect(plugin.shape).toBe("expanded");
  expect(shapes).toEqual(["expanded"]);
  expect(plugin.companion.hasUnread).toBe(true);
  expect(plugin.companion.unread[0]).toMatchObject({ path: "Gone.md", target: "t-missing" });
});

it("expands after a successful chat jump and after an unread jump throws", async () => {
  const { plugin, shapes, float } = await mountPlugin({ docked: false });
  await plugin.setShape("minimized");
  if (!plugin.chat.session) plugin.chat.newChat();
  const chatId = plugin.chat.session!.id;
  plugin.companion.add({ kind: "chat", target: chatId, title: "对话" });
  plugin.refresh();
  shapes.length = 0;
  pointer(capsule(float), "pointerdown");
  pointer(capsule(float), "pointerup");
  click(capsule(float));
  await tick();
  await tick();
  expect(plugin.shape).toBe("expanded");
  expect(plugin.companion.hasUnread).toBe(false);

  await plugin.setShape("minimized");
  shapes.length = 0;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(plugin, "jumpToFinding").mockRejectedValue(new Error("jump failed"));
  plugin.companion.add({ kind: "comment", path: "Note.md", target: "t-err", message: "m1", title: "评论" });
  plugin.refresh();
  pointer(capsule(float), "pointerdown");
  pointer(capsule(float), "pointerup");
  click(capsule(float));
  await tick();
  expect(plugin.shape).toBe("expanded");
  expect(plugin.companion.hasUnread).toBe(true);
  expect(errors).toHaveBeenCalled();
});

it("does not override a layout the user already switched while the unread jump was pending", async () => {
  const { plugin, float } = await mountPlugin({ docked: false });
  await plugin.setShape("minimized");
  let finish!: (found: boolean) => void;
  const jump = vi.spyOn(plugin, "jumpToFinding").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  plugin.companion.add({ kind: "comment", path: "Gone.md", target: "t-late", message: "m1", title: "评论" });
  plugin.refresh();
  pointer(capsule(float), "pointerdown");
  pointer(capsule(float), "pointerup");
  click(capsule(float));
  expect(jump).toHaveBeenCalledOnce();
  await plugin.setShape("collapsed");
  finish(false);
  await tick();
  expect(plugin.shape).toBe("collapsed");
  expect(plugin.companion.hasUnread).toBe(true);
});

it("does not re-expand if a header unread jump started expanded and the user minimized", async () => {
  const { plugin, shapes, float } = await mountPlugin({ docked: false });
  await plugin.setShape("expanded");
  let finish!: (found: boolean) => void;
  const jump = vi.spyOn(plugin, "jumpToFinding").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  plugin.companion.add({ kind: "comment", path: "Gone.md", target: "t-header", message: "m1", title: "评论" });
  plugin.refresh();
  shapes.length = 0;
  float.querySelector<HTMLButtonElement>(".miao-companion-button")!.click();
  await tick();
  expect(jump).not.toHaveBeenCalled();
  document.querySelector<HTMLButtonElement>(".miao-companion-panel .miao-menu-item")!.click();
  expect(jump).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: "t-header" }));
  await plugin.setShape("minimized");
  finish(false);
  await tick();
  expect(plugin.shape).toBe("minimized");
  expect(shapes).toEqual(["minimized"]);
  expect(plugin.companion.hasUnread).toBe(true);
});

it("still expands after a 4px jitter at the default corner and ignores a clamped edge drag", async () => {
  const { plugin, shapes, float } = await mountPlugin({ docked: false });
  await plugin.setShape("minimized");
  shapes.length = 0;
  const button = capsule(float);
  pointer(button, "pointerdown");
  pointer(button, "pointermove", 1304, 850);
  pointer(button, "pointerup", 1304, 850);
  expect(plugin.shape).toBe("expanded");
  expect(shapes).toEqual(["expanded"]);
  expect(plugin.geometry.right).toBeUndefined();

  await plugin.setShape("minimized");
  shapes.length = 0;
  const edge = capsule(float);
  pointer(edge, "pointerdown");
  pointer(edge, "pointermove", 1360, 850);
  pointer(edge, "pointerup", 1360, 850);
  click(edge, 1360, 850);
  expect(plugin.shape).toBe("minimized");
  expect(shapes).toEqual([]);
  expect(plugin.geometry.right).toBe(20);

  pointer(edge, "pointerdown", 1360, 850);
  pointer(edge, "pointerup", 1360, 850);
  expect(plugin.shape).toBe("expanded");
});

it("remembers minimized after the docked chat is closed and still unloads cleanly", async () => {
  const { app, plugin, leaves } = await mountPlugin({ data: { defaultShape: "remember", lastShape: "docked" } });
  expect(plugin.shape).toBe("docked");
  let detaches = 0;
  const leaf = leaves[0];
  const detach = leaf.detach.bind(leaf);
  leaf.detach = () => { detaches++; detach(); };
  leaf.detach();
  await tick();
  expect(detaches).toBe(1);
  expect(plugin.shape).toBe("minimized");
  expect(plugin.preferences.lastShape).toBe("minimized");
  expect(app.data.lastShape).toBe("minimized");
  expect(app.data.defaultShape).toBe("remember");
  plugin.onunload();
  plugins.splice(plugins.indexOf(plugin), 1);
  expect(() => leaf.view.onClose()).not.toThrow();
  expect(plugin.preferences.lastShape).toBe("minimized");
});

it("only swallows the click produced by the capsule gesture", async () => {
  const { plugin, float } = await mountPlugin({ docked: false });
  const outside = document.body.appendChild(document.createElement("button"));
  const outsideClick = vi.fn();
  outside.addEventListener("click", outsideClick);
  const release = async () => {
    await plugin.setShape("minimized");
    const button = capsule(float);
    pointer(button, "pointerdown");
    pointer(button, "pointerup");
    expect(plugin.shape).toBe("expanded");
  };

  await release();
  outside.click();
  outside.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 1300, clientY: 850 }));
  click(outside, 200, 200);
  click(outside, 1300, 850, 7);
  const inside = float.querySelector<HTMLElement>(".miao-chat")!;
  const insideClick = vi.fn();
  inside.addEventListener("click", insideClick);
  inside.click();
  click(inside, 1300, 850, -1);
  expect(outsideClick).toHaveBeenCalledTimes(4);
  expect(insideClick).toHaveBeenCalledTimes(2);

  // The gesture's own click is still caught after unrelated clicks passed through.
  click(outside, 1301, 850, 1);
  expect(outsideClick).toHaveBeenCalledTimes(4);
  click(outside, 1300, 850, 1);
  expect(outsideClick).toHaveBeenCalledTimes(5);

  await release();
  click(outside, 1300, 850);
  expect(outsideClick).toHaveBeenCalledTimes(5);

  await release();
  const panel = float.querySelector<HTMLElement>(".miao-chat")!;
  const panelClick = vi.fn();
  panel.addEventListener("click", panelClick);
  click(panel, 0, 0);
  expect(panelClick).not.toHaveBeenCalled();

  await plugin.setShape("minimized");
  const button = capsule(float);
  pointer(button, "pointerdown");
  const trusted = new MouseEvent("pointerup", { bubbles: true, cancelable: true, clientX: 1300, clientY: 850 });
  Object.defineProperties(trusted, { pointerId: { value: 1 }, isTrusted: { value: true } });
  button.dispatchEvent(trusted);
  expect(plugin.shape).toBe("expanded");
  click(outside, 1300, 850, 1);
  expect(outsideClick).toHaveBeenCalledTimes(6);
});

it.each(["ready", "deleted", "unloaded", "index-lag"])("preserves pending /AI messages across a cold vault startup (%s)", async mode => {
  const path = ".obsidian/plugins/miao/inline-drafts/queue-inline.json";
  const runtime = { agent: "opencode", model: "", thinking: "" };
  const image = "attachments/aa.png";
  const saved = JSON.stringify([{
    id: "session", notePath: "Queued.md", range: { from: 0, to: 4 }, runtime,
    items: [{ id: "pending", text: "continue", runtime, attachments: [{ path: image, name: "photo" }] }]
  }]);
  const { app, plugin } = await mountPlugin({
    docked: false,
    beforeLoad(app) {
      app.vault.adapter.files.set(path, saved);
      app.vault.adapter.files.set(".obsidian/plugins/miao/" + image, "photo");
      app.vault.getAbstractFileByPath = () => null;
      app.vault.getMarkdownFiles = () => [];
    },
    beforeLayout(plugin, app) {
      expect(app.vault.adapter.files.get(path)).toBe(saved);
      if (mode === "unloaded") {
        plugin.onunload();
        plugins.splice(plugins.indexOf(plugin), 1);
      } else if (mode === "index-lag") {
        app.vault.adapter.files.set("Queued.md", "note");
      } else if (mode === "ready") {
        const note = Object.assign(new obsidian.TFile(), { path: "Queued.md", basename: "Queued", extension: "md" });
        app.vault.getAbstractFileByPath = (p: string) => p === note.path ? note : null;
        app.vault.getMarkdownFiles = () => [note];
        app.vault.read = async () => "note";
      }
    }
  });
  const files = app.vault.adapter.files;
  if (mode === "ready") {
    expect(plugin.inline.queueOf("session")).toMatchObject([{ id: "pending", text: "continue" }]);
    expect(plugin.inline.canResumeQueue("session")).toBe(true);
    expect(plugin.inline.busy).toBe(false);
  } else {
    expect(plugin.inline.sessions.has("session")).toBe(false);
    if (mode !== "deleted") expect(files.get(path)).toBe(saved);
    else expect(files.has(path)).toBe(false);
  }
  expect(files.has(".obsidian/plugins/miao/" + image)).toBe(mode !== "deleted");
});
