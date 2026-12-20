import { StateEffect, StateField, type Text, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import {
  type AppliedEdit, type AppliedEditBoard
} from "../core/appliedEdits";
import { AGENT_COLORS } from "../core/presence";
import { slashReceipt, type Box, type SlashMenu } from "./slashReceipt";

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

const reveal = StateEffect.define<{ id: string; first: number }>();
export function revealSlash(view: EditorView, id: string, first: number): void {
  view.dispatch({ effects: [EditorView.scrollIntoView(view.state.doc.line(first).from, { y: "center" }),
    reveal.of({ id, first })] });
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

function ensureTipHost(view: EditorView): HTMLElement {
  const parent = view.dom.parentElement ?? view.dom;
  let host = parent.querySelector(".miao-applied-tip-host") as HTMLElement | null;
  if (!host) {
    host = document.createElement("div");
    host.className = "miao-applied-tip-host";
    parent.append(host);
  }
  return host;
}

function buildTip(entry: AppliedEdit, close: () => void): HTMLElement {
  const tip = document.createElement("div");
  tip.className = "miao-applied-tip";
  tip.style.setProperty("--miao-agent", AGENT_COLORS[entry.agent]);
  tip.setAttribute("data-miao-applied-tip", entry.id);
  tip.setAttribute("role", "dialog");

  const who = document.createElement("span");
  who.className = "miao-applied-tip-author";
  who.textContent = entry.author;
  tip.append(who);

  const actions = document.createElement("div");
  actions.className = "miao-applied-tip-actions";
  const button = (label: string, run: () => void) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "miao-text-button";
    btn.textContent = label;
    btn.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      close();
      run();
    };
    actions.append(btn);
  };
  button(entry.source === "comment" ? "查看修改" : "查看过程", entry.actions.viewProcess);
  if (entry.actions.undo) button("撤销", () => { void Promise.resolve(entry.actions.undo?.()); });
  button("继续调整", entry.actions.continueAdjust);
  tip.append(actions);
  return tip;
}

function placeTip(view: EditorView, tip: HTMLElement, anchor: HTMLElement): void {
  const host = ensureTipHost(view);
  const hostRect = host.getBoundingClientRect();
  const markRect = anchor.getBoundingClientRect();
  const scrollRect = view.scrollDOM.getBoundingClientRect();
  tip.style.visibility = "hidden";
  host.append(tip);
  const tipRect = tip.getBoundingClientRect();
  let left = markRect.left - hostRect.left;
  let top = markRect.top - hostRect.top - tipRect.height - 6;
  // Keep inside the editor scrollport; prefer above, else below.
  if (top < scrollRect.top - hostRect.top + 4) {
    top = markRect.bottom - hostRect.top + 6;
  }
  left = Math.max(4, Math.min(left, hostRect.width - tipRect.width - 4));
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
  tip.style.visibility = "";
}

