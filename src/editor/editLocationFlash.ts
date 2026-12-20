import { StateEffect } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";

const flash = StateEffect.define<number | undefined>();

// CM owns the line so scrolling, replacing the document or reusing a DOM node
// cannot leave a highlight behind on unrelated text.
export const editLocationFlash = ViewPlugin.fromClass(class {
  decorations: DecorationSet = Decoration.none;
  private timer?: ReturnType<typeof setTimeout>;

  update(update: ViewUpdate) {
    if (update.docChanged) this.clear();
    for (const tr of update.transactions) for (const effect of tr.effects) {
      if (!effect.is(flash)) continue;
      this.clear();
      if (effect.value == null) continue;
      this.decorations = Decoration.set([Decoration.line({ class: "miao-edit-location-flash" }).range(effect.value)]);
      this.timer = setTimeout(() => update.view.dispatch({ effects: flash.of(undefined) }), 1500);
    }
  }
  private clear() {
    clearTimeout(this.timer);
    this.decorations = Decoration.none;
  }
  destroy() { this.clear(); }
}, { decorations: instance => instance.decorations });

export function flashEditLine(view: EditorView, line: number): void {
  view.dispatch({ effects: flash.of(view.state.doc.line(line + 1).from) });
}
