import { copyFile, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveAnchor } from "./anchorEngine";
import type { DocExecutor } from "./comments";
import { runTurn, type TurnRequest } from "../runtime/runTurn";
import type { RuntimeObserver } from "../runtime/types";
import { proposedTitle } from "./noteTitle";
const instructions = [
  "Work only in the current scratch directory. before.md is the immutable source; target.md is the editable copy.",
  "Read context.json for note information, the anchored range and comment discussion.",
  "If asked to edit the body, edit target.md and keep unrelated content unchanged. Body Markdown headings belong in target.md.",
  "title.txt is the top note title (filename without .md), one plain-text line with no # prefix.",
  "When editing an anchor with target \"title\" or asked to change the top note title, edit title.txt. Do not fake the title with a # heading in target.md.",
  "When not asked to edit, leave both files untouched. Do not edit the vault or any other files. Successful edits are applied automatically if there are no conflicts.",
  "Never mention internal scratch filenames (before.md, target.md, title.txt, context.json) or the scratch directory in your user-facing reply. Refer naturally to the note’s body and title in the user’s language."
].join(" ");
export function docAgentRunner(
  execute: (cwd: string, request: TurnRequest, observer: RuntimeObserver) => Promise<void>,
  attachmentPath: (relative: string) => string
): DocExecutor {
  return async ({ note, base, thread, request, onLive }) => {
    if (request.signal.aborted) throw new DOMException("已停止", "AbortError");
    const beforeTitle = note.title;
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miao-obsidian-run-"));
    try {
      const target = path.join(cwd, "target.md");
      const titleFile = path.join(cwd, "title.txt");
      const originals = new Set([...thread.messages.flatMap(item => item.attachments?.map(image => image.path) ?? []), ...request.images]);
      const copies = new Map([...originals].map(relative => [relative, path.basename(relative)]));
      const messages = thread.messages.map(item => ({
        ...item, attachments: item.attachments?.map(image => ({ ...image, path: copies.get(image.path) }))
      }));
      await Promise.all([
        writeFile(path.join(cwd, "before.md"), base),
        writeFile(target, base),
        writeFile(titleFile, beforeTitle),
        writeFile(path.join(cwd, "context.json"), JSON.stringify({
          note, titleFile: "title.txt", anchor: { ...thread.anchor, target: thread.anchor.target ?? "body" },
          resolved: resolveAnchor(thread.anchor, thread.anchor.target === "title" ? beforeTitle : base), messages
        }, null, 2)),
        ...[...copies].map(([relative, name]) => copyFile(attachmentPath(relative), path.join(cwd, name)))
      ]);
      const images = request.images.map(relative => path.join(cwd, copies.get(relative)!));
      const prompt = "Read context.json and the relevant target.md (body) or title.txt (top note title) in this scratch directory.\nLatest user comment:\n" + request.prompt;
      const result = await runTurn((attempt, observer) => execute(cwd, attempt, observer),
        { ...request, prompt, images, instructions }, thread.messages.slice(0, -1),
        (segments, text) => onLive({ segments, text }));
      if (result.status !== "done") return result;
      const readOutput = async (name: string, limit: number) => {
        const file = await lstat(name);
        if (!file.isFile() || file.size > limit) throw new Error("Pi 的 " + path.basename(name) + " 不再是有效的文本文件。");
        return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(name));
      };
      const [proposed, title] = await Promise.all([readOutput(target, 16 * 1024 * 1024), readOutput(titleFile, 4096)]);
      return { ...result, proposed, proposedTitle: title === beforeTitle ? undefined : proposedTitle(title, beforeTitle) };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };
}
