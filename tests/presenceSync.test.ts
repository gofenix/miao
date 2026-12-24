import { afterEach, expect, it, vi } from "vitest";
import { PresenceBoard } from "../src/core/presence";
import { syncWorkPresence } from "../src/core/presenceSync";
import type { Comments } from "../src/core/comments";
import type { VaultChat } from "../src/core/vaultChatRunner";
import type { FileChange } from "../src/core/types";

afterEach(() => { vi.useRealTimers(); });

function makeComments(active = new Map()): Comments {
  return { active, path: undefined } as unknown as Comments;
}

function makeChat(active?: {
  chatId: string;
  at?: number;
  note?: { path: string; title: string };
  sourcePath?: string;
  agent?: "pi" | "claude" | "codex";
  changes?: [string, FileChange][];
}): VaultChat {
  return {
    active: active && {
      chatId: active.chatId,
      at: active.at ?? 100,
      item: {
        note: active.note,
        sourcePath: active.sourcePath,
        runtime: { agent: active.agent ?? "pi", model: "", thinking: "" }
      },
      changes: new Map(active.changes ?? [])
    }
  } as unknown as VaultChat;
}

it("never shows note-editing presence for detached Q&A even when sourcePath is set", () => {
  const board = new PresenceBoard();
  try {
    syncWorkPresence(
      board,
      makeComments(),
      makeChat({ chatId: "c1", note: undefined, sourcePath: "notes/daily.md" })
    );
    expect(board.list()).toEqual([]);
  } finally {
    board.dispose();
  }
});

it("never pretends to edit a note during pure Q&A with an attached note and no file events", () => {
  const board = new PresenceBoard();
  try {
    syncWorkPresence(
      board,
      makeComments(),
      makeChat({
        chatId: "c1",
        note: { path: "notes/daily.md", title: "daily" },
        sourcePath: "notes/daily.md"
      })
    );
    expect(board.list()).toEqual([]);
  } finally {
    board.dispose();
  }
});

it("mirrors concrete non-delete chat file changes and marks them done after completion", () => {
  vi.useFakeTimers();
  const board = new PresenceBoard();
  try {
    syncWorkPresence(
      board,
      makeComments(),
      makeChat({
        chatId: "c1",
        note: { path: "notes/attached.md", title: "attached" },
        sourcePath: "notes/attached.md",
        agent: "claude",
        changes: [
          ["notes/edited.md", { kind: "modify", path: "notes/edited.md" }],
          ["notes/removed.md", { kind: "delete", path: "notes/removed.md" }]
        ]
      })
    );
    expect(board.list()).toHaveLength(1);
    expect(board.list("notes/attached.md")).toEqual([]);
    expect(board.list("notes/removed.md")).toEqual([]);
    expect(board.list("notes/edited.md")[0]).toMatchObject({
      id: "chat:c1:notes/edited.md",
      agent: "claude",
      source: "chat",
      notePath: "notes/edited.md",
      phase: "working",
      approximate: true
    });

    syncWorkPresence(board, makeComments(), makeChat(undefined));
    expect(board.get("chat:c1:notes/edited.md")?.phase).toBe("done");
    vi.advanceTimersByTime(1700);
    expect(board.list()).toEqual([]);
  } finally {
    board.dispose();
  }
});
