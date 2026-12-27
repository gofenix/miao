import { tr } from "../i18n";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Observable } from "../core/observable";
import { uid, type Message, type Attachment } from "../core/types";
import { compact, insertAt, partsLength, serializeDraft, splitSent, userText, type DraftPart, type QuoteChip, type QuoteSource } from "./quoteDraft";
export type UIActions = {
  duplicate?: (file: Attachment) => Promise<Attachment>;
  attach: (file: File) => Promise<Attachment>;
  remove: (path: string) => Promise<void>;
  preview?: (path: string) => string | undefined;
  markdown?: (text: string, el: HTMLElement, sourcePath: string, ready?: () => void) => () => void;
  openLink?: (link: string, sourcePath: string) => void;
  report: (error: unknown) => void;
};
export class Draft extends Observable {
  target: Message["retryNote"];
  releaseTarget() { this.target = undefined; this.publish(); }
  failed: ReturnType<Draft["snapshot"]>[] = [];
  discardFailed(): void {
    if (!this.failed.length) return;
    this.failed.shift();
    this.publish();
  }
  recover(saved: ReturnType<Draft["snapshot"]>) {
    if (this.closed) return;
    if (!this.text && !this.pending && !this.chips.length && !this.attachments.length) {
      this.target = saved.target;
      this.restore(saved);
    } else {
      this.failed.push(saved);
      this.publish();
    }
  }
  text: string;
  attachments: Attachment[] = [];
  parts: DraftPart[] = [];
  chips: QuoteChip[] = [];
  caret = 0;
  epoch = 0;
  focusQuote = false;
  beforeQuote?: () => void;
  get quotes(): string[] { return this.chips.map(chip => chip.text); }
  set quotes(values: string[]) {
    this.chips = values.filter(text => text.trim()).map(text => ({ id: uid(), text, comment: "" }));
    const kept = this.parts.filter(part => part.type === "text");
    this.parts = compact([...this.chips.map(chip => ({ type: "quote" as const, id: chip.id })), ...kept]);
    this.syncText();
    this.caret = partsLength(this.parts);
    this.bump();
  }
  quote(text: string, source?: QuoteSource): string | undefined {
    if (!text.trim()) return;
    this.beforeQuote?.();
    const chip: QuoteChip = { id: uid(), text, comment: "", source };
    const next = insertAt(this.parts, this.caret, [{ type: "quote", id: chip.id }]);
    this.chips = [...this.chips, chip];
    this.parts = next.parts;
    this.caret = next.caret;
    this.focusQuote = true;
    this.syncText();
    this.bump();
    this.publish();
    return chip.id;
  }
  removeQuote(index: number): void {
    const chip = this.chips[index];
    if (!chip) return;
    this.chips = this.chips.filter((_, i) => i !== index);
    this.parts = this.parts.filter(part => part.type !== "quote" || part.id !== chip.id);
    this.syncText();
    this.caret = Math.min(this.caret, partsLength(this.parts));
    this.epoch++;
    this.bump();
    this.publish();
  }
  setComment(id: string, comment: string): void {
    const chip = this.chips.find(item => item.id === id);
    if (!chip || chip.comment === comment) return;
    chip.comment = comment;
    this.bump();
    this.publish();
  }
  applyEditor(parts: DraftPart[], chips: QuoteChip[], caret: number): void {
    this.parts = compact(parts);
    const known = new Map(this.chips.map(chip => [chip.id, chip]));
    this.chips = chips.map(chip => {
      const previous = known.get(chip.id);
      return previous ? { ...previous, text: chip.text || previous.text, comment: previous.comment } : chip;
    }).filter(chip => this.parts.some(part => part.type === "quote" && part.id === chip.id));
    this.caret = Math.max(0, Math.min(caret, partsLength(this.parts)));
    this.syncText();
    this.publish();
  }
  snapshot(): { target?: Message["retryNote"]; parts: DraftPart[]; chips: QuoteChip[]; attachments: Attachment[]; caret: number } {
    return { target: this.target, parts: this.parts.map(part => ({ ...part })), chips: this.chips.map(chip => ({ ...chip, source: chip.source && { ...chip.source } })), attachments: this.attachments, caret: this.caret };
  }
  restore(saved: ReturnType<Draft["snapshot"]>): void {
    this.parts = saved.parts;
    this.chips = saved.chips;
    this.attachments = saved.attachments;
    this.caret = saved.caret;
    this.syncText();
    this.bump();
    this.publish();
  }
  messageText(): string {
    return serializeDraft(this.parts, new Map(this.chips.map(chip => [chip.id, chip])));
  }
  pending = 0;
  private closed = false;
  constructor(text = "") { super(); this.text = text; if (text) this.parts = [{ type: "text", value: text }]; this.caret = text.length; }
  set(text: string): void { this.load(text, true); }
  load(text: string, bump = true): void {
    const blocks = splitSent(text);
    if (blocks.some(block => block.type === "quote")) {
      this.chips = [];
      this.parts = [];
      for (const block of blocks) {
        if (block.type === "text") this.parts.push({ type: "text", value: block.text });
        else {
          const chip = { id: uid(), text: block.text, comment: "" };
          this.chips.push(chip);
          this.parts.push({ type: "quote", id: chip.id });
        }
      }
      this.parts = compact(this.parts);
    } else {
      this.chips = [];
      this.parts = text ? [{ type: "text", value: text }] : [];
    }
    this.syncText();
    this.caret = partsLength(this.parts);
    if (bump) this.bump();
    this.publish();
  }
  private syncText(): void { this.text = userText(this.parts); }
  private bump(): void { this.epoch++; }
  async copyImages(files: Attachment[], actions: UIActions) {
    this.pending++;
    this.publish();
    const copies: Attachment[] = [];
    try {
      if (!actions.duplicate) throw new Error(tr("无法复制图片。", "Couldn’t copy the image."));
      for (const file of files) copies.push(await actions.duplicate(file));
      if (!this.closed) this.attachments = [...this.attachments, ...copies.splice(0)];
    } catch (error) { actions.report(error); }
    finally {
      for (const file of copies) void actions.remove(file.path).catch(actions.report);
      this.pending--;
      this.publish();
    }
  }
  async attach(files: File[], actions: UIActions): Promise<void> {
    this.pending++;
    this.publish();
    try {
      const added = await Promise.allSettled(files.map(actions.attach));
      for (const result of added) {
        if (result.status === "fulfilled") {
          if (this.closed) void actions.remove(result.value.path).catch(actions.report);
          else this.attachments = [...this.attachments, result.value];
        } else if (!this.closed) actions.report(result.reason);
      }
    } finally { this.pending--; this.publish(); }
  }
  remove(file: Attachment, actions: UIActions): void {
    this.attachments = this.attachments.filter(item => item !== file);
    void actions.remove(file.path).catch(actions.report);
    this.publish();
  }
  clear(): void {
    this.target = undefined;
    this.chips = []; this.parts = []; this.caret = 0; this.focusQuote = false;
    this.text = ""; this.attachments = []; this.bump(); this.publish();
  }
  dispose(actions: UIActions): void {
    this.closed = true;
    for (const file of [...this.attachments, ...this.failed.splice(0).flatMap(entry => entry.attachments)]) void actions.remove(file.path).catch(actions.report);
    this.clear();
  }
}
export function commentComposerInput(root: ParentNode | null | undefined): HTMLElement | undefined {
  return root?.querySelector<HTMLElement>("[data-miao-draft] .miao-composer-input, .miao-comment-card.is-selected .miao-composer-input") ?? undefined;
}
export function commentDraftFilled(root: ParentNode | null | undefined): boolean {
  if (!root) return false;
  const scopes = [...root.querySelectorAll<HTMLElement>("[data-miao-draft], .miao-comment-card.is-selected")];
  for (const scope of scopes.length ? scopes : [root as HTMLElement]) {
    const input = scope.querySelector?.<HTMLElement>(".miao-composer-input");
    if (!input) continue;
    const text = (input.textContent ?? "").replace(/\u00a0/g, " ").trim();
    if (text || input.querySelector("[data-miao-quote-id]") || scope.querySelector?.(".miao-thumbnails")) return true;
  }
  return false;
}
export function refill(draft: Draft, item: Message | undefined, actions: UIActions) {
  if (!item || (!item.text && !item.attachments?.length)) return actions.report(new Error(tr("没有可编辑的文字。", "No text to edit.")));
  if (draft.text || draft.pending || draft.attachments.length || draft.quotes.length)
    return actions.report(new Error(tr("请先处理输入框中的草稿。", "Send or clear your current draft first.")));
  draft.focusQuote = true;
  draft.target = item.retryNote;
  draft.load(item.text);
  if (item.attachments?.length) void draft.copyImages(item.attachments, actions);
}

