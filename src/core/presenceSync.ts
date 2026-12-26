import { tr } from "../i18n";
import { resolveAnchor } from "./anchorEngine";
import type { Comments } from "./comments";
import { agentLabel, type PresenceBoard } from "./presence";
import type { VaultChat } from "./vaultChatRunner";

/** Mirror comment + vault-chat work into the shared presence board. */
export function syncWorkPresence(board: PresenceBoard, comments: Comments, chat: VaultChat, sourceText?: string): void {
  const seen = new Set<string>();

  for (const [id, active] of comments.active) {
    const note = active.note;
    const thread = note.threads.find(item => item.id === id);
    if (!thread || note.deleted) continue;
    const agent = active.runtime.agent;
    let range = sourceText && note.path === comments.path
      ? resolveAnchor(thread.anchor, sourceText).range
      : undefined;
    const approximate = !range;
    if (thread.anchor.target === "document" || thread.anchor.target === "title") {
      range = range ?? { from: 0, to: 0 };
    }
    board.upsert({
      id: "comment:" + id,
      agent,
      source: "comment",
      notePath: note.path,
      range,
      approximate: approximate || thread.anchor.target === "document",
      label: agentLabel(agent) + tr(" · 评论", " · Comment"),
      phase: active.writing ? "writing" : "working",
      taskId: id,
      startedAt: thread.messages.at(-1)?.at ?? Date.now()
    });
    seen.add("comment:" + id);
  }

  const activeChat = chat.active;
  if (activeChat) {
    const agent = activeChat.item.runtime?.agent ?? "pi";
    for (const change of activeChat.changes.values()) {
      if (change.kind === "delete") continue;
      const id = "chat:" + activeChat.chatId + ":" + change.path;
      board.upsert({
        id,
        agent,
        source: "chat",
        notePath: change.path,
        range: undefined,
        approximate: true,
        label: agentLabel(agent) + tr(" · 知识库对话", " · Vault chat"),
        phase: "working",
        taskId: activeChat.chatId,
        startedAt: activeChat.at
      });
      seen.add(id);
    }
    // Only mirror concrete file events; pure Q&A (attached or detached) must not
    // display note-editing presence on the active document.
  }

  for (const entry of board.list()) {
    if ((entry.source === "comment" || entry.source === "chat") && !seen.has(entry.id) &&
        (entry.phase === "working" || entry.phase === "writing")) {
      board.patch(entry.id, { phase: "done" });
    }
  }
}
