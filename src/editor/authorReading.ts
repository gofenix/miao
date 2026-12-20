import type { MarkdownView } from "obsidian";
import type { Author, Authorship } from "../core/authorship";
import { isTableDivider, tableAuthors } from "./authorTable";
import { AGENT_LABELS } from "../runtime/runtimeSelection";

// Obsidian virtualizes reading sections. These are the same source positions it
// uses for list checkboxes. Without them we can't safely attribute repeated text.
type Section = { el: HTMLElement; start: { line: number }; end: { line: number; col?: number } };
type Renderer = { sections?: Section[]; lastText?: string | null };
type Mark = { author: Author; top: number; bottom: number };

export function attachReadingAuthors(view: MarkdownView, preview: HTMLElement,
  authorship: Pick<Authorship, "authors" | "load" | "subscribe">): () => void {
  const path = view.file?.path;
  if (!path) return () => {};
  const win = preview.ownerDocument.defaultView ?? window;
  const layer = preview.ownerDocument.createElement("div");
  layer.className = "miao-reading-authors";
  layer.ariaHidden = "true";
  preview.classList.add("miao-authorship-enabled");
  preview.append(layer);
  let frame: number | undefined, disposed = false;
  let source: string | undefined, authors: readonly (Author | undefined)[] | undefined;
  let rows: string[] = [], skip = 0;
  let last: Mark[] = [];
  let sections: Section[] | undefined, sizer: HTMLElement | null = null;
  const byElement = new Map<Element, Section>();
  const draw = () => {
    frame = undefined;
    const container = preview.querySelector<HTMLElement>(".markdown-preview-sizer");
    if (container !== sizer) {
      if (sizer) resize.unobserve(sizer);
      sizer = container;
      if (sizer) resize.observe(sizer);
    }
    const renderer = (view.previewMode as { renderer?: Renderer }).renderer;
    const text = view.previewMode.get();
    if (!sizer || !renderer?.sections || view.file?.path !== path ||
      (renderer.lastText !== undefined && renderer.lastText !== text)) {
      if (last.length) layer.replaceChildren();
      last = [];
      return;
    }
    if (source !== text) {
      rows = text.split("\n");
      const front = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
      skip = front ? front[0].trimEnd().split("\n").length : 0;
      authors = undefined;
      source = text;
    }
    const owners = authors ??= authorship.authors(path, text);
    if (sections !== renderer.sections) {
      sections = renderer.sections;
      byElement.clear();
      for (const section of sections) byElement.set(section.el, section);
    }
    const bounds = preview.getBoundingClientRect();
    const origin = bounds.top + preview.clientTop - preview.scrollTop;
    const left = sizer.getBoundingClientRect().left - bounds.left - preview.clientLeft + preview.scrollLeft;
    const marks: Mark[] = [];
    let previous: Mark | undefined;
    const mark = (author: Author | undefined, top: number, bottom: number) => {
      if (!author || bottom <= top) { previous = undefined; return; }
      if (previous?.author === author) previous.bottom = bottom - origin;
      else marks.push(previous = { author, top: top - origin, bottom: bottom - origin });
    };
    const add = (element: Element, line: number, end: number) => {
      const rect = element.getBoundingClientRect();
      if (!rect.height) return;
      // A source line may wrap visually. Only explicit breaks can split its block.
      if (end > line && element.matches("p")) {
        const breaks = [...element.children].filter(child => child.matches("br"));
        if (breaks.length === end - line) {
          const edges = [rect.top, ...breaks.map(br => br.getBoundingClientRect().bottom), rect.bottom];
          if (edges.every((edge, i) => !i || edge > edges[i - 1]!)) {
            edges.slice(1).forEach((bottom, i) => mark(owners[line + i], edges[i]!, bottom));
            return;
          }
        }
      }
      let author: Author | undefined;
      for (let i = line; i <= end; i++) {
        if (!rows[i]?.trim()) continue;
        const next = owners[i];
        if (!next || (author && next !== author)) { previous = undefined; return; }
        author = next;
      }
      if (!author) { previous = undefined; return; }
      const nested = element.matches("li") && element.querySelector(":scope > :is(ul, ol)");
      mark(author, rect.top, nested && nested.getBoundingClientRect().top || rect.bottom);
    };
    for (const element of sizer.children) {
      const section = byElement.get(element);
      const block = element.firstElementChild;
      if (!section || !block || element.matches(".mod-header, .mod-footer, .el-frontmatter")) continue;
      const start = section.start.line;
      if (start < skip) continue;
      if (block.matches('.internal-embed, [class*="block-language-"]')) {
        previous = undefined;
        continue;
      }
      let end = section.end.line - Number(section.end.col === 0 && section.end.line > start);
      while (end > start && !rows[end]?.trim()) end--;
      const table = block.matches("table") ? block as HTMLTableElement :
        block.matches(".table-wrapper") ? block.querySelector("table") : null;
      if (table) {
        previous = undefined;
        if (table.closest(".internal-embed, pre, code") || end - start !== table.rows.length ||
          !rows[start]?.includes("|") || !isTableDivider(rows[start + 1] ?? "")) continue;
        for (const row of tableAuthors(table, start, owners)) mark(row.author, row.top, row.bottom);
        previous = undefined;
      } else if (block.matches("ul, ol")) {
        const items = [...block.querySelectorAll<HTMLElement>("li[data-line]")].filter(item => !item.closest(".internal-embed"));
        items.forEach((item, index) => {
          const next = items[index + 1];
          add(item, start + Number(item.dataset.line), next ? start + Number(next.dataset.line) - 1 : end);
        });
      } else add(block, start, end);
    }
    layer.style.left = left + "px";
    if (last.length === marks.length && marks.every((mark, i) => {
      const old = last[i]!;
      return old.author === mark.author && old.top === mark.top && old.bottom === mark.bottom;
    })) return;
    last = marks;
    layer.replaceChildren(...marks.map(({ author, top, bottom }, index) => {
      const mark = preview.ownerDocument.createElement("span");
      mark.className = "miao-authored-line";
      mark.dataset.miaoAuthor = author;
      mark.dataset.miaoAuthorLabel = author === "me" ? "我" : AGENT_LABELS[author];
      mark.style.top = top + "px";
      mark.style.height = Math.min(bottom, marks[index + 1]?.top ?? Infinity) - top + "px";
      return mark;
    }));
  };
  function schedule() {
    if (!disposed && frame == null) frame = win.requestAnimationFrame(draw);
  }
  const refresh = () => { authors = undefined; schedule(); };
  const unsubscribe = authorship.subscribe(refresh);
  const resize = new ResizeObserver(schedule);
  resize.observe(preview);
  const mutation = new MutationObserver(records => {
    if (records.some(r => r.target === preview || sizer?.contains(r.target))) schedule();
  });
  mutation.observe(preview, { subtree: true, childList: true, characterData: true });
  void authorship.load(path).then(refresh, schedule);
  schedule();
  return () => {
    disposed = true;
    unsubscribe();
    resize.disconnect();
    mutation.disconnect();
    if (frame != null) win.cancelAnimationFrame(frame);
    layer.remove();
    preview.classList.remove("miao-authorship-enabled");
  };
}
