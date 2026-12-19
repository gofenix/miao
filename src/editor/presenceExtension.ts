import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import { AGENT_COLORS, paintsPresenceCaret, type AgentPresence, type PresenceBoard } from "../core/presence";
import { AGENT_LABELS } from "../runtime/runtimeSelection";
import { isPresenceOffscreen, presenceTipSignature } from "./presenceLayout";

const setPresence = StateEffect.define<AgentPresence[]>();

type PresencePaint = {
  id: string;
  phase: AgentPresence["phase"];
  agent: AgentPresence["agent"];
  label: string;
  fadeAt?: number;
  approximate: boolean;
};

class PresenceCaret extends WidgetType {
  constructor(private readonly paint: PresencePaint) { super(); }
  override eq(other: PresenceCaret): boolean {
    const a = this.paint, b = other.paint;
    return a.id === b.id && a.phase === b.phase && a.agent === b.agent &&
      a.label === b.label && a.fadeAt === b.fadeAt && a.approximate === b.approximate;
  }
  override toDOM(): HTMLElement {
    const color = AGENT_COLORS[this.paint.agent];
    // Zero-width anchor: nameplate floats above the line and never shifts wrapping.
    const el = document.createElement("span");
    el.className = "miao-presence-caret" + (this.paint.fadeAt ? " is-fading" : "") +
      (this.paint.approximate ? " is-approx" : "");
    el.style.setProperty("--miao-agent", color);
    el.title = this.paint.label;
    el.setAttribute("data-miao-presence", this.paint.id);
    el.setAttribute("aria-label", this.paint.label);
    const mark = document.createElement("span");
    mark.className = "miao-presence-mark";
    const name = document.createElement("span");
    name.className = "miao-presence-name";
    name.textContent = AGENT_LABELS[this.paint.agent];
    el.append(mark, name);
    return el;
  }
  override ignoreEvent(): boolean { return true; }
}

const presenceField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const effect of tr.effects) if (effect.is(setPresence)) {
      const widgets = [];
      for (const entry of effect.value) {
        // Precise marks only when we have a real range — never invent a cursor for file-level work.
        if (!entry.range || entry.approximate) continue;
        const from = Math.max(0, Math.min(entry.range.from, tr.state.doc.length));
        const to = Math.max(from, Math.min(entry.range.to, tr.state.doc.length));
        const paint: PresencePaint = {
          id: entry.id, phase: entry.phase, agent: entry.agent, label: entry.label,
          fadeAt: entry.fadeAt, approximate: entry.approximate
        };
        // Slash AI already has a teal block — keep presence for tips/status, skip duplicate caret.
        if (paintsPresenceCaret(entry)) {
          widgets.push(Decoration.widget({
            widget: new PresenceCaret(paint), side: -1
          }).range(from));
        }
        if (to > from) {
          widgets.push(Decoration.mark({
            class: "miao-presence-range agent-" + entry.agent + (entry.fadeAt ? " is-fading" : ""),
            attributes: {
              "data-miao-presence": entry.id,
              style: `--miao-agent:${AGENT_COLORS[entry.agent]}`
            }
          }).range(from, to));
        }
      }
      value = Decoration.set(widgets, true);
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field)
});

export type PresenceBridge = {
  presence: PresenceBoard;
  path: (view: EditorView) => string | undefined;
};

function ensureOffscreenTip(view: EditorView): HTMLElement {
  // Host on the source-view pane (outside cm-scroller) so the chip overlays
  // without shifting editor layout when it appears or disappears.
  const parent = view.dom.closest(".markdown-source-view") ?? view.dom.parentElement ?? view.dom;
  let tip = parent.querySelector(":scope > .miao-presence-offscreen") as HTMLElement | null;
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "miao-presence-offscreen";
    tip.hidden = true;
    tip.setAttribute("data-miao-tip-sig", "");
    parent.append(tip);
  }
  return tip;
}

/** Prefer the slash block / caret mark top — coordsAtPos alone sits below block widgets. */
function presenceCoords(view: EditorView, entry: AgentPresence): { top: number; bottom: number } | null {
  const root = view.dom;
  const block = root.querySelector(`[data-miao-inline="${CSS.escape(entry.id)}"]`);
  if (block instanceof HTMLElement) {
    const box = block.getBoundingClientRect();
    // Use the block header band so a tall straddling widget still counts as "above".
    return { top: box.top, bottom: Math.min(box.top + 24, box.bottom) };
  }
  const mark = root.querySelector(`[data-miao-presence="${CSS.escape(entry.id)}"]`);
  if (mark instanceof HTMLElement) {
    const box = mark.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom };
  }
  if (!entry.range) return null;
  try {
    return view.coordsAtPos(Math.max(0, Math.min(entry.range.from, view.state.doc.length)));
  } catch {
    return null;
  }
}

