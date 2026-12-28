import { tr } from "../i18n";
import { memo } from "preact/compat";
import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { codeTokens } from "./quoteDraft";
import { Icon, type UIActions } from "./shared";

export type StreamBlock = { text: string; start: number; code?: { lang: string; body: string; open: boolean } };

const FENCE = /^ {0,3}(`{3,}|~{3,})([^`]*)$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TAIL_MS = 120;

/** Split on blank lines outside fences; each top-level fence is its own block. */
export function splitBlocks(text: string, from = 0): StreamBlock[] {
  const blocks: StreamBlock[] = [];
  let start = -1, at = from, fence: { mark: string; lang: string; body: number } | undefined;
  const end = (to: number) => {
    if (start < 0) return;
    const part = text.slice(start, to).trim();
    const prev = blocks.at(-1);
    if (part) {
      const raw = text.slice(start, to);
      // Loose and nested lists stay in one block across blank lines.
      if (prev && !prev.code && ITEM.test(prev.text.split("\n", 1)[0]!) && (ITEM.test(part.split("\n", 1)[0]!) || /^\s{2,}\S/.test(raw)))
        prev.text = text.slice(prev.start, to).trim();
      else blocks.push({ text: part, start });
    }
    start = -1;
  };
  while (at <= text.length) {
    const nl = text.indexOf("\n", at);
    const stop = nl < 0 ? text.length : nl;
    const line = text.slice(at, stop).replace(/\r$/, "");
    const mark = FENCE.exec(line);
    if (fence) {
      if (mark && mark[1]![0] === fence.mark[0] && mark[1]!.length >= fence.mark.length && !mark[2]!.trim()) {
        blocks.push({ text: text.slice(start, stop), start, code: { lang: fence.lang, body: text.slice(fence.body, Math.max(fence.body, at - 1)), open: false } });
        fence = undefined; start = -1;
      }
    } else if (mark) {
      end(at);
      start = at;
      fence = { mark: mark[1]!, lang: mark[2]!.trim().split(/\s/)[0]!.replace(/[^\w+#.-]/g, ""), body: Math.min(text.length, stop + 1) };
    } else if (!line.trim()) end(at);
    else if (start < 0) start = at;
    if (nl < 0) break;
    at = nl + 1;
  }
  if (fence) blocks.push({ text: text.slice(start), start, code: { lang: fence.lang, body: text.slice(fence.body), open: true } });
  else end(text.length);
  return blocks;
}

function useBlocks(text: string): StreamBlock[] {
  const cache = useRef<{ text: string; blocks: StreamBlock[] }>({ text: "", blocks: [] });
  const prev = cache.current;
  if (prev.text === text) return prev.blocks;
  const keep = prev.blocks.length > 2 && text.startsWith(prev.text) ? prev.blocks.length - 2 : 0;
  const blocks = keep
    ? [...prev.blocks.slice(0, keep), ...splitBlocks(text, prev.blocks[keep]!.start)]
    : splitBlocks(text);
  cache.current = { text, blocks };
  return blocks;
}

type Ctx = { source: string; open?: UIActions["openLink"]; report?: UIActions["report"] };

function inline(value: string, ctx: Ctx): ComponentChildren[] {
  return value.split(/(\[\[[^\]\n]+\]\]|\[[^\]\n]+\]\([^)\s]+\)|\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith("[[")) {
      const [link = "", alias] = part.slice(2, -2).split("|", 2);
      return <button key={i} class="miao-inline-link" type="button" onClick={() => ctx.open?.(link, ctx.source)}>{alias ?? link}</button>;
    }
    if (part.startsWith("[")) {
      const cut = part.indexOf("]("), label = part.slice(1, cut), href = part.slice(cut + 2, -1);
      if (/^(https?:|mailto:)/i.test(href)) return <a key={i} class="external-link" href={href} target="_blank" rel="noopener noreferrer">{label}</a>;
      if (/^[a-z][\w+.-]*:|^\/\/|\\/i.test(href)) return label;
      return <button key={i} class="miao-inline-link" type="button" onClick={() => ctx.open?.(href, ctx.source)}>{label}</button>;
    }
    if (part.startsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    return <code key={i}>{part.slice(1, -1)}</code>;
  });
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, "|"));
const indent = (line: string) => line.length - line.trimStart().length;

