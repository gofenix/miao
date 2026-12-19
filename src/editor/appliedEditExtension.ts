import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import {
  type AppliedEdit, type AppliedEditBoard
} from "../core/appliedEdits";
import { AGENT_COLORS } from "../core/presence";

const setApplied = StateEffect.define<AppliedEdit[]>();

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
      for (const entry of effect.value) {
        const paint: AppliedPaint = {
          id: entry.id, phase: entry.phase, agent: entry.agent, author: entry.author
        };
        for (const range of entry.ranges) {
          const from = Math.max(0, Math.min(range.from, tr.state.doc.length));
          const to = Math.max(from, Math.min(range.to, tr.state.doc.length));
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
      value = Decoration.set(widgets, true);
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field)
});

export type AppliedEditBridge = {
  applied: AppliedEditBoard;
  path: (view: EditorView) => string | undefined;
};

type TipState = {
  id: string;
  el: HTMLElement;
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
      let lastSig = "";
      let tip: TipState | undefined;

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
        }, 160);
      };

      const showTip = (id: string, anchor: HTMLElement) => {
        const path = bridge.path(view);
        const entry = path ? bridge.applied.list(path).find(item => item.id === id) : undefined;
        // Hover actions only after the flash fade — never force-pop during highlight.
        if (!entry || entry.phase !== "ready") return;
        if (tip?.id === id) {
          clearTimeout(tip.hideTimer);
          tip.hideTimer = undefined;
          return;
        }
        hideTip(true);
        const el = buildTip(entry, () => hideTip(true));
        el.addEventListener("mouseenter", () => {
          if (tip?.id === id) clearTimeout(tip.hideTimer);
        });
        el.addEventListener("mouseleave", () => hideTip());
        placeTip(view, el, anchor);
        tip = { id, el };
      };

      const refresh = () => {
        const path = bridge.path(view);
        const visible = path ? bridge.applied.list(path) : [];
        const sig = visible.map(item =>
          item.id + "/" + item.phase + "/" + item.ranges.map(r => r.from + "-" + r.to).join(",")
        ).join("|");
        if (sig !== lastSig) {
          lastSig = sig;
          view.dispatch({ effects: setApplied.of(visible) });
        }
        if (tip && !visible.some(item => item.id === tip!.id && item.phase === "ready")) {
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
        if (id) showTip(id, mark);
      };
      const onOut = (event: MouseEvent) => {
        const related = event.relatedTarget;
        if (related instanceof Node) {
          if (tip?.el.contains(related)) return;
          const mark = related instanceof Element ? related.closest("[data-miao-applied]") : null;
          if (mark?.getAttribute("data-miao-applied") === tip?.id) return;
        }
        hideTip();
      };

      const off = bridge.applied.subscribe(schedule);
      view.contentDOM.addEventListener("mouseover", onOver);
      view.contentDOM.addEventListener("mouseout", onOut);
      refresh();

      return {
        update(update) {
          const path = bridge.path(update.view);
          if (!path) {
            if (lastSig) {
              lastSig = "";
              update.view.dispatch({ effects: setApplied.of([]) });
              hideTip(true);
            }
            return;
          }
          const active = bridge.applied.list(path);
          if (!active.length) {
            if (lastSig) {
              lastSig = "";
              update.view.dispatch({ effects: setApplied.of([]) });
              hideTip(true);
            }
            return;
          }
          if (update.docChanged) {
            const changes: { from: number; to: number; insert: string }[] = [];
            update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
              changes.push({ from: fromA, to: toA, insert: inserted.toString() });
            });
            if (changes.length) bridge.applied.mapNote(path, changes);
          }
          if (update.docChanged || update.viewportChanged) {
            // Reposition open tip cheaply; never re-diff the note.
            if (tip?.el.isConnected) {
              const anchor = update.view.contentDOM.querySelector(`[data-miao-applied="${CSS.escape(tip.id)}"]`);
              if (anchor instanceof HTMLElement) placeTip(update.view, tip.el, anchor);
              else hideTip(true);
            }
          }
        },
        destroy() {
          clearTimeout(timer);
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
