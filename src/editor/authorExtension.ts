import { tr } from "../i18n";
import { StateEffect, Transaction, type ChangeSet, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { Author, Authorship } from "../core/authorship";
import { AGENT_LABELS } from "../runtime/runtimeSelection";
import { tableLayer } from "./authorTable";

type AuthorSource = Pick<Authorship, "authors" | "load" | "edited" | "subscribe">;
type Pending = { before: Text; after: Text; changes: ChangeSet };
const refreshAuthors = StateEffect.define<null>();

// Report changed rows in the final document. At a line boundary the untouched
// prefix/suffix belongs to its original author, including after whole-line deletion.
function changedLines({ before, after, changes }: Pending) {
  const ranges: { from: number; to: number }[] = [];
  changes.iterChanges((fromA, toA, fromB, toB) => {
    const first = after.lineAt(fromB), last = after.lineAt(toB);
    let from = first.number - 1, to = last.number - 1;
    if (first.to === fromB && before.lineAt(fromA).to === fromA) from++;
    if (last.from === toB && before.lineAt(toA).from === toA) to--;
    if (from > to) return;
    const prior = ranges.at(-1);
    if (prior && from <= prior.to + 1) prior.to = Math.max(prior.to, to);
    else ranges.push({ from, to });
  });
  return ranges;
}

function visibleAuthors(view: EditorView, authors: readonly (Author | undefined)[], skip: number): DecorationSet {
  const marks = [];
  const doc = view.state.doc;
  let last = skip;
  for (const { from, to } of view.visibleRanges) {
    const end = doc.lineAt(to).number;
    let previous: Author | undefined;
    for (let n = Math.max(last + 1, doc.lineAt(from).number); n <= end; n++) {
      const line = doc.line(n);
      // A replaced block's first and last lines can still touch visibleRanges
      // at their endpoints. Neither belongs to the paragraph on either side.
      if (line.to <= from || line.from >= to || !line.text.trim()) continue;
      const author = authors[n - 1];
      if (author) {
        const attributes: Record<string, string> = { "data-miao-author": author };
        if (author !== previous) attributes["data-miao-author-label"] = author === "me" ? tr("我", "Me") : AGENT_LABELS[author];
        const deco = Decoration.line({ class: "miao-authored-line", attributes });
        // Only bridge blank lines between two visible rows with the same author.
        for (let i = previous === author ? last + 1 : n; i <= n; i++) marks.push(deco.range(doc.line(i).from));
      }
      previous = author;
      last = n;
    }
  }
  return Decoration.set(marks);
}

export function createAuthorExtension(authorship: AuthorSource, path: (view: EditorView) => string | undefined,
  enabled: () => boolean) {
  const markdownPath = (view: EditorView) => {
    if (view.dom.closest(".cm-table-widget, .internal-embed")) return;
    const file = path(view);
    return file && /\.md$/i.test(file) ? file : undefined;
  };
  const editors = new Set<{ refresh(): void; flush(): void }>();
  const collaborativeViews = new WeakSet<EditorView>();
  const setCollaborative = (view: EditorView, on: boolean) => {
    if (on) collaborativeViews.add(view);
    else collaborativeViews.delete(view);
    view.dom.classList.toggle("miao-authorship-enabled", on);
  };
  const plugin = ViewPlugin.define(view => {
    const tables = tableLayer(view);
    let file = markdownPath(view);
    let pending: Pending | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let authors: readonly (Author | undefined)[] = [], skip = 0;
    let lastDoc: Text | undefined, lastAuthorsFile: string | undefined;
    let queued = false;
    const flush = () => {
      clearTimeout(timer);
      const batch = pending;
      pending = undefined;
      if (file && batch) authorship.edited(file, batch.after.toString(), changedLines(batch));
    };
    const refresh = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (editors.has(editor)) view.dispatch({ effects: refreshAuthors.of(null) });
      });
    };
    const load = () => {
      if (file && enabled()) void authorship.load(file);
      refresh();
    };
    const off = authorship.subscribe(() => { lastDoc = undefined; if (file && enabled()) refresh(); });
    const editor = {
      decorations: Decoration.none,
      refresh: load,
      flush,
      update(update: ViewUpdate) {
        const next = markdownPath(view);
        if (next !== file) {
          tables.clear();
          flush();
          file = next;
          lastDoc = undefined;
          this.decorations = Decoration.none;
          if (!file) setCollaborative(view, false);
          load();
          return;
        }
        if (!file) {
          tables.clear();
          setCollaborative(view, false);
          this.decorations = Decoration.none;
          return;
        }
        if (update.docChanged) {
          this.decorations = this.decorations.map(update.changes);
          for (const tr of update.transactions) {
            if (!tr.docChanged) continue;
            if (tr.annotation(Transaction.remote) || !(tr.isUserEvent("input") || tr.isUserEvent("delete"))) {
              flush();
              continue;
            }
            pending = { before: pending?.before ?? tr.startState.doc, after: tr.newDoc,
              changes: pending ? pending.changes.compose(tr.changes) : tr.changes };
          }
          clearTimeout(timer);
          timer = setTimeout(() => { flush(); refresh(); }, 140);
          return;
        }
        if (!enabled()) { tables.clear(); setCollaborative(view, false); this.decorations = Decoration.none; return; }
        if (pending) return;
        if (update.transactions.some(tr => tr.effects.some(effect => effect.is(refreshAuthors)))) {
          const doc = view.state.doc;
          if (doc !== lastDoc || file !== lastAuthorsFile) {
            lastDoc = doc;
            lastAuthorsFile = file;
            const text = doc.toString();
            authors = authorship.authors(file, text);
            skip = 0;
            if (/^\uFEFF?---[ \t]*\n/.test(text)) {
              const close = /\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
              if (close) skip = doc.lineAt(close.index + 1).number;
            }
          }
        } else if (!update.viewportChanged) {
          if (update.geometryChanged) tables.schedule();
          return;
        }
        tables.update(authors, skip);
        const collaborative = authors.some(author => author && author !== "me");
        setCollaborative(view, collaborative);
        this.decorations = collaborative ? visibleAuthors(view, authors, skip) : Decoration.none;
      },
      destroy() {
        tables.clear();
        editors.delete(editor);
        off();
        flush();
      }
    };
    editors.add(editor);
    load();
    return editor;
  }, { decorations: value => value.decorations });
  return {
    extension: [plugin, EditorView.editorAttributes.of(view => ({ class: collaborativeViews.has(view) ? "miao-authorship-enabled" : "" }))],
    refresh: () => { for (const editor of editors) editor.refresh(); },
    flush: () => { for (const editor of editors) editor.flush(); }
  };
}