export function appliedEditExtension(bridge: AppliedEditBridge): Extension {
  return [
    appliedField,
    ViewPlugin.define(view => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastSig: string | undefined = "";
      let tip: TipState | undefined;
      let jumping: ReturnType<typeof setTimeout> | undefined;
      let hover: ReturnType<typeof setTimeout> | undefined;
      let flashes: HTMLElement[] = [];
      const clearFlash = () => { flashes.forEach(layer => layer.remove()); flashes = []; };
      const hideSlash = () => {
        clearTimeout(hover);
        if (tip?.el.classList.contains("miao-slash-receipt")) hideTip(true);
      };

      const hideTip = (immediate = false) => {
        if (!tip) return;
        clearTimeout(tip.hideTimer);
        if (immediate) {
          tip.el.remove();
          tip = undefined;
          return;
        }
        tip.hideTimer = setTimeout(() => {
          tip?.el.remove();
          tip = undefined;
        }, tip.el.classList.contains("miao-slash-receipt") ? 420 : 160);
      };

      const showTip = (id: string, anchor: HTMLElement) => {
        const path = bridge.path(view);
        const entry = path ? bridge.applied.list(path).find(item => item.id === id) : undefined;
        // Slash hover can interrupt its outline. Comments retain their existing delay.
        if (!entry || entry.hidden || (entry.source === "comment" && entry.phase !== "ready")) return;
        if (entry.source === "slash") clearFlash();
        if (tip?.id === id && tip.hunk === anchor.dataset.miaoHunk) {
          clearTimeout(tip.hideTimer);
          tip.hideTimer = undefined;
          return;
        }
        hideTip(true);
        const close = () => hideTip(true);
        const groups = entry.source === "slash" ? slashGroups(view.state.doc, bridge.applied.list(entry.notePath)).get(id) : undefined;
        const index = groups?.findIndex(group => String(group.first) === anchor.dataset.miaoHunk) ?? -1;
        const jump = groups && groups.length > 1 && index >= 0 ? {
          label: (index + 1) + "/" + groups.length + " 处",
          run: () => revealSlash(view, id, groups[(index + 1) % groups.length]!.first)
        } : undefined;
        const receipt = entry.source === "slash" ? slashReceipt(view, entry, anchor, close, bridge.menu, jump) : undefined;
        const el = entry.source === "comment" ? buildTip(entry, close) : receipt?.el;
        if (!el) return;
        el.addEventListener("mouseenter", () => {
          if (tip?.id === id) clearTimeout(tip.hideTimer);
        });
        el.addEventListener("mouseleave", () => hideTip());
        if (entry.source === "comment") placeTip(view, el, anchor);
        tip = { id, el, anchor, hunk: anchor.dataset.miaoHunk, safe: receipt?.safe };
      };

      const refresh = () => {
        const path = bridge.path(view);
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
        if (tip && !visible.some(item => item.id === tip!.id && (item.phase === "ready" || item.source === "slash"))) {
          hideTip(true);
        }
      };

      const schedule = () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (view.dom.isConnected) refresh();
        }, 48);
      };

      const onOver = (event: MouseEvent) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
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
      const keydown = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        clearTimeout(jumping);
        dismiss();
      };
      const off = bridge.applied.subscribe(schedule);
      view.dom.ownerDocument.addEventListener("keydown", keydown, true);
      view.dom.addEventListener("mousemove", track);
      view.dom.addEventListener("mouseleave", leave);
      view.contentDOM.addEventListener("mousedown", dismiss);
      view.scrollDOM.addEventListener("scroll", dismiss);
      view.contentDOM.addEventListener("mouseover", onOver);
      view.contentDOM.addEventListener("mouseout", onOut);
      schedule();

      return {
        update(update) {
          const path = bridge.path(update.view);
          if (update.docChanged || update.selectionSet) clearTimeout(jumping);
          for (const tr of update.transactions) for (const effect of tr.effects) if (effect.is(reveal)) {
            const { id, first } = effect.value;
            clearTimeout(jumping);
            // Let CM materialize the destination viewport before measuring it.
            jumping = setTimeout(() => {
              const line = view.contentDOM.querySelector<HTMLElement>(`[data-miao-hunk="${first}"]`);
              if (line?.dataset.miaoApplied === id) showTip(id, line);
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
            if (changes.length) bridge.applied.mapNote(path, changes.reverse());
            // Splitting or joining lines can change the blocks without moving a diff.
            if (entries.some(entry => entry.source === "slash") &&
                changes.some(c => c.insert.includes("\n") || c.to > update.startState.doc.lineAt(c.from).to)) {
              lastSig = undefined;
              schedule();
            }
          }
          if (update.docChanged || update.viewportChanged) {
            // Reposition open tip cheaply; never re-diff the note.
            if (tip?.el.isConnected && !tip.el.classList.contains("miao-slash-receipt")) {
              const anchor = update.view.contentDOM.querySelector(`[data-miao-applied="${CSS.escape(tip.id)}"]`);
              if (anchor instanceof HTMLElement) placeTip(update.view, tip.el, anchor);
              else hideTip(true);
            }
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
          view.scrollDOM.removeEventListener("scroll", dismiss);
          hideTip(true);
          off();
          view.contentDOM.removeEventListener("mouseover", onOver);
          view.contentDOM.removeEventListener("mouseout", onOut);
          view.dom.parentElement?.querySelector(".miao-applied-tip-host")?.remove();
        }
      };
    })
  ];
}
