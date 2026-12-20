import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Observable } from "../core/observable";
import type { Attachment } from "../core/types";
export type UIActions = {
  attach: (file: File) => Promise<Attachment>;
  remove: (path: string) => Promise<void>;
  preview?: (path: string) => string | undefined;
  markdown?: (text: string, el: HTMLElement, sourcePath: string) => () => void;
  openLink?: (link: string, sourcePath: string) => void;
  report: (error: unknown) => void;
};
export class Draft extends Observable {
  text: string;
  attachments: Attachment[] = [];
  quotes: string[] = [];
  focusQuote = false;
  quote(text: string): void {
    if (!text.trim()) return;
    this.quotes = [...this.quotes, text];
    this.focusQuote = true;
    this.publish();
  }
  removeQuote(index: number): void {
    this.quotes = this.quotes.filter((_, i) => i !== index);
    this.publish();
  }
  messageText(): string {
    return [...this.quotes.map(text => text.replace(/\r\n?/g, "\n").replace(/^/gm, "> ")), this.text].filter(Boolean).join("\n\n");
  }
  pending = 0;
  private closed = false;
  constructor(text = "") { super(); this.text = text; }
  set(text: string): void { this.text = text; this.publish(); }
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
  clear(): void { this.quotes = []; this.focusQuote = false; this.text = ""; this.attachments = []; this.publish(); }
  dispose(actions: UIActions): void {
    this.closed = true;
    for (const file of this.attachments) void actions.remove(file.path).catch(actions.report);
    this.clear();
  }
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
  terminal: "m4 5 7 7-7 7m9 0h7",
  tool: "m3 18 8-8-2-2 4-4 7 7-4 4-2-2-8 8zM13 4l-2-2m9 9 2 2",
  spark: "M12 2.5 14.6 9.4 21.5 12 14.6 14.6 12 21.5 9.4 14.6 2.5 12 9.4 9.4Z",
  up: "m18 15-6-6-6 6",
  down: "m6 9 6 6 6-6",
  back: "m14 6-6 6 6 6",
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
  messageSquare: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z",
  smile: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 14q4 5 8 0M9 9h.01M15 9h.01",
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