function syncOffscreenTip(view: EditorView, entries: AgentPresence[]): void {
  const tip = ensureOffscreenTip(view);
  const working = entries.filter(item =>
    item.phase === "working" || item.phase === "writing" || item.phase === "conflict" ||
    item.phase === "done");
  if (!working.length) {
    if (!tip.hidden) {
      tip.hidden = true;
      tip.replaceChildren();
      tip.setAttribute("data-miao-tip-sig", "");
      tip.dataset.miaoOff = "";
    }
    return;
  }
  const rect = view.scrollDOM.getBoundingClientRect();
  const prevOff = new Set((tip.dataset.miaoOff || "").split("|").filter(Boolean));
  const offscreen: AgentPresence[] = [];
  const fileLevel: AgentPresence[] = [];
  for (const entry of working) {
    // Done receipts only surface when the change is off-screen (or file-level).
    if (entry.phase === "done") {
      if (!entry.range || entry.approximate) {
        fileLevel.push(entry);
        continue;
      }
      if (isPresenceOffscreen(presenceCoords(view, entry), rect, prevOff.has(entry.id))) offscreen.push(entry);
      continue;
    }
    if (!entry.range || entry.approximate) {
      fileLevel.push(entry);
      continue;
    }
    if (isPresenceOffscreen(presenceCoords(view, entry), rect, prevOff.has(entry.id))) offscreen.push(entry);
  }
  const show = [...fileLevel, ...offscreen];
  tip.dataset.miaoOff = offscreen.map(item => item.id).join("|");
  if (!show.length) {
    if (!tip.hidden) {
      tip.hidden = true;
      tip.replaceChildren();
      tip.setAttribute("data-miao-tip-sig", "");
    }
    return;
  }
  const sig = presenceTipSignature(show);
  if (!tip.hidden && tip.getAttribute("data-miao-tip-sig") === sig) return;
  tip.hidden = false;
  tip.setAttribute("data-miao-tip-sig", sig);
  tip.replaceChildren();
  // One restrained chip — avoid stacking duplicate banners for the same agent.
  const seen = new Set<string>();
  for (const entry of show.slice(0, 3)) {
    const key = entry.agent + ":" + entry.phase + ":" + (entry.approximate ? "file" : "pos");
    if (seen.has(key)) continue;
    seen.add(key);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "miao-presence-offscreen-item";
    btn.style.setProperty("--miao-agent", AGENT_COLORS[entry.agent]);
    const label = entry.phase === "done"
      ? AGENT_LABELS[entry.agent] + " 已完成"
      : AGENT_LABELS[entry.agent] + (entry.approximate ? " · 正在处理当前笔记" : " · 正在其他位置处理");
    btn.textContent = label;
    btn.title = entry.label;
    if (!entry.approximate && entry.range) {
      const from = entry.range.from;
      btn.onclick = event => {
        event.preventDefault();
        // Jump only on explicit click — never auto-steal scroll.
        view.dispatch({
          selection: { anchor: Math.max(0, Math.min(from, view.state.doc.length)) },
          scrollIntoView: true
        });
      };
    } else {
      btn.disabled = true;
    }
    tip.append(btn);
  }
}

export function presenceEditorExtension(bridge: PresenceBridge): Extension {
  return [
    presenceField,
    ViewPlugin.define(view => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastSig = "";
      const refresh = () => {
        const path = bridge.path(view);
        const visible = path ? bridge.presence.list(path) : [];
        const sig = visible.map(item =>
          item.id + "/" + item.phase + "/" + item.range?.from + "/" + item.approximate).join("|");
        if (sig !== lastSig) {
          lastSig = sig;
          view.dispatch({ effects: setPresence.of(visible) });
        }
        syncOffscreenTip(view, visible);
      };
      const schedule = () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (view.dom.isConnected) refresh();
        }, 48);
      };
      const off = bridge.presence.subscribe(schedule);
      refresh();
      return {
        update(update) {
          const path = bridge.path(update.view);
          if (!path) return;
          const active = bridge.presence.list(path);
          // Fast path: no presence → skip change mapping and full remeasure.
          if (!active.length) {
            if (lastSig) {
              lastSig = "";
              update.view.dispatch({ effects: setPresence.of([]) });
              syncOffscreenTip(update.view, []);
            }
            return;
          }
          if (update.docChanged) {
            const changes: { from: number; to: number; insert: string }[] = [];
            update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
              changes.push({ from: fromA, to: toA, insert: inserted.toString() });
            });
            if (changes.length) bridge.presence.mapNote(path, changes);
          }
          if (update.geometryChanged || update.viewportChanged || update.docChanged) {
            syncOffscreenTip(update.view, active);
          }
        },
        destroy() {
          clearTimeout(timer);
          off();
          const host = view.dom.closest(".markdown-source-view") ?? view.dom.parentElement;
          host?.querySelector(":scope > .miao-presence-offscreen")?.remove();
        }
      };
    })
  ];
}
