/** @vitest-environment happy-dom */
import type { MarkdownView } from "obsidian";
import { expect, it, vi } from "vitest";
import type { Author } from "../src/core/authorship";
import { attachReadingAuthors } from "../src/editor/authorReading";

const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
function fixture(text: string, owners: (Author | undefined)[]) {
  const preview = document.createElement("div");
  const sizer = preview.appendChild(document.createElement("div"));
  sizer.className = "markdown-preview-sizer";
  const sections: { el: HTMLElement; start: { line: number }; end: { line: number; col: number } }[] = [];
  const renderer = { sections, lastText: text };
  const view = { file: { path: "海岛.md" }, previewMode: { renderer, get: () => text } } as unknown as MarkdownView;
  const add = (line: number, html: string, end = line, col = 3) => {
    const el = sizer.appendChild(document.createElement("div"));
    el.innerHTML = html;
    sections.push({ el, start: { line }, end: { line: end, col } });
    for (const item of el.querySelectorAll("[data-y]")) {
      item.getBoundingClientRect = () => new DOMRect(80, Number(item.getAttribute("data-y")), 320, Number(item.getAttribute("data-h") ?? 24));
    }
    return el;
  };
  let update = () => {};
  const unsubscribe = vi.fn(), authors = vi.fn(() => owners);
  const attach = () => attachReadingAuthors(view, preview, {
    load: async () => {}, authors, subscribe(cb) { update = cb; return unsubscribe; }
  });
  const marks = () => [...preview.querySelectorAll<HTMLElement>(".miao-authored-line")];
  const names = () => marks().map(mark => mark.dataset.miaoAuthorLabel);
  return { add, attach, preview, renderer, marks, names, authors, unsubscribe, refresh: () => update() };
}

it("uses source positions, preserves unknown content and joins same-author paragraphs across blank lines", async () => {
  const owners: (Author | undefined)[] = ["pi", "pi", "pi", "me", "codex", undefined, "codex", undefined, "agy", "me", "pi"];
  const f = fixture("---\nname: Test\n---\n## A\n重复\n\n重复\n旧行\n新行\n甲\n乙", owners);
  f.add(0, '<div data-y="0">属性</div>', 2);
  f.add(3, '<h2 data-y="30">A</h2>', 4, 0);
  f.add(4, '<p data-y="70">重复</p>');
  f.add(6, '<p data-y="110">重复</p>');
  f.add(7, '<p data-y="150">旧行<br>新行</p>', 8);
  f.add(9, '<p data-y="190">甲<br>乙</p>', 10);
  const detach = f.attach();
  await frame();
  expect(f.names()).toEqual(["我", "Codex"]);
  expect(f.marks()[1]!.style.height).toBe("64px");
  const first = f.marks()[0];
  f.refresh();
  await frame();
  expect(f.marks()[0]).toBe(first);
  owners[6] = "claude";
  f.refresh();
  await frame();
  expect(f.names()).toEqual(["我", "Codex", "Claude"]);
  detach();
  expect(f.preview.classList.contains("miao-authorship-enabled")).toBe(false);
  expect(f.marks()).toHaveLength(0);
  expect(f.unsubscribe).toHaveBeenCalledOnce();
});

it("keeps nested list owners separate and drops stale or detached code sections", async () => {
  const f = fixture("旧行\n- A\n  - B\n- C\n~~~\nA\n~~~", [undefined, "pi", "claude", "me", "agy", "agy", "agy"]);
  f.add(1, '<ul><li data-y="10" data-h="48" data-line="0">A<ul data-y="34"><li data-line="1" data-y="34">B</li></ul></li><li data-line="2" data-y="58">C</li></ul>', 3);
  const code = f.add(4, '<pre data-y="99"><code>A</code></pre>', 6);
  const detach = f.attach();
  await frame();
  expect(f.names()).toEqual(["Pi", "Claude", "我", "Agy"]);
  expect(f.marks()[0]!.style.height).toBe("24px");
  const count = f.authors.mock.calls.length;
  code.remove();
  await vi.waitFor(() => expect(f.names()).toEqual(["Pi", "Claude", "我"]));
  expect(f.authors.mock.calls.length).toBe(count);
  f.renderer.lastText = "stale";
  f.refresh();
  await frame();
  expect(f.names()).toEqual([]);
  detach();
});