export function useObservable(value: Pick<Observable, "subscribe">): void {
  const [, tick] = useState(0);
  useEffect(() => {
    const update = () => tick(i => i + 1);
    const unsubscribe = value.subscribe(update);
    update();
    return unsubscribe;
  }, [value]);
}
const paths = {
  eye: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm10 2-4.35-4.35",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18",
  bot: "M12 8V4H8M4 10a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8ZM2 14h2m16 0h2m-12-1v2m6-2v2",
  brain: "M9.5 4a3.5 3.5 0 0 0-3.3 4.6A3 3 0 0 0 5 14a3.5 3.5 0 0 0 3.5 5.5H11V4H9.5Zm5 0H13v15.5h2.5A3.5 3.5 0 0 0 19 14a3 3 0 0 0-1.2-5.4A3.5 3.5 0 0 0 14.5 4Z",
  terminal: "m4 5 7 7-7 7m9 0h7",
  tool: "m3 18 8-8-2-2 4-4 7 7-4 4-2-2-8 8zM13 4l-2-2m9 9 2 2",
  spark: "M12 2.5 14.6 9.4 21.5 12 14.6 14.6 12 21.5 9.4 14.6 2.5 12 9.4 9.4Z",
  up: "m18 15-6-6-6 6",
  down: "m6 9 6 6 6-6",
  back: "m14 6-6 6 6 6",
  pencil: "M4 16L16 4l4 4L8 20H4zM14 6l4 4",
  quote: "M3 5h7v8l-4 6H3l3-6H3zM14 5h7v8l-4 6h-3l3-6h-3z",
  copy: "M9 9h12v12H9zM15 6V3H3v12h3",
  check: "m5 12 4 4L19 6",
  panel: "M3 5h18v14H3zM15 5v14",
  expand: "M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4",
  minimize: "M5 12h14",
  collapse: "m6 9 6 6 6-6",
  close: "m6 6 12 12M18 6 6 18",
  plus: "M12 5v14M5 12h14",
  send: "M12 19V5m-6 6 6-6 6 6",
  square: "M6 6h12v12H6z",
  chat: "M21 11a8 8 0 0 1-8 8H5l1.2-4A8 8 0 1 1 21 11Z",
  file: "M13 3H5v18h14V9zm0 0v6h6M8 13h8m-8 4h6",
  clip: "m9 13 5-5a2 2 0 0 1 3 3l-7 7a4 4 0 0 1-6-6l8-8",
  chevron: "m9 6 6 6-6 6",
  refresh: "M20 10a8 8 0 0 0-14-3l-2 3m0-6v6h6m-6 4a8 8 0 0 0 14 3l2-3m0 6v-6h-6",
  messageSquare: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z",
  smile: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 14q4 5 8 0M9 9h.01M15 9h.01",
  image: "M4 5h16v14H4zM8 13l2.5-3 3.5 4 2-2.5L20 16M8.5 9.5h.01",
  float: "M5 7h10v10H5zM9 3h10v10",
  more: "M5 12h.01m7 0h.01m7 0h.01",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13m-8 4v5m4-5v5",
  branch: "M6 3v16m0-8h8l4-4m-4 0h4v4"
} as const;
export type IconName = keyof typeof paths;
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
export function IconButton({ icon, label, onClick, disabled, className = "" }: {
  icon: IconName; label: string; onClick: () => void; disabled?: boolean; className?: string
}) {
  return <button type="button" class={"miao-icon-button " + className} aria-label={label} onClick={onClick} disabled={disabled}><Icon name={icon} /></button>;
}
export function EmptyState({ icon = "chat", children }: { icon?: IconName; children: ComponentChildren }) {
  return <div class="miao-empty"><div class="miao-emblem"><Icon name={icon} size={21} /></div>{children}</div>;
}
