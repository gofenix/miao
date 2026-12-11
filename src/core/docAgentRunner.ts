import { copyFile, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveAnchor } from "./anchorEngine";
import type { DocExecutor } from "./comments";
import { runTurn, type TurnRequest } from "../runtime/runTurn";
import type { RuntimeObserver } from "../runtime/types";
const instructions = [
  "Work only in the current scratch directory. before.md is the immutable source; target.md is the editable copy.",
  "Read context.json for note information, the anchored range and comment discussion.",
  "If asked to edit, edit target.md only and keep all unrelated content unchanged. Otherwise leave it untouched.",
  "Do not edit a vault or other files. Successful edits to target.md are applied automatically if they do not conflict with concurrent edits."
].join(" ");
export function docAgentRunner(
  execute: (cwd: string, request: TurnRequest, observer: RuntimeObserver) => Promise<void>,
  attachmentPath: (relative: string) => string
): DocExecutor {
  return async ({ note, base, thread, request, onLive }) => {
    if (request.signal.aborted) throw new DOMException("已停止", "AbortError");
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miao-obsidian-run-"));
    try {
      const target = path.join(cwd, "target.md");
      const originals = new Set([...thread.messages.flatMap(item => item.attachments?.map(image => image.path) ?? []), ...request.images]);
      const copies = new Map([...originals].map(relative => [relative, path.basename(relative)]));
      const messages = thread.messages.map(item => ({
        ...item, attachments: item.attachments?.map(image => ({ ...image, path: copies.get(image.path) }))
      }));
      await Promise.all([
        writeFile(path.join(cwd, "before.md"), base),
        writeFile(target, base),
        writeFile(path.join(cwd, "context.json"), JSON.stringify({
          note, anchor: thread.anchor, resolved: resolveAnchor(thread.anchor, base), messages
        }, null, 2)),
        ...[...copies].map(([relative, name]) => copyFile(attachmentPath(relative), path.join(cwd, name)))
      ]);
      const images = request.images.map(relative => path.join(cwd, copies.get(relative)!));
      const prompt = "Read context.json and target.md in this scratch directory.\nLatest user comment:\n" + request.prompt;
      const result = await runTurn((attempt, observer) => execute(cwd, attempt, observer),
        { ...request, prompt, images, instructions }, thread.messages.slice(0, -1),
        (segments, text) => onLive({ segments, text }));
      if (result.status !== "done") return result;
      const file = await lstat(target);
      if (!file.isFile() || file.isSymbolicLink() || file.size > 16 * 1024 * 1024) throw new Error("Pi 的 target.md 不再是有效的 Markdown 文件。");
      return { ...result, proposed: new TextDecoder("utf-8", { fatal: true }).decode(await readFile(target)) };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };
}
