/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "preact";
import { act } from "preact/test-utils";
import type { FileChange, Message } from "../src/core/types";
import { changeFileLabels, ReplyBody } from "../src/ui/reply";

afterEach(() => {
  document.body.replaceChildren();
});

function actions() {
  return { attach: vi.fn(), remove: vi.fn(), preview: vi.fn(), report: vi.fn() };
}

function mount(message: Message, opts: {
  openFile?: (path: string) => void; undo?: () => void; undoDisabled?: boolean;
} = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  act(() => {
    render(<ReplyBody message={message} source="笔记.md" actions={actions()}
      openFile={opts.openFile} undo={opts.undo} undoDisabled={opts.undoDisabled} />, host);
  });
  return host;
}

function files(...paths: string[]): FileChange[] {
  return paths.map((path, i) => ({ path, kind: i === 0 ? "modify" : "delete" }));
}

describe("changeFileLabels", () => {
  it("prefers basenames and only deepens colliding names", () => {
    expect(changeFileLabels(["README.md", "草稿/a.md", "草稿/b.md"])).toEqual(["README.md", "a.md", "b.md"]);
    expect(changeFileLabels(["a/note.md", "b/note.md", "unique.md"]))
      .toEqual(["a/note.md", "b/note.md", "unique.md"]);
    expect(changeFileLabels(["x/y/same.md", "x/z/same.md", "p/q/same.md"]))
      .toEqual(["y/same.md", "z/same.md", "q/same.md"]);
  });
});

