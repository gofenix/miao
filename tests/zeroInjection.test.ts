import { describe, expect, it, vi } from "vitest";
import { docAgentRunner } from "../src/core/docAgentRunner";
import { makeAnchor } from "../src/core/anchorEngine";
import { message } from "../src/core/types";
import { SESSION_PROTOCOL } from "../src/core/noteHistory";
import { VaultChat } from "../src/core/vaultChatRunner";
import { runTurn, type TurnRequest } from "../src/runtime/runTurn";
import { piArguments } from "../src/runtime/piAdapter";
import { readFile } from "node:fs/promises";
import path from "node:path";

describe("zero injection across engines", () => {
  it("adds only the current selection to the outbound comment without system instructions", async () => {
    const seen: TurnRequest[] = [];
    const run = docAgentRunner(async (cwd, request, observer) => {
      seen.push(request);
      const ctx = JSON.parse(await readFile(path.join(cwd, "context.json"), "utf8"));
      expect(Object.keys(ctx).sort()).toEqual(["anchor", "files", "historyRoot", "note", "tools"]);
      observer.event({ type: "text", delta: "ok" });
    }, x => x);
    await run({
      note: { path: "n.md", title: "n" }, base: "body\n",
      thread: { id: "t", anchor: makeAnchor("body\n", { from: 0, to: 4 })!, messages: [message("user", "@Pi 恢复昨天的图")] },
      request: { prompt: "@Pi 恢复昨天的图", signal: new AbortController().signal, images: [] },
      onLive: vi.fn()
    });
    expect(seen[0]?.prompt).toBe("[评论于「body」· L1]\n\n@Pi 恢复昨天的图");
    expect(seen[0]?.instructions).toBeUndefined();
  });

  it("exposes pending drafts as separate files without priming the prompt or write targets", async () => {
    let files: Record<string, string> = {};
    const run = docAgentRunner(async (cwd, request, observer) => {
      const ctx = JSON.parse(await readFile(path.join(cwd, "context.json"), "utf8"));
      files = Object.fromEntries(await Promise.all(Object.entries<string>(ctx.files).map(async ([key, file]) =>
        [key, await readFile(path.join(cwd, file), "utf8")])));
      expect(request.prompt).toBe("what changed?");
      expect(request.instructions).toBeUndefined();
      observer.event({ type: "text", delta: "ok" });
    }, x => x);
    const block = { from: 0, to: 4 };
    const result = await run({
      note: { path: "n.md", title: "n" }, base: "body", block, draft: { body: "partial", title: "old" },
      thread: { id: "t", anchor: makeAnchor("body", block)!, messages: [] },
      request: { prompt: "what changed?", signal: new AbortController().signal, images: [] },
      onLive: vi.fn()
    });
    expect(files).toEqual({ body: "body", source: "body", title: "n", draft: "partial", draftTitle: "old" });
    expect(result).toMatchObject({ status: "done", proposed: "body", proposedTitle: undefined });
  });

  it("does not wrap vault chat prompts or inject vault system instructions", async () => {
    const calls: TurnRequest[] = [];
    const chat = new VaultChat(
      { list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
      async (req, observer) => {
        calls.push(req);
        observer.session("s");
        observer.event({ type: "text", delta: "r" });
      },
      vi.fn(), vi.fn()
    );
    chat.send("原话查询历史", [], { path: "note.md", title: "note" }, { agent: "claude", model: "", thinking: "" });
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(calls[0]?.prompt).toBe("原话查询历史");
    expect(calls[0]?.instructions).toBeUndefined();
    expect(chat.session?.sessionProtocol).toBe(SESSION_PROTOCOL);
  });

  it("does not replay a failed resume with a spliced transcript or identity headers", async () => {
    const execute = vi.fn(async (req: TurnRequest, observer: { session(id: string): void; event(e: { type: string; delta?: string }): void }) => {
      if (req.sessionId) throw new Error("session not found");
      observer.session("fresh");
      observer.event({ type: "text", delta: "ok" });
    });
    const result = await runTurn(execute, {
      prompt: "只要原话", sessionId: "stale", signal: new AbortController().signal, images: [],
      runtime: { agent: "codex", model: "", thinking: "" }
    }, vi.fn());
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0].prompt).toBe("只要原话");
    expect(result).toMatchObject({ status: "error", sessionLost: true });
  });

  it("does not pass append-system-prompt or developerInstructions from adapters", () => {
    expect(piArguments({
      binary: "pi", cwd: "/", prompt: "hi", instructions: "should-not-appear"
    }).join(" ")).not.toContain("append-system-prompt");
  });
});
