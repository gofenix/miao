import { StateEffect, StateField, type Text, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import {
  type AppliedEdit, type AppliedEditBoard
} from "../core/appliedEdits";
import { AGENT_COLORS } from "../core/presence";
import { restoreEditorFocus, slashReceipt, type Box, type SlashMenu } from "./slashReceipt";

const setApplied = StateEffect.define<AppliedEdit[]>();

// Use logical lines from the whole document, including CM's offscreen content.
// A leading newline belongs to an insertion, not the line preceding it.
export function slashGroups(doc: Text, entries: AppliedEdit[]) {
  const lines = new Map<number, string>();
  for (const entry of entries) {
    if (entry.source !== "slash" || entry.hidden) continue;
    for (const range of entry.ranges) {
      let from = Math.max(0, Math.min(range.from, doc.length));
      const to = Math.max(from, Math.min(range.to, doc.length));
      while (from < to && from === doc.lineAt(from).to) from++;
      const last = doc.lineAt(Math.max(from, to - 1)).number;
      for (let n = doc.lineAt(from).number; n <= last; n++) lines.set(n, entry.id);
    }
  }
  const groups = new Map<string, { first: number; last: number }[]>();
  for (const line of [...lines.keys()].sort((a, b) => a - b)) {
    const id = lines.get(line)!;
    const items = groups.get(id) ?? [];
    const prior = items.at(-1);
    if (prior && line === prior.last + 1) prior.last = line;
    else items.push({ first: line, last: line });
    groups.set(id, items);
  }
  return groups;
}

export function receiptGroups(doc: Text, entry: AppliedEdit, entries: AppliedEdit[]) {
  if (entry.source !== "slash") return slashGroups(doc, [{ ...entry, source: "slash" }]).get(entry.id);
  return slashGroups(doc, entries).get(entry.id);
}

const reveal = StateEffect.define<{ id: string; first: number; focus: boolean }>();
export function revealSlash(view: EditorView, id: string, first: number, focus = false): void {
  view.dispatch({ effects: [EditorView.scrollIntoView(view.state.doc.line(first).from, { y: "center" }),
    reveal.of({ id, first, focus })] });
}

type AppliedPaint = {
  id: string;
  phase: AppliedEdit["phase"];
  agent: AppliedEdit["agent"];
  author: string;
};

class AppliedDeleteMark extends WidgetType {
  constructor(private readonly paint: AppliedPaint) { super(); }
  override eq(other: AppliedDeleteMark): boolean {
    return this.paint.id === other.paint.id && this.paint.phase === other.paint.phase;
  }
  override toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "miao-applied-delete" + (this.paint.phase === "flash" ? " is-flash" : " is-ready");
    el.style.setProperty("--miao-agent", AGENT_COLORS[this.paint.agent]);
    el.setAttribute("data-miao-applied", this.paint.id);
    el.setAttribute("aria-label", this.paint.author + " 的修改");
    return el;
  }
  override ignoreEvent(): boolean { return false; }
}

const appliedField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const effect of tr.effects) if (effect.is(setApplied)) {
      const widgets = [];
      const doc = tr.state.doc;
      for (const entry of effect.value) {
        if (entry.source === "slash") continue;
        const paint: AppliedPaint = {
          id: entry.id, phase: entry.phase, agent: entry.agent, author: entry.author
        };
        for (const range of entry.ranges) {
          const from = Math.max(0, Math.min(range.from, doc.length));
          const to = Math.max(from, Math.min(range.to, doc.length));
          if (to > from) {
            widgets.push(Decoration.mark({
              class: "miao-applied-mark" + (entry.phase === "flash" ? " is-flash" : " is-ready"),
              attributes: {
                "data-miao-applied": entry.id,
                style: `--miao-agent:${AGENT_COLORS[entry.agent]}`,
                "aria-label": entry.author + " 的修改"
              }
            }).range(from, to));
          } else {
            widgets.push(Decoration.widget({
              widget: new AppliedDeleteMark(paint), side: 1
            }).range(from));
          }
        }
      }
      for (const [id, groups] of slashGroups(doc, effect.value)) {
        for (const { first, last } of groups) for (let n = first; n <= last; n++) {
          widgets.push(Decoration.line({
            class: "miao-slash-mark",
            attributes: { "data-miao-applied": id, "data-miao-hunk": String(first) }
          }).range(doc.line(n).from));
        }
      }
      value = Decoration.set(widgets, true);
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field)
});

export type AppliedEditBridge = {
  applied: AppliedEditBoard;
  menu?: SlashMenu;
  path: (view: EditorView) => string | undefined;
};

type TipState = {
  id: string;
  el: HTMLElement;
  hunk?: string;
  anchor: HTMLElement;
  safe?: Box;
  hideTimer?: ReturnType<typeof setTimeout>;
};