function list(lines: string[], ctx: Ctx, key: string | number): ComponentChildren {
  const first = ITEM.exec(lines[0]!)!;
  const ordered = /\d/.test(first[2]!);
  const base = indent(lines[0]!);
  const items: string[][] = [];
  for (const line of lines) {
    const m = ITEM.exec(line);
    if (m && indent(line) <= base) items.push([m[3]!]);
    else if (line.trim()) items.at(-1)?.push(line);
  }
  const Tag = ordered ? "ol" : "ul";
  return <Tag key={key} start={ordered && parseInt(first[2]!, 10) !== 1 ? parseInt(first[2]!, 10) : undefined}>
    {items.map(([head, ...rest], i) => {
      const nested = rest.findIndex(l => ITEM.test(l));
      const lead = [head!, ...(nested < 0 ? rest : rest.slice(0, nested)).map(l => l.trim())].join("\n");
      return <li key={i}>{inline(lead, ctx)}{nested >= 0 && list(rest.slice(nested), ctx, 0)}</li>;
    })}
  </Tag>;
}

function prose(text: string, ctx: Ctx, key: string | number = 0): ComponentChildren {
  const lines = text.split("\n");
  const head = lines[0]!;
  if (/^\s*>/.test(head)) {
    const inner = lines.map(l => l.replace(/^\s*> ?/, "")).join("\n");
    return <blockquote key={key}>{splitBlocks(inner).map((b, i) => block(b, ctx, i))}</blockquote>;
  }
  if (lines.length > 1 && head.includes("|") && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[1]!) && lines[1]!.includes("|")) {
    const cols = cells(head);
    return <div key={key} class="miao-table"><table>
      <thead><tr>{cols.map((c, i) => <th key={i}>{inline(c, ctx)}</th>)}</tr></thead>
      <tbody>{lines.slice(2).map((l, r) => { const row = cells(l); return <tr key={r}>{cols.map((_, i) => <td key={i}>{inline(row[i] ?? "", ctx)}</td>)}</tr>; })}</tbody>
    </table></div>;
  }
  const heading = /^(#{1,6})\s+(.*)$/.exec(head);
  if (heading) {
    const H = ("h" + heading[1]!.length) as "h1";
    return <Fragment key={key}><H>{inline(heading[2]!, ctx)}</H>{lines.length > 1 && prose(lines.slice(1).join("\n"), ctx, 1)}</Fragment>;
  }
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(text)) return <hr key={key} />;
  const at = lines.findIndex(l => ITEM.test(l));
  if (at === 0) return list(lines, ctx, key);
  if (at > 0) return <Fragment key={key}><p>{inline(lines.slice(0, at).join("\n"), ctx)}</p>{list(lines.slice(at), ctx, 1)}</Fragment>;
  return <p key={key}>{inline(text, ctx)}</p>;
}

const CodeLines = memo(function CodeLines({ text, lang }: { text: string; lang: string }) {
  if (!lang || /^(text|txt|plain|plaintext|md|markdown)$/i.test(lang)) return <>{text}</>;
  const prefix = (text.includes("````") ? "~~~~~~~~" : "````````") + "\n";
  const tokens = codeTokens(prefix + text).filter(t => t.kind !== "fence" && t.from >= prefix.length);
  if (!tokens.length) return <>{text}</>;
  return <>{tokens.map((t, i) => {
    const value = text.slice(t.from - prefix.length, t.to - prefix.length);
    return t.kind === "code" ? value : <span key={i} class={"miao-input-code is-" + t.kind}>{value}</span>;
  })}</>;
});

function CodeBlock({ body, lang, report }: { body: string; lang: string; report?: UIActions["report"] }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  // Fixed-size line groups keep settled code untouched while the tail grows.
  const groups = useMemo(() => {
    const lines = body.split("\n"), out: string[] = [];
    for (let i = 0; i < lines.length; i += 20) out.push(lines.slice(i, i + 20).join("\n") + (i + 20 < lines.length ? "\n" : ""));
    return out;
  }, [body]);
  const label = copied ? tr("已复制", "Copied") : tr("复制代码", "Copy code");
  const cls = lang ? "language-" + lang : undefined;
  return <div class="miao-code">
    <pre class={cls}><code class={cls}>{groups.map((g, i) => <CodeLines key={i} text={g} lang={lang} />)}</code></pre>
    <button type="button" class={"miao-code-copy" + (copied ? " is-copied" : "")} aria-label={label} title={label} onClick={event => {
      event.preventDefault(); event.stopPropagation();
      const win = event.currentTarget.ownerDocument.defaultView!;
      void (async () => {
        try {
          await win.navigator.clipboard.writeText(body);
          setCopied(true);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 1500);
        } catch (error) { report?.(error); }
      })();
    }}><Icon name={copied ? "check" : "copy"} size={14} /></button>
  </div>;
}

