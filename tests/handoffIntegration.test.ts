import { describe, expect, it, vi } from "vitest";
import { makeAnchor } from "../src/core/anchorEngine";
import { Comments, type DocExecutor } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { VaultChat } from "../src/core/vaultChatRunner";
import type { TurnRequest } from "../src/runtime/runTurn";

const pi = { agent: "pi", model: "", thinking: "" } as const;
const codex = { ...pi, agent: "codex" } as const;
const body = "first\nsecond\n";
const notes = {
  read: async () => body, update: async () => {},
  readTitle: async () => "note", renameTitle: async () => "note.md"
};

function documents() {
  const requests: TurnRequest[] = [];
  const contexts: string[] = [];
  const execute: DocExecutor = async ({ request, thread }) => {
    requests.push(request);
    contexts.push(JSON.stringify(thread.messages));
    if (request.prompt === "lost") return { status: "error", text: "", segments: [], sessionLost: true };
    return { status: "done", text: "answer-" + request.prompt, segments: [], sessionId: request.runtime!.agent + "-id" };
  };
  return { execute, requests, contexts };
}

function chatFixture() {
  const requests: TurnRequest[] = [];
  const chat = new VaultChat({
    list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => []
  }, async (request, observer) => {
    requests.push(request);
    if (request.prompt === "lost") throw new Error("session not found");
    if (request.prompt === "blocked") throw new Error("thread already has an active writer");
    observer.session(request.runtime!.agent + "-id");
    observer.event({ type: "text", delta: "answer-" + request.prompt });
  }, vi.fn(), vi.fn());
  return { chat, requests, idle: () => vi.waitFor(() => expect(chat.active).toBeUndefined()) };
}

function expectSwitches(requests: TurnRequest[]) {
  expect(requests.map(r => [r.prompt, r.sessionId])).toEqual([
    ["origin", undefined], ["other", undefined], ["back", "pi-id"], ["repeat", "pi-id"]
  ]);
  expect(requests[0]?.handoff).toBeUndefined();
  expect(requests[1]?.handoff).toContain("answer-origin");
  expect(requests[2]?.handoff).toContain("answer-other");
  expect(requests[2]?.handoff).not.toContain("answer-origin");
  expect(requests[3]?.handoff).toBeUndefined();
  expect(requests[2]?.history?.map(m => m.text)).toEqual(["origin", "answer-origin", "other", "answer-other"]);
}