export function appliedEditExtension(bridge: AppliedEditBridge): Extension {
  return [
    appliedField,
    ViewPlugin.define(view => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastSig: string | undefined = "";
      let attachedPath: string | undefined;
      let mapping = false;
      let tip: TipState | undefined;
      let jumping: ReturnType<typeof setTimeout> | undefined;
      let hover: ReturnType<typeof setTimeout> | undefined;
      let tap: ReturnType<typeof setTimeout> | undefined;
      let flashes: HTMLElement[] = [];
      const clearFlash = () => { flashes.forEach(layer => layer.remove()); flashes = []; };
      const hideSlash = () => {
        clearTimeout(hover);
        hideTip(true);
      };

      const hideTip = (immediate = false) => {
        if (!tip) return;
        clearTimeout(tip.hideTimer);
        if (immediate) {
          tip.el.remove();
          tip = undefined;
          return;
        }
        if (tip.el.contains(view.dom.ownerDocument.activeElement)) return;
        tip.hideTimer = setTimeout(() => {
          tip?.el.remove();
          tip = undefined;
        }, 420);
      };

      const showTip = (id: string, anchor: HTMLElement, focus = false) => {
        const path = bridge.path(view);
        const entry = bridge.applied.get(id);
        if (!entry || entry.notePath !== path || entry.hidden) return;
        if (entry.source === "slash") clearFlash();
        if (tip?.id === id && (tip.anchor === anchor || (tip.hunk && tip.hunk === anchor.dataset.miaoHunk))) {
          if (focus) tip.el.querySelector("button")?.focus({ preventScroll: true });
          clearTimeout(tip.hideTimer);
          tip.hideTimer = undefined;
          return;
        }
        hideTip(true);
        const close = () => hideTip(true);
        const groups = receiptGroups(view.state.doc, entry, bridge.applied.list(entry.notePath));
        const line = anchor.dataset.miaoHunk ? Number(anchor.dataset.miaoHunk) : view.state.doc.lineAt(view.posAtDOM(anchor)).number;
        const index = groups?.findIndex(group => group.first <= line && group.last >= line) ?? -1;
        const jump = groups && groups.length > 1 && index >= 0 ? {
          label: (index + 1) + "/" + groups.length + " 处",
          run: () => revealSlash(view, id, groups[(index + 1) % groups.length]!.first, focus)
        } : undefined;
        const receipt = slashReceipt(view, entry, anchor, close, bridge.menu, jump);
        const el = receipt?.el;
        if (!el) return;
        el.addEventListener("mouseenter", () => {
          if (tip?.id === id) clearTimeout(tip.hideTimer);
        });
        el.addEventListener("mouseleave", () => hideTip());
        el.addEventListener("focusout", event => {
          if (event.relatedTarget instanceof Node && !el.contains(event.relatedTarget)) close();
        });
        if (focus) el.querySelector("button")?.focus({ preventScroll: true });
        tip = { id, el, anchor, hunk: anchor.dataset.miaoHunk, safe: receipt?.safe };
      };

      const refresh = () => {
        const path = bridge.path(view);
        if (attachedPath !== path) {
          attachedPath = path;
          if (path && bridge.applied.list(path).length) bridge.applied.reattach(path, view.state.doc.toString());
        }
        const visible = path ? bridge.applied.list(path).filter(entry => !entry.hidden) : [];
        const sig = visible.map(item =>
          item.id + "/" + item.createdAt + "/" + item.phase + "/" + item.ranges.map(r => r.from + "-" + r.to).join(",")
        ).join("|");
        if (sig !== lastSig) {
          lastSig = sig;
          view.dispatch({ effects: setApplied.of(visible) });
          if (tip?.hunk && (!tip.anchor.isConnected || tip.anchor.dataset.miaoApplied !== tip.id)) hideSlash();
          clearFlash();
          for (const entry of visible) {
            if (entry.source !== "slash" || entry.phase !== "flash") continue;
            const layer = slashReceipt(view, entry);
            if (layer) flashes.push(layer.el);
          }
        }
        if (tip && !visible.some(item => item.id === tip!.id)) {
          hideTip(true);
        }
      };

      const schedule = () => {
        if (timer || mapping) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (view.dom.isConnected) refresh();
        }, 48);
      };

      const onOver = (event: MouseEvent) => {
        const target = event.target;
        if (event.buttons || !(target instanceof Element)) return;
        const mark = target.closest("[data-miao-applied]") as HTMLElement | null;
        if (!mark) return;
        const id = mark.getAttribute("data-miao-applied");
        if (!id) return;
        if (mark.dataset.miaoHunk && (tip?.id !== id || tip.hunk !== mark.dataset.miaoHunk)) {
          clearTimeout(hover);
          if (!event.buttons) hover = setTimeout(() => {
            if (mark.isConnected && mark.dataset.miaoApplied === id) showTip(id, mark);
          }, 250);
        } else showTip(id, mark);
      };
      const touch = (event: PointerEvent) => {
        if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
        const mark = event.target instanceof Element && event.target.closest<HTMLElement>("[data-miao-applied]");
        clearTimeout(tap);
        if (mark && mark.dataset.miaoApplied) {
          const id = mark.dataset.miaoApplied;
          // Synthetic mouse and caret events follow touchend. Wait for CM to settle
          // without allowing those events to cancel a genuine tap.
          tap = setTimeout(() => {
            if (mark.isConnected && mark.dataset.miaoApplied === id && view.state.selection.main.empty) showTip(id, mark);
          }, 120);
        }
      };
      const onOut = (event: MouseEvent) => {
        clearTimeout(hover);
        const related = event.relatedTarget;
        if (related instanceof Node) {
          if (tip?.el.contains(related)) return;
          const mark = related instanceof Element ? related.closest("[data-miao-applied]") : null;
          if (mark?.getAttribute("data-miao-applied") === tip?.id) return;
        }
        hideTip();
      };

      // Traverse the blank area between the ink and the toolbar without
      // adding any hit target above the editor or reading layout on movement.
      const track = (event: MouseEvent) => {
        const safe = tip?.safe;
        if (!safe || !tip) return;
        if (event.clientX >= safe.left && event.clientX <= safe.right &&
            event.clientY >= safe.top && event.clientY <= safe.bottom) {
          clearTimeout(tip.hideTimer);
          tip.hideTimer = undefined;
        } else if (!tip.hideTimer) hideTip();
      };
      const leave = () => { if (tip?.safe) hideTip(); };
      const dismiss = () => { hideSlash(); clearFlash(); };
      const cancelTap = () => clearTimeout(tap);
      const scroll = () => { cancelTap(); dismiss(); };
      const keydown = (event: KeyboardEvent) => {
        cancelTap();
        if (event.key !== "Escape") return;
        clearTimeout(jumping);
        const focused = tip?.el.contains(view.dom.ownerDocument.activeElement);
        dismiss();
        if (focused) {
          event.preventDefault();
          event.stopPropagation();
          restoreEditorFocus(view);
        }
      };
      const off = bridge.applied.subscribe(schedule);
      view.dom.ownerDocument.addEventListener("keydown", keydown, true);
      view.dom.addEventListener("mousemove", track);
      view.dom.addEventListener("mouseleave", leave);
      view.contentDOM.addEventListener("mousedown", dismiss);
      view.contentDOM.addEventListener("pointerdown", cancelTap);
      view.contentDOM.addEventListener("pointerup", touch);
      view.scrollDOM.addEventListener("scroll", scroll);
      view.contentDOM.addEventListener("mouseover", onOver);
      view.contentDOM.addEventListener("mouseout", onOut);
      schedule();

      return {
        update(update) {
          const path = bridge.path(update.view);
          if (update.docChanged) cancelTap();
          if (path !== attachedPath) { schedule(); return; }
          if (update.docChanged || update.selectionSet) clearTimeout(jumping);
          for (const tr of update.transactions) for (const effect of tr.effects) if (effect.is(reveal)) {
            const { id, first, focus } = effect.value;
            clearTimeout(jumping);
            // Let CM materialize the destination viewport before measuring it.
            jumping = setTimeout(() => {
              for (const line of view.contentDOM.querySelectorAll<HTMLElement>("[data-miao-applied]")) {
                if (line.dataset.miaoApplied !== id) continue;
                const n = line.dataset.miaoHunk ? Number(line.dataset.miaoHunk) : view.state.doc.lineAt(view.posAtDOM(line)).number;
                if (n === first) { showTip(id, line, focus); break; }
              }
            }, 100);
          }
          if (update.docChanged || update.selectionSet) dismiss();
          else if (update.geometryChanged) hideSlash();
          const entries = path ? bridge.applied.list(path) : [];
          if (!path || !entries.length) {
            if (lastSig) schedule();
            return;
          }
          if (update.docChanged) {
            const changes: { from: number; to: number; insert: string }[] = [];
            update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
              changes.push({ from: fromA, to: toA, insert: inserted.toString() });
            });
            // CM maps existing decorations on ordinary typing. Rebuild for line
            // regrouping or a comment boundary removed by a replacement.
            const regroup = changes.some(c => c.insert.includes("\n") || c.to > update.startState.doc.lineAt(c.from).to ||
              entries.some(entry => entry.source !== "slash" && entry.ranges.some(r =>
                (c.from <= r.from && c.to >= r.from) || (c.from <= r.to && c.to >= r.to))));
            mapping = !regroup;
            try { bridge.applied.mapNote(path, changes.reverse()); }
            finally { mapping = false; }
            if (regroup) { lastSig = undefined; schedule(); }
          }
        },
        destroy() {
          clearTimeout(timer);
          clearTimeout(jumping);
          dismiss();
          view.dom.ownerDocument.removeEventListener("keydown", keydown, true);
          view.dom.removeEventListener("mousemove", track);
          view.dom.removeEventListener("mouseleave", leave);
          view.contentDOM.removeEventListener("mousedown", dismiss);
          cancelTap();
          view.contentDOM.removeEventListener("pointerdown", cancelTap);
          view.contentDOM.removeEventListener("pointerup", touch);
          view.scrollDOM.removeEventListener("scroll", scroll);
          hideTip(true);
          off();
          view.contentDOM.removeEventListener("mouseover", onOver);
          view.contentDOM.removeEventListener("mouseout", onOut);
        }
      };
    })
  ];
}