function block(b: StreamBlock, ctx: Ctx, key: string | number = 0): ComponentChildren {
  return b.code ? <CodeBlock key={key} body={b.code.body} lang={b.code.lang} report={ctx.report} /> : prose(b.text, ctx, key);
}

const PreviewBlock = memo(function PreviewBlock({ text, source, open, report }: Ctx & { text: string }) {
  return <>{splitBlocks(text).map((b, i) => block(b, { source, open, report }, i))}</>;
});

// Preview-only Markdown: use text nodes, never interpret raw HTML or unsafe URL schemes.
export function PreviewMarkdown({ text, source, open, report }: Ctx & { text: string }) {
  const blocks = useBlocks(text);
  return <div class="miao-markdown miao-stream">
    {blocks.map((b, i) => <div key={i} class="miao-chunk"><PreviewBlock text={b.text} source={source} open={open} report={report} /></div>)}
  </div>;
}

export const LivePreview = memo(PreviewMarkdown);

type Frame = { el: HTMLDivElement; text: string; dispose?: () => void };

/** Host-rendered block. The previous frame stays visible until the next one is ready. */
const HostBlock = memo(function HostBlock({ text, actions, source, tail, frozen }: { text: string; actions: UIActions; source: string; tail: boolean; frozen?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);
  const state = useRef<{ text: string; frozen?: boolean; frame?: Frame; pending?: Frame; timer?: ReturnType<typeof setTimeout> }>({ text });
  state.current.text = text;
  state.current.frozen = frozen;
  const markdown = actions.markdown!;
  const run = () => {
    const s = state.current, host = ref.current;
    s.timer = undefined;
    if (!host || s.frozen || s.pending || s.frame?.text === s.text) return;
    const el = host.ownerDocument.createElement("div");
    el.hidden = true;
    host.appendChild(el);
    const frame: Frame = { el, text: s.text };
    s.pending = frame;
    frame.dispose = markdown(frame.text, el, source, () => {
      if (s.pending !== frame) return;
      s.pending = undefined;
      s.frame?.dispose?.();
      s.frame?.el.remove();
      s.frame = frame;
      el.hidden = false;
      setShown(true);
      if (s.text !== frame.text) s.timer ??= setTimeout(run, TAIL_MS);
    });
  };
  useEffect(() => {
    const s = state.current;
    if (frozen) { clearTimeout(s.timer); s.timer = undefined; }
    else if (!tail) { clearTimeout(s.timer); run(); }
    else s.timer ??= setTimeout(run, TAIL_MS);
  }, [text, tail, frozen]);
  useEffect(() => () => {
    const s = state.current;
    clearTimeout(s.timer);
    for (const f of [s.frame, s.pending]) { f?.dispose?.(); f?.el.remove(); }
    s.frame = s.pending = undefined;
  }, []);
  return <div class="miao-chunk">
    {!shown && <PreviewBlock text={text} source={source} open={actions.openLink} report={actions.report} />}
    <div class="markdown-rendered" ref={ref} hidden={!shown} />
  </div>;
});

export const StreamMarkdown = memo(function StreamMarkdown({ text, actions, source, host, frozen }: { text: string; actions: UIActions; source: string; host?: boolean; frozen?: boolean }) {
  const blocks = useBlocks(text);
  return <div class="miao-markdown miao-stream">
    {blocks.map((b, i) => {
      const tail = i === blocks.length - 1;
      if (b.code?.open) return <div key={i} class="miao-chunk"><CodeBlock body={b.code.body} lang={b.code.lang} report={actions.report} /></div>;
      if (host && actions.markdown) return <HostBlock key={i} text={b.text} actions={actions} source={source} tail={tail} frozen={frozen} />;
      return <div key={i} class="miao-chunk"><PreviewBlock text={b.text} source={source} open={actions.openLink} report={actions.report} /></div>;
    })}
  </div>;
});

/** Rough offscreen height for rows skipped by content-visibility. */
export function rowEstimate(text: string): number {
  return Math.min(1200, 40 + Math.ceil(text.length / 64) * 20);
}
