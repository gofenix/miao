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
    const agent = thread.runtimeChoice?.agent ?? thread.runtimeAgent ?? "pi";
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
      label: agentLabel(agent) + " · 评论",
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
        label: agentLabel(agent) + " · 知识库对话",
        phase: "working",
        taskId: activeChat.chatId,
        startedAt: activeChat.at
      });
      seen.add(id);
    }
    // Attached current note with no concrete file event yet — show approximate presence.
    const attached = activeChat.item.note?.path ?? activeChat.item.sourcePath;
    if (attached && ![...activeChat.changes.keys()].includes(attached)) {
      const id = "chat:" + activeChat.chatId + ":note";
      board.upsert({
        id,
        agent,
        source: "chat",
        notePath: attached,
        range: undefined,
        approximate: true,
        label: agentLabel(agent) + " · 知识库对话",
        phase: "working",
        taskId: activeChat.chatId,
        startedAt: activeChat.at
      });
      seen.add(id);
    }
  }

  for (const entry of board.list()) {
    if ((entry.source === "comment" || entry.source === "chat") && !seen.has(entry.id) &&
        (entry.phase === "working" || entry.phase === "writing")) {
      board.patch(entry.id, { phase: "done" });
    }
  }
}
