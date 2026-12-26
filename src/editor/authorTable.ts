import { tr } from "../i18n";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { AGENT_LABELS } from "../runtime/runtimeSelection";
import type { Author } from "../core/authorship";

export function isTableDivider(text: string): boolean {
  return /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(text);
}

// Obsidian renders the header and data rows, but not the Markdown alignment row.
export function tableAuthors(table: HTMLTableElement, start: number, authors: readonly (Author | undefined)[]) {
  return Array.from(table.rows, (row, index) => {
    const { top, bottom } = row.getBoundingClientRect();
    return { author: authors[start + (index ? index + 1 : 0)], top, bottom };
  });
}

// CM replaces the source lines with a single scrolling block. Keep the labels
// in the outer document scroller, not inside the editable cells or their DOM.
export function tableLayer(view: EditorView) {
  const layer = view.dom.ownerDocument.createElement("div");
  layer.className = "miao-table-authors";
  layer.ariaHidden = "true";
  let source: Text | undefined, owners: readonly (Author | undefined)[] = [], skip = 0;
  const schedule = () => {
    if (source !== view.state.doc) return;
    view.requestMeasure({ key: layer, read, write });
  };
  const observer = new MutationObserver(records => {
    if (records.some(r => r.target === view.dom ||
      (r.target !== view.contentDOM && (r.target as Element).closest(".cm-table-widget")))) schedule();
  });
  const resize = new ResizeObserver(schedule);
  function read() {
    if (source !== view.state.doc) return;
    const { contentDOM } = view;
    // Obsidian can move scrollDOM children into a centred .cm-sizer. Measure
    // relative to the overlay itself, not an assumed CSS containing block.
    let origin: DOMRect | undefined;
    const marks: { author: Author; left: number; top: number; bottom: number }[] = [];
    for (const widget of contentDOM.children) {
      if (!widget.matches(".cm-table-widget:not(.is-loading)")) continue;
      const table = widget.querySelector("table");
      if (!table || table.closest(".internal-embed, .cm-content") !== contentDOM) continue;
      const from = view.posAtDOM(widget), header = source.lineAt(from);
      const end = view.lineBlockAt(from + 1).to;
      if (header.number <= skip || !header.text.includes("|") || header.number >= source.lines ||
        !isTableDivider(source.line(header.number + 1).text) ||
        source.lineAt(end).number - header.number !== table.rows.length) continue;
      origin ??= layer.getBoundingClientRect();
      const left = table.getBoundingClientRect().left + widget.scrollLeft - origin.left;
      let previous: typeof marks[number] | undefined;
      for (const { author, top, bottom } of tableAuthors(table, header.number - 1, owners)) {
        if (!author || bottom <= top) { previous = undefined; continue; }
        if (previous?.author === author) previous.bottom = bottom - origin.top;
        else marks.push(previous = { author, left, top: top - origin.top, bottom: bottom - origin.top });
      }
    }
    return marks;
  }
  function write(data: ReturnType<typeof read>) {
    if (!data || !source) return;
    layer.replaceChildren(...data.map(({ author, left, top, bottom }) => {
      const mark = layer.ownerDocument.createElement("span");
      mark.className = "miao-authored-line";
      mark.dataset.miaoAuthor = author;
      mark.dataset.miaoAuthorLabel = author === "me" ? tr("我", "Me") : AGENT_LABELS[author];
      mark.style.left = left + "px";
      mark.style.top = top + "px";
      mark.style.height = bottom - top + "px";
      return mark;
    }));
  }
  return {
    update(authors: readonly (Author | undefined)[], frontmatter: number) {
      if (!layer.parentNode) view.scrollDOM.append(layer);
      if (!source) {
        observer.observe(view.contentDOM, { subtree: true, childList: true });
        observer.observe(view.dom, { attributeFilter: ["class"] });
        resize.observe(view.scrollDOM);
        view.contentDOM.addEventListener("scroll", schedule, true);
      }
      source = view.state.doc;
      owners = authors;
      skip = frontmatter;
      schedule();
    },
    schedule,
    clear() {
      source = undefined;
      observer.disconnect();
      resize.disconnect();
      view.contentDOM.removeEventListener("scroll", schedule, true);
      layer.remove();
    }
  };
}