describe("cross-engine handoff at dispatch", () => {
  it("uses completed turns when draining the vault queue and isolates new chats", async () => {
    const { chat, requests, idle } = chatFixture();
    chat.send("origin", [], undefined, pi);
    chat.send("other", [], undefined, codex);
    chat.send("back", [], undefined, pi);
    chat.send("repeat", [], undefined, { ...pi, model: "another-model" });
    await idle();
    expectSwitches(requests);
    chat.newChat();
    chat.send("separate", [], undefined, codex);
    await idle();
    expect(requests[4]?.handoff).toBeUndefined();
    expect(requests[4]?.history).toEqual([]);
    expect(requests[4]?.sessionId).toBeUndefined();
  });

  it("pauses on session loss and rebuilds once without the failed question or local link base", async () => {
    const { chat, requests, idle } = chatFixture();
    chat.toggleAttachNote();
    chat.send("origin", [], { path: "hidden.md", title: "hidden" }, pi);
    chat.send("lost", [], undefined, pi);
    chat.send("queued", [], undefined, pi);
    await idle();
    expect(requests).toHaveLength(2);
    expect(chat.session!.messages[1]?.sourcePath).toBe("hidden.md");
    chat.resumeQueue(chat.session!.id);
    await idle();
    expect(requests[2]?.sessionId).toBeUndefined();
    expect(requests[2]?.handoff).toContain("answer-origin");
    expect(requests[2]?.handoff).not.toMatch(/lost|hidden/);
    chat.send("continue", [], undefined, pi);
    await idle();
    expect(requests[3]?.sessionId).toBe("pi-id");
    expect(requests[3]?.handoff).toBeUndefined();
  });

  it.each(["comment", "inline"])("rebuilds a lost %s without replaying the failed ask", async mode => {
    const { execute, requests } = documents();
    const board = new PresenceBoard();
    const inline = new InlineAgent(notes, execute, board, vi.fn(), () => pi);
    const comments = new Comments({
      get: async () => undefined, save: async () => {}, rename: async () => {}, delete: async () => []
    }, notes, execute, vi.fn(), vi.fn());
    await comments.open("n.md");
    comments.startDraft(makeAnchor(body, { from: 0, to: 5 })!);
    const { id } = inline.beginCompose("n.md", { from: 0, to: 0 }, "one");
    const send = (text: string) => mode === "comment"
      ? comments.send(text, [], comments.selected, pi) : inline.send(id, text, pi);
    await send("origin");
    await send("lost");
    expect(requests).toHaveLength(2);
    await send("retry");
    await send("continue");
    expect(requests.map(r => r.sessionId)).toEqual([undefined, "pi-id", undefined, "pi-id"]);
    expect(requests[2]?.handoff).toContain("answer-origin");
    expect(requests[2]?.handoff).not.toContain("lost");
    expect(requests[3]?.handoff).toBeUndefined();
    inline.dispose();
    board.dispose();
  });

  it("rebuilds only affected comment sessions, preserving original questions after reply deletion", async () => {
    const { execute, requests } = documents();
    const comments = new Comments({
      get: async () => undefined, save: async () => {}, rename: async () => {}, delete: async () => []
    }, notes, execute, vi.fn(), vi.fn());
    await comments.open("n.md");
    comments.startDraft(makeAnchor(body, { from: 0, to: 5 })!);
    await comments.send("private", []);
    const id = comments.selected!;
    const messages = comments.threads[0]!.messages;
    await comments.send("first", [], id, pi);
    await comments.editMessage(id, messages[0]!.id, "still private");
    await comments.send("second", [], id, pi);
    expect(requests[1]?.sessionId).toBe("pi-id");
    await comments.send("third", [], id, codex);
    await comments.editMessage(id, messages[5]!.id, "updated");
    await comments.send("fourth", [], id, pi);
    expect(requests[3]?.sessionId).toBe("pi-id");
    expect(requests[3]?.handoff).toContain("updated");
    await comments.send("fifth", [], id, codex);
    expect(requests[4]?.sessionId).toBeUndefined();
    expect(requests[4]?.handoff).toContain("updated");
    await comments.removeMessage(id, messages[2]!.id);
    await comments.editMessage(id, messages[1]!.id, "orphan");
    await comments.send("sixth", [], id, pi);
    expect(requests[5]?.sessionId).toBeUndefined();
    expect(requests[5]?.handoff).toContain("orphan");
    expect(requests[5]?.handoff).not.toMatch(/answer-first|private/);
    await comments.send("seventh", [], id, codex);
    expect(requests[6]?.sessionId).toBeUndefined();
    expect(requests[6]?.handoff).toContain("orphan");
  });

  it("keeps missing context for explicit retry after a failed resume", async () => {
    const { chat, requests, idle } = chatFixture();
    chat.send("origin", [], undefined, pi);
    chat.send("other", [], undefined, codex);
    chat.send("blocked", [], undefined, pi);
    await idle();
    expect(requests).toHaveLength(3);
    expect(chat.session?.messages.at(-1)?.status).toBe("error");
    chat.send("retry", [], undefined, pi);
    await idle();
    expect(requests[3]?.sessionId).toBe("pi-id");
    expect(requests[3]?.handoff).toBe(requests[2]?.handoff);
  });

  it("stages only shared images and messages on queued engine switches", async () => {
    const { execute, requests, contexts } = documents();
    const comments = new Comments({
      get: async () => undefined, save: async () => {}, rename: async () => {}, delete: async () => []
    }, notes, execute, vi.fn(), vi.fn());
    await comments.open("n.md");
    comments.startDraft(makeAnchor(body, { from: 0, to: 5 })!);
    await comments.send("personal-note", [{ path: "note.png", name: "note.png" }]);
    expect(requests).toHaveLength(0);
    const id = comments.selected!;
    const first = comments.send("origin", [{ path: "shared.png", name: "shared.png" }], id, pi);
    await comments.send("other", [], id, codex, true);
    await first;
    await comments.removeMessage(id, comments.threads[0]!.messages[0]!.id);
    await comments.send("back", [], id, pi);
    await comments.send("repeat", [], id, pi);
    expect(requests.map(r => [r.prompt, r.sessionId])).toEqual([
      ["origin", undefined], ["other", undefined], ["back", "pi-id"], ["repeat", "pi-id"]
    ]);
    expect(contexts[0]).toContain("personal-note");
    expect(requests[1]?.handoff).toContain("answer-origin");
    expect(requests[2]?.handoff).toContain("answer-other");
    expect(requests[3]?.handoff).toBeUndefined();
    expect(JSON.parse(requests[1]!.handoff!).messages.map((row: { index: number }) => row.index)).toEqual([0, 1, 2]);
    expect(requests[0]?.history?.map(m => m.text)).toContain("personal-note");
    expect(contexts[0]).toContain("personal-note");
    expect(contexts[1]).toContain("personal-note");
    for (const context of contexts) {
      expect(context).toContain("shared.png");
    }
    expect(requests[0]?.images).toEqual(["shared.png"]);
    expect(requests[1]?.images).toEqual([]);
    expect(requests[1]?.handoff).toContain("personal-note");
  });

  it.each([true, false])("acknowledges stopped inline handoffs only with output (hasOutput=%s)", async hasOutput => {
    const board = new PresenceBoard();
    const { requests, execute } = documents();
    const inline = new InlineAgent(notes, async job => {
      if (job.request.prompt === "cancel") inline.stop(job.thread.id);
      const result = await execute(job);
      return !hasOutput && job.request.prompt === "cancel" ? { ...result, text: "" } : result;
    }, board, vi.fn(), () => pi);
    const { id } = inline.beginCompose("n.md", { from: 0, to: 0 }, "one");
    await inline.send(id, "origin", pi);
    await inline.send(id, "other", codex);
    await inline.send(id, "cancel", pi);
    expect(inline.sessions.get(id)?.runtimeSessions?.pi?.count).toBe(hasOutput ? 6 : 2);
    await inline.send(id, "retry", pi);
    expect(requests[3]?.handoff).toBe(hasOutput ? undefined : requests[2]?.handoff);
    inline.dispose();
    board.dispose();
  });

  it.each([["keep", "kept"], ["overwrite", "applied"]] as const)(
    "shares the resolved inline edit outcome after %s", async (action, status) => {
      let current = body;
      const board = new PresenceBoard();
      const { requests, execute } = documents();
      const inline = new InlineAgent({
        ...notes, read: async () => current, update: async (_, transform) => { current = transform(current); }
      }, async job => {
        const result = await execute(job);
        if (job.request.runtime?.agent !== "pi") return result;
        current = "human\nsecond\n";
        return { ...result, proposed: "agent\nsecond\n" };
      }, board, vi.fn(), () => pi);
      const { id } = inline.beginCompose("n.md", { from: 0, to: 5 }, "one");
      await inline.send(id, "origin", pi);
      expect(inline.sessions.get(id)?.phase).toBe("conflict");
      await inline.resolveConflict(id, action);
      await inline.send(id, "other", codex);
      expect(requests[1]?.history?.at(-1)?.editRecord?.status).toBe(status);
      expect(JSON.parse(requests[1]!.handoff!).messages.at(-1).edit.status).toBe(status);
      inline.dispose();
      board.dispose();
    }
  );

  it("isolates inline sessions on the same note", async () => {
    const { execute, requests } = documents();
    const board = new PresenceBoard();
    const inline = new InlineAgent(notes, execute, board, vi.fn(), () => pi);
    const { id } = inline.beginCompose("n.md", { from: 0, to: 0 }, "one");
    await inline.send(id, "origin", pi);
    await inline.send(id, "other", codex);
    await inline.send(id, "back", pi);
    await inline.send(id, "repeat", pi);
    expectSwitches(requests);
    const second = inline.beginCompose("n.md", { from: 6, to: 6 }, "two");
    await inline.send(second.id, "separate", codex);
    expect(requests[4]?.handoff).toBeUndefined();
    expect(requests[4]?.history).toEqual([]);
    expect(requests[4]?.sessionId).toBeUndefined();
    inline.dispose();
    board.dispose();
  });
});
