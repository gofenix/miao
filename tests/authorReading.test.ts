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
  expect(f.names()).toEqual(["我", "Codex", "Agy", "我 · Pi"]);
  expect(f.marks()[1]!.style.height).toBe("64px");
  const first = f.marks()[0];
  f.refresh();
  await frame();
  expect(f.marks()[0]).toBe(first);
  owners[6] = "claude";
  f.refresh();
  await frame();
  expect(f.names()).toEqual(["我", "Codex", "Claude", "Agy", "我 · Pi"]);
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

it("joins matching owners across visible breaks and soft wraps but stops at unknown lines", async () => {
  const f = fixture("长行\n乙\n旧行\n丙\n丁\n戊", ["me", "me", undefined, "pi", "me", "pi"]);
  f.add(0, '<p data-y="10" data-h="120">长行<br data-y="34">乙<br data-y="58">旧行<br data-y="82">丙</p>', 3);
  f.add(4, '<p data-y="150">丁 戊</p>', 5);
  const detach = f.attach();
  await frame();
  expect(f.names()).toEqual(["我", "Pi", "我 · Pi"]);
  expect(f.marks().map(m => [m.style.top, m.style.height])).toEqual([
    ["10px", "72px"], ["106px", "24px"], ["150px", "24px"]
  ]);
  detach();
});

it("starts a new group at the table, skips its delimiter and breaks at unknown rows", async () => {
  const f = fixture("说明\n甲 | 乙\n:-- | --:\n1 | 2\n3 | 4\n5 | 6\n7 | 8\n",
    ["codex", "codex", "agy", "codex", undefined, "pi", "pi"]);
  f.add(0, '<p data-y="0">说明</p>');
  f.add(1, `<div class="table-wrapper"><table data-y="30" data-h="144">
    <thead><tr data-y="30"><th>甲</th><th>乙</th></tr></thead>
    <tbody><tr data-y="54" data-h="48"><td>1</td><td>2</td></tr>
    <tr data-y="102"><td>3</td><td>4</td></tr>
    <tr data-y="126"><td>5</td><td>6</td></tr>
    <tr data-y="150"><td>7</td><td>8</td></tr></tbody></table></div>`, 7, 0);
  const detach = f.attach();
  await frame();
  expect(f.names()).toEqual(["Codex", "Codex", "Pi"]);
  expect(f.marks().map(m => [m.style.top, m.style.height])).toEqual([
    ["0px", "24px"], ["30px", "72px"], ["126px", "48px"]
  ]);
  detach();
});

it("skips tables from embeds, generated code and mismatched renderer rows", async () => {
  const f = fixture("![[A]]\n~~~query\nA\n~~~\n|甲|\n|-|\n|乙|", Array(7).fill("pi"));
  const table = '<table data-y="10"><thead><tr data-y="10"><th>甲</th></tr></thead></table>';
  f.add(0, '<div class="internal-embed" data-y="0">' + table + '</div>');
  f.add(1, table, 3);
  f.add(4, table, 6);
  const detach = f.attach();
  await frame();
  expect(f.names()).toEqual([]);
  detach();
});

it("keeps the whole same-author table together and refreshes individual row attribution", async () => {
  const owners: (Author | undefined)[] = ["me", undefined, "me", "me", "me"];
  const f = fixture("|甲|\n|---|\n|乙|\n|丙|\n说明", owners);
  f.add(0, `<table data-y="10" data-h="72">
    <thead><tr data-y="10"><th>甲</th></tr></thead>
    <tbody><tr data-y="34"><td>乙</td></tr><tr data-y="58"><td>丙</td></tr></tbody>
  </table>`, 3);
  f.add(4, '<p data-y="100">说明</p>');
  const detach = f.attach();
  await frame();
  expect(f.names()).toEqual([]);
  expect(f.preview.classList.contains("miao-authorship-enabled")).toBe(false);
  owners[2] = "pi";
  f.refresh();
  await frame();
  expect(f.names()).toEqual(["我", "Pi", "我", "我"]);
  expect(f.marks().map(m => m.style.height)).toEqual(Array(4).fill("24px"));
  detach();
});