describe("ChangeList in ReplyBody", () => {
  it("collapses multi-file lists by default without building file rows", () => {
    const host = mount({
      id: "a", role: "assistant", text: "好", at: 1, status: "done",
      changes: files("README.md", "草稿/a.excalidraw.md", "草稿/b.html", "草稿/c.canvas", "草稿/d.md", "草稿/e.md"),
      fileUndo: [{ path: "README.md", before: "old", after: "new" }]
    }, { openFile: vi.fn(), undo: vi.fn() });
    expect(host.querySelector(".miao-change-toggle")?.textContent).toContain("6 个文件有改动");
    expect(host.querySelector(".miao-change-toggle")?.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelectorAll(".miao-change-file")).toHaveLength(0);
    expect(host.querySelector("strong")).toBeNull();
    expect(host.textContent).not.toContain("文件变更 ·");
    expect(host.querySelector(".miao-change-undo")?.textContent).toBe("撤销 1 个文件");
  });

  it("expands and collapses without touching undo, and keeps open across redraws", () => {
    const undo = vi.fn();
    const openFile = vi.fn();
    const base: Message = {
      id: "a", role: "assistant", text: "好", at: 1, status: "done",
      changes: files("README.md", "草稿/a.md", "草稿/b.md"),
      fileUndo: [{ path: "README.md", before: "old", after: "new" }]
    };
    const host = mount(base, { openFile, undo });
    act(() => { (host.querySelector(".miao-change-toggle") as HTMLButtonElement).click(); });
    expect(host.querySelector(".miao-change-toggle")?.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelectorAll(".miao-change-file")).toHaveLength(3);
    expect(host.querySelector(".miao-change-file span")?.textContent).toBe("README.md");
    expect(host.querySelector(".miao-change-file")?.getAttribute("aria-label")).toBe("README.md");
    expect(undo).not.toHaveBeenCalled();

    act(() => { (host.querySelector(".miao-change-undo") as HTMLButtonElement).click(); });
    expect(undo).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".miao-change-toggle")?.getAttribute("aria-expanded")).toBe("true");

    act(() => {
      render(<ReplyBody message={{ ...base, text: "流式更新后的正文" }} source="笔记.md" actions={actions()}
        openFile={openFile} undo={undo} />, host);
    });
    expect(host.querySelector(".miao-change-toggle")?.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelectorAll(".miao-change-file")).toHaveLength(3);

    act(() => { (host.querySelector(".miao-change-toggle") as HTMLButtonElement).click(); });
    expect(host.querySelectorAll(".miao-change-file")).toHaveLength(0);
  });

  it("shows a single file directly without a disclosure control", () => {
    const openFile = vi.fn();
    const host = mount({
      id: "b", role: "assistant", text: "好", at: 1, status: "done",
      changes: [{ path: "草稿/唯一.md", kind: "modify" }],
      fileUndo: [{ path: "草稿/唯一.md", before: "a", after: "b" }]
    }, { openFile, undo: vi.fn() });
    expect(host.querySelector(".miao-change-toggle")).toBeNull();
    const row = host.querySelector(".miao-change-file") as HTMLButtonElement;
    expect(row.querySelector("span")?.textContent).toBe("唯一.md");
    expect(row.getAttribute("aria-label")).toBe("草稿/唯一.md");
    expect(host.querySelector(".miao-change-undo")?.textContent).toBe("撤销");
    row.click();
    expect(openFile).toHaveBeenCalledWith("草稿/唯一.md");
  });

  it("cycles verified locations without changing the file link or including unverified rows", () => {
    const edit = { path: "a.md", before: "a\nkeep\nb", after: "A\nkeep\nB" };
    const openFile = vi.fn();
    const host = mount({
      id: "jump", role: "assistant", text: "", at: 1,
      changes: ["a.md", "b.md", "watcher.md"].map(path => ({ path, kind: "modify" })),
      fileUndo: [edit, { ...edit, path: "b.md", reverted: true }]
    }, { openFile, undo: vi.fn() });
    expect(host.querySelector(".miao-change-undo")?.textContent).toBe("已撤销 1/2 · 重试");
    act(() => { host.querySelector<HTMLButtonElement>(".miao-change-toggle")!.click(); });
    expect(host.querySelectorAll(".miao-change-jump")).toHaveLength(1);
    const jump = host.querySelector<HTMLButtonElement>(".miao-change-jump")!;
    expect(jump.textContent).toBe("查看 2 处");
    for (const index of [0, 1, 0]) {
      act(() => { jump.click(); });
      expect(openFile).toHaveBeenLastCalledWith(edit.path, edit, index);
      expect(jump.textContent).toBe(`${index + 1}/2 处`);
    }
  });

  it("does not fabricate locations or undo for legacy watcher records", () => {
    const host = mount({ id: "watch", role: "assistant", text: "", at: 1,
      changes: files("watcher.md") }, { openFile: vi.fn(), undo: vi.fn() });
    expect(host.querySelector(".miao-change-file")).toBeTruthy();
    expect(host.querySelector(".miao-change-jump, .miao-change-undo")).toBeNull();
  });

  it("keeps delete rows disabled and disambiguates colliding names when open", () => {
    const openFile = vi.fn();
    const host = mount({
      id: "c", role: "assistant", text: "好", at: 1, status: "done",
      changes: [
        { path: "a/note.md", kind: "modify" },
        { path: "b/note.md", kind: "delete" }
      ]
    }, { openFile });
    act(() => { (host.querySelector(".miao-change-toggle") as HTMLButtonElement).click(); });
    const rows = [...host.querySelectorAll(".miao-change-file")] as HTMLButtonElement[];
    expect(rows.map(row => row.querySelector("span")?.textContent)).toEqual(["a/note.md", "b/note.md"]);
    expect(rows[1]?.disabled).toBe(true);
    expect(rows[1]?.querySelector("small")?.textContent).toBe("删除");
    rows[0]?.click();
    expect(openFile).toHaveBeenCalledWith("a/note.md");
  });

  it("avoids file-row DOM cost while a large list stays collapsed", () => {
    const changes = Array.from({ length: 240 }, (_, i) => ({
      path: `dir-${i % 3}/file-${i}.md`, kind: "modify" as const
    }));
    const started = performance.now();
    const host = mount({
      id: "big", role: "assistant", text: "好", at: 1, status: "done", changes
    });
    const collapsedMs = performance.now() - started;
    expect(host.querySelectorAll(".miao-change-file")).toHaveLength(0);
    expect(host.querySelector(".miao-change-toggle")?.textContent).toContain("240 个文件有改动");
    expect(collapsedMs).toBeLessThan(80);

    const expandStarted = performance.now();
    act(() => { (host.querySelector(".miao-change-toggle") as HTMLButtonElement).click(); });
    const expandMs = performance.now() - expandStarted;
    expect(host.querySelectorAll(".miao-change-file")).toHaveLength(240);
    expect(expandMs).toBeLessThan(250);
  });
});
