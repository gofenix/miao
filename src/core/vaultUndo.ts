import { tr } from "../i18n";
import { applyPatch } from "diff";
import type { NoteAccess } from "./comments";
import { threeWayMerge } from "./threeWayMerge";
import type { FileUndo } from "./types";
import type { RuntimeEvent } from "../runtime/types";

export interface VaultUndoAccess extends Pick<NoteAccess, "update"> {
  // A key omitted from files means it did not exist. A key with undefined was not captured.
  snapshot(): Promise<Map<string, string | undefined>>;
  disk(path: string): Promise<string | null>;
  readForUndo?(path: string): Promise<string | null>;
  resolveTarget(path: string): string | undefined;
  removeCreated(path: string, expected: string): Promise<void>;
}
type ToolStart = Extract<RuntimeEvent, { type: "tool-start" }>;

// Only undo writes whose exact result can be attributed to the agent, never just a vault
// event that happened during the turn (the user or Sync could have made it).
export class VaultTurnEdits {
  private readonly tools = new Map<string, ToolStart>();
  private readonly expected = new Map<string, string | undefined>();
  constructor(private readonly baseline: Map<string, string | undefined>, private readonly access: VaultUndoAccess) {}
  push(event: RuntimeEvent): void {
    if (event.type === "tool-start" && event.target && event.mutation) this.tools.set(event.id, event);
    if (event.type === "file-change") {
      const path = this.access.resolveTarget(event.target);
      if (!path) return;
      const before = this.expected.has(path) ? this.expected.get(path) : this.baseline.get(path);
      const change = event.mutation;
      let after: string | undefined;
      if ("content" in change) after = change.content;
      else if (before !== undefined) {
        try {
          const result = applyPatch(before, change.patch);
          if (result !== false) after = result;
        } catch { /* A malformed patch cannot prove ownership. */ }
      }
      this.expected.set(path, after);
      return;
    }
    if (event.type !== "tool-end") return;
    const tool = this.tools.get(event.id);
    this.tools.delete(event.id);
    if (!tool?.target || !tool.mutation || event.failed) return;
    const path = this.access.resolveTarget(tool.target);
    if (!path) return;
    let value = this.expected.has(path) ? this.expected.get(path) : this.baseline.get(path);
    if ("content" in tool.mutation) value = tool.mutation.content;
    else {
      for (const { oldText, newText } of tool.mutation.edits) {
        const offset = value?.indexOf(oldText) ?? -1;
        if (value == null || !oldText || offset < 0 || value.indexOf(oldText, offset + 1) >= 0) { value = undefined; break; }
        value = value.slice(0, offset) + newText + value.slice(offset + oldText.length);
      }
    }
    this.expected.set(path, value);
  }
  async finish(): Promise<FileUndo[]> {
    const edits = await Promise.all([...this.expected].map(async ([path, after]): Promise<FileUndo | undefined> => {
      const before = this.baseline.has(path) ? this.baseline.get(path) : null;
      if (before === undefined || after === undefined || before === after) return;
      try {
        if (await this.access.disk(path) === after) return { path, before, after };
      } catch { /* inaccessible or unverified files are not reversible */ }
    }));
    return edits.filter((edit): edit is FileUndo => !!edit);
  }
}

export function verifiedEdit(edit: FileUndo): boolean {
  return !!edit?.path && typeof edit.after === "string" && (edit.before === null || typeof edit.before === "string") && edit.before !== edit.after;
}

function undoText(edit: FileUndo, current: string): string {
  if (edit.before === null) throw new Error(tr("不能将新建文件作为修改撤销。", "A newly created file cannot be undone as an edit."));
  if (current === edit.after) return edit.before;
  const merge = threeWayMerge(edit.after, current, edit.before);
  if (merge.kind === "conflict") throw new Error(tr("文件内容此后已被修改，未撤销。", "The file has changed since the edit. Nothing was undone."));
  return merge.text;
}

export async function preflightVaultEdit(access: VaultUndoAccess, edit: FileUndo): Promise<void> {
  const current = await (access.readForUndo?.(edit.path) ?? access.disk(edit.path));
  if (edit.before === null) {
    if (current !== null && current !== edit.after) throw new Error(tr("新建文件此后已被修改。", "The new file has since been modified."));
  } else {
    if (current === null) throw new Error(tr("找不到原文件。", "Original file not found."));
    undoText(edit, current);
  }
}

export async function undoVaultEdit(access: VaultUndoAccess, edit: FileUndo): Promise<void> {
  if (edit.before === null) { await access.removeCreated(edit.path, edit.after); return; }
  await access.update(edit.path, current => undoText(edit, current));
}
