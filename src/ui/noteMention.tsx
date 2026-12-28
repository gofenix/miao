import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { AGENT_DISPLAY, AGENT_LABELS, mentionText, type AgentKind } from "../runtime/runtimeSelection";
import { Icon } from "./shared";

export const NOTE_MENTION_LIMIT = 8;

type NoteFile = { path: string; basename?: string; stat?: { mtime?: number } };
type NoteEntry = { path: string; name: string; folder: string; mtime: number; aliases: () => string[] };
/** Called only while a mention query is open. Reads vault metadata, never note bodies. */
export type NoteSource = () => Iterable<NoteEntry>;
export type NoteMatch = { path: string; name: string; folder: string };
export type ContextMention = { agent: AgentKind } | { note: NoteMatch };
export type MentionQuery = { from: number; query: string };

type VaultHost = {
  vault: { getMarkdownFiles(): readonly NoteFile[]; configDir?: string };
  metadataCache?: { getFileCache(file: NoteFile): { frontmatter?: Record<string, unknown> } | null };
};

function readAliases(frontmatter: Record<string, unknown> | undefined): string[] {
  const value = frontmatter?.aliases ?? frontmatter?.alias;
  if (typeof value === "string") return value.split(",").map(item => item.trim()).filter(Boolean);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item) : [];
}

export function vaultNoteSource(app: VaultHost): NoteSource {
  return function* () {
    const config = app.vault.configDir;
    for (const file of app.vault.getMarkdownFiles?.() ?? []) {
      const path = file.path;
      if ((config && path.startsWith(config + "/")) || /(^|\/)\./.test(path) || /\[\[|\]\]/.test(path)) continue;
      const slash = path.lastIndexOf("/");
      yield {
        path,
        name: file.basename ?? path.slice(slash + 1).replace(/\.md$/i, ""),
        folder: slash > 0 ? path.slice(0, slash) : "",
        mtime: file.stat?.mtime ?? 0,
        aliases: () => readAliases(app.metadataCache?.getFileCache?.(file)?.frontmatter)
      };
    }
  };
}

type Indexed = { entry: NoteEntry; name: string; path: string; aliases?: string[] };

function rank(item: Indexed, query: string): number {
  if (!query) return 0;
  const { name } = item;
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  let best = name.includes(query) ? 3 : item.path.includes(query) ? 4 : -1;
  item.aliases ??= item.entry.aliases().map(alias => alias.toLowerCase());
  for (const value of item.aliases) {
    if (value.startsWith(query)) return 2;
    if (best < 0 && value.includes(query)) best = 5;
  }
  return best;
}

type Ranked = { entry: NoteEntry; score: number };
const order = (a: Ranked, b: Ranked) =>
  a.score - b.score || b.entry.mtime - a.entry.mtime || a.entry.path.localeCompare(b.entry.path);

/** In-memory snapshot for one open mention: reads metadata once and narrows as the query grows. */
export class NoteSearch {
  private readonly all: Indexed[];
  private last = "";
  private hits: Indexed[];
  constructor(source: NoteSource) {
    this.all = Array.from(source(), entry => ({ entry, name: entry.name.toLowerCase(), path: entry.path.toLowerCase() }));
    this.hits = this.all;
  }
  find(query: string): NoteMatch[] {
    const needle = query.trim().toLowerCase();
    const pool = this.last && needle.startsWith(this.last) ? this.hits : this.all;
    const hits: Indexed[] = needle ? [] : this.all;
    const top: Ranked[] = [];
    for (const indexed of pool) {
      const score = rank(indexed, needle);
      if (score < 0) continue;
      if (needle) hits.push(indexed);
      const item = { entry: indexed.entry, score };
      if (top.length === NOTE_MENTION_LIMIT && order(item, top[NOTE_MENTION_LIMIT - 1]!) >= 0) continue;
      let at = top.length;
      while (at > 0 && order(item, top[at - 1]!) < 0) at--;
      top.splice(at, 0, item);
      if (top.length > NOTE_MENTION_LIMIT) top.pop();
    }
    this.last = needle;
    this.hits = hits;
    return top.map(({ entry }) => ({ path: entry.path, name: entry.name, folder: entry.folder }));
  }
}

export function searchNotes(source: NoteSource, query: string): NoteMatch[] {
  return new NoteSearch(source).find(query);
}

const AGENT_QUERY = /(?:^|[^a-zA-Z0-9._%+-@])(@([a-z]*))$/i;
const INLINE_AGENT_QUERY = /(?:^|[^\p{L}\p{N}_@])(@([a-z]*))$/iu;
const NOTE_QUERY = /(?:^|[^a-zA-Z0-9._%+-@])(@([\p{L}\p{N}\p{M}_./-]{0,64}))$/u;
const INLINE_NOTE_QUERY = /(?:^|[^\p{L}\p{N}_@])(@([\p{L}\p{N}\p{M}_./-]{0,64}))$/u;

export function detectMention(before: string, caret: number, notes: boolean, inline = false): MentionQuery | undefined {
  if (!before.includes("@")) return;
  const pattern = notes ? (inline ? INLINE_NOTE_QUERY : NOTE_QUERY) : (inline ? INLINE_AGENT_QUERY : AGENT_QUERY);
  const match = pattern.exec(mentionText(before));
  return match?.[1] ? { from: caret - match[1].length, query: (match[2] ?? "").toLowerCase() } : undefined;
}

/** Agents always come first; notes follow. */
export function contextMentions(agents: readonly AgentKind[], query: string, source?: NoteSource | NoteSearch): ContextMention[] {
  const list: ContextMention[] = agents.filter(agent => agent.startsWith(query) ||
    AGENT_DISPLAY[agent].toLowerCase().startsWith(query) || (agent === "claude" && query === "cc")).map(agent => ({ agent }));
  if (source) for (const note of source instanceof NoteSearch ? source.find(query) : searchNotes(source, query)) list.push({ note });
  return list;
}

export function useContextMentions(agents: readonly AgentKind[], menu: MentionQuery | undefined, source?: NoteSource): ContextMention[] {
  const from = menu?.from;
  const search = useMemo(() => from !== undefined && source ? new NoteSearch(source) : undefined, [from, source]);
  const agentKey = agents.join();
  return useMemo(() => menu ? contextMentions(agents, menu.query, search) : [], [menu, agentKey, search]);
}

export function mentionToken(item: ContextMention): string {
  return ("agent" in item ? "@" + AGENT_LABELS[item.agent] : "[[" + item.note.path + "]]") + " ";
}

export function NoteMentionOption({ note, selected, onSelect, id }: {
  note: NoteMatch; selected: boolean; onSelect: () => void; id?: string;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (selected) ref.current?.scrollIntoView?.({ block: "nearest" }); }, [selected]);
  return <button ref={ref} id={id} type="button" role="option" class="miao-note-option" aria-selected={selected}
    title={note.path} onMouseDown={event => event.preventDefault()} onClick={onSelect}>
    <Icon name="file" size={16} />
    <span class="miao-note-option-text">
      <span class="miao-note-option-name">{note.name}</span>
      {note.folder && <span class="miao-note-option-folder">{note.folder}</span>}
    </span>
  </button>;
}
