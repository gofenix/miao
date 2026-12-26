import { tr } from "../i18n";

export function noteTitle(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
}

export function proposedTitle(text: string, before: string): string | undefined {
  const title = text.trim();
  if (title === before) return;
  if (!title || title === "." || title === ".." || /[/\\:*?"<>|\x00-\x1f\x7f]/.test(title)) {
    throw new Error(tr("title.txt 必须是单行且合法的笔记文件名。", "title.txt must contain a valid note filename on one line."));
  }
  return title;
}

export function titleRenamePath(path: string, before: string, after: string): string {
  if (noteTitle(path) !== before) throw new Error(tr("笔记标题后来又改过，未重命名。", "The title changed again. The note was not renamed."));
  if (proposedTitle(after, before) !== after) throw new Error(tr("新标题不合法或未改变。", "The new title is invalid or unchanged."));
  return path.slice(0, path.lastIndexOf("/") + 1) + after + (/\.md$/i.exec(path)?.[0] ?? ".md");
}
