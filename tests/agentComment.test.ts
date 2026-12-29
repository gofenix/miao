import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { Companion } from "../src/core/companion";
import { makeAnchor } from "../src/core/anchorEngine";
import { Comments, type CommentRepository, type DocExecutor } from "../src/core/comments";
import { noteTitle, titleRenamePath } from "../src/core/noteTitle";
import { compactCommentSummary } from "../src/ui/comments";
import { CodexAdapter } from "../src/runtime/codexAdapter";
import { bindConversation, prepareHistoryBinding } from "../src/runtime/historyBinding";
import type { CommentThread } from "../src/core/types";

const initial = "head\nold paragraph\ntail\nrepeat\nrepeat\n";
function mockComments(start = initial) {
  let current = start;
  const stored = new Map<string, CommentThread[]>();
  const repo: CommentRepository = {
    get: async path => ({ id: path, threads: stored.get(path) ?? [] }),
    save: async (path, threads) => { stored.set(path, structuredClone(threads)); },
    rename: async () => {}, delete: async () => []
  };
  const run = vi.fn<DocExecutor>(async ({ base, request }) => ({
    status: "done", text: "reply " + request.prompt, segments: [], sessionId: request.runtime?.agent + "-native", proposed: base
  }));
  const comments = new Comments(repo, {
    read: async () => current, update: async (_path, edit) => { current = edit(current); },
    readTitle: async path => noteTitle(path), renameTitle: async (path, before, after) => titleRenamePath(path, before, after)
  }, run, vi.fn(), vi.fn());
  return { comments, run, current: () => current, edit: (value: string) => { current = value; }, saved: (path = "note.md") => stored.get(path) ?? [] };
}

it("lets an agent leave a signed paragraph comment without starting another turn", async () => {
  const { comments, run, saved } = mockComments();
  await comments.open("note.md");
  const created = await comments.leaveAgentComment("note.md", "claude", { text: "这里和开头矛盾", quote: "old paragraph" });
  expect(run).not.toHaveBeenCalled();
  expect(comments.threads).toHaveLength(1);
  expect(comments.threads[0]).toMatchObject({
    id: created.threadId, runtimeAgent: "claude", personal: false,
    messages: [{ role: "assistant", agent: "claude", text: "这里和开头矛盾", status: "done" }]
  });
  expect(compactCommentSummary(comments.threads[0]!)).toMatchObject({ author: "Claude", agent: "claude", text: "这里和开头矛盾" });
  expect(saved()[0]?.messages[0]).toMatchObject({ agent: "claude", status: "done" });
  comments.dispose();
});

it("inserts a mid-turn reply before the live assistant message", async () => {
  const { comments, run } = mockComments();
  await comments.open("note.md");
  comments.startDraft(makeAnchor(initial, { from: 5, to: 18 })!);
  let release!: () => void;
  run.mockImplementationOnce(async ({ base }) => {
    await new Promise<void>(resolve => { release = resolve; });
    return { status: "done", text: "done", segments: [], sessionId: "pi-native", proposed: base };
  });
  const sending = comments.send("看看这段", [], undefined, { agent: "pi", model: "", thinking: "" });
  await vi.waitFor(() => expect(release).toBeDefined());
  const thread = comments.threads[0]!;
  await comments.leaveAgentComment("note.md", "pi", { text: "补充一句" }, thread.id);
  expect(thread.messages.map(item => item.text)).toEqual(["看看这段", "补充一句", ""]);
  expect(thread.messages[1]).toMatchObject({ agent: "pi", status: "done" });
  release();
  await sending;
  expect(thread.messages.map(item => item.role)).toEqual(["user", "assistant", "assistant"]);
  comments.dispose();
});

it("replies in the current discussion and ignores @mentions in the agent text", async () => {
  const { comments, run } = mockComments();
  await comments.open("note.md");
  comments.startDraft(makeAnchor(initial, { from: 5, to: 18 })!);
  await comments.send("看看这段", [], undefined, { agent: "pi", model: "", thinking: "" });
  const thread = comments.threads[0]!;
  await comments.leaveAgentComment("note.md", "pi", { text: "@Codex 你怎么看？这段可以再短一点" }, thread.id);
  expect(run).toHaveBeenCalledOnce();
  expect(thread.messages.at(-1)).toMatchObject({ role: "assistant", agent: "pi", text: "@Codex 你怎么看？这段可以再短一点" });
  comments.dispose();
});

it("keeps sequential @Claude and @Codex on one thread with isolated native sessions", async () => {
  const { comments, run } = mockComments();
  await comments.open("note.md");
  await comments.leaveAgentComment("note.md", "claude", { text: "成本有点高", quote: "old paragraph" });
  const id = comments.threads[0]!.id;
  const claude = { agent: "claude" as const, model: "", thinking: "" };
  const codex = { agent: "codex" as const, model: "", thinking: "" };
  await comments.send("@Claude 展开说说", [], id, claude);
  await comments.send("@Codex 你怎么看？", [], id, codex, false, { selector: claude });
  await comments.send("回到刚才", [], id, claude);
  expect(run.mock.calls.map(([job]) => job.request.runtime?.agent)).toEqual(["claude", "codex", "claude"]);
  expect(run.mock.calls.map(([job]) => job.request.sessionId)).toEqual([undefined, undefined, "claude-native"]);
  expect(comments.threads[0]?.messages.filter(item => item.role === "assistant").map(item => item.agent))
    .toEqual(["claude", "claude", "codex", "claude"]);
  expect(comments.threads[0]?.runtimeSessions).toMatchObject({
    claude: { id: "claude-native" }, codex: { id: "codex-native" }
  });
  comments.dispose();
});

it("keeps personal notes out of a multi-agent thread and writes comments to the bound note after a switch", async () => {
  const { comments, run } = mockComments();
  await comments.open("note.md");
  await comments.leaveAgentComment("note.md", "claude", { text: "先记一笔", quote: "old paragraph" });
  const id = comments.threads[0]!.id;
  await comments.send("只是批注", [], id);
  await comments.open("other.md");
  await comments.leaveAgentComment("note.md", "codex", { text: "补一句", threadId: id });
  expect(comments.path).toBe("other.md");
  expect(comments.threads).toEqual([]);
  await comments.open("note.md");
  const thread = comments.threads[0]!;
  expect(thread.messages.map(item => item.text)).toEqual(["先记一笔", "只是批注", "补一句"]);
  expect(thread.messages[1]?.personal).toBe(true);
  await comments.send("@Codex 继续", [], id, { agent: "codex", model: "", thinking: "" }, false, { oneShot: true });
  expect(run.mock.calls[0]![0].request.handoff ?? "").toContain("只是批注");
  expect(run.mock.calls[0]![0].thread.messages.map(item => item.text)).toContain("只是批注");
  comments.dispose();
});

it("refuses stale, repeated or deleted quotes without creating a comment", async () => {
  const { comments, edit } = mockComments();
  await comments.open("note.md");
  await expect(comments.leaveAgentComment("note.md", "pi", { text: "x", quote: "repeat" })).rejects.toThrow("matches multiple passages");
  await expect(comments.leaveAgentComment("note.md", "pi", { text: "x", quote: "missing" })).rejects.toThrow("has changed or was deleted");
  edit("head\nchanged\ntail\n");
  await expect(comments.leaveAgentComment("note.md", "pi", { text: "x", from: 5, to: 18, quote: "old paragraph" }))
    .rejects.toThrow("does not match the quoted text");
  expect(comments.threads).toHaveLength(0);
  comments.dispose();
});

let root: string, cli: string;
const cleanup: Array<{ dispose(): Promise<void> }> = [];
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miao-comment-tool-"));
  cli = path.join(root, "history.cjs");
  await build({ entryPoints: ["src/cli/miao-history.ts"], outfile: cli, bundle: true, platform: "node", format: "cjs" });
});
afterAll(() => rm(root, { recursive: true, force: true }));
afterEach(async () => { await Promise.all(cleanup.splice(0).map(item => item.dispose())); });

it("binds miao_comment to the current turn, rejects path overrides and dies with the turn", async () => {
  const body = path.join(root, "body.md");
  await writeFile(body, initial);
  const note = await prepareHistoryBinding({ note: "n.md", files: { body }, tools: { history: cli }, historyRoot: root }, "ext");
  cleanup.push(note);
  const seen: unknown[] = [];
  const binding = await bindConversation(note, [], cli, "ext", async () => initial, async action => {
    seen.push(action);
    return { note: "n.md", threadId: "t1", messageId: "m1" };
  });
  cleanup.push(binding);
  const args = JSON.parse(await readFile(binding.mcpConfigFile, "utf8")).mcpServers["miao-history"].args as string[];
  const ask = (params: Record<string, unknown>) => new Promise<any>((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: "pipe" });
    let data = "";
    child.stdout.on("data", chunk => data += chunk);
    child.on("error", reject);
    child.on("close", () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) + "\n");
  });
  expect((await ask({ name: "miao_comment", arguments: { text: "意见", quote: "old paragraph", path: "other.md" } })).error).toBeDefined();
  expect(JSON.parse((await ask({ name: "miao_comment", arguments: { text: "意见", quote: "old paragraph" } })).result.content[0].text))
    .toEqual({ note: "n.md", threadId: "t1", messageId: "m1" });
  expect(seen).toEqual([{ text: "意见", quote: "old paragraph" }]);
  expect((await ask({ name: "miao_follow_up", arguments: { action: "start", question: "时间", path: "other.md" } })).error).toBeDefined();
  await ask({ name: "miao_follow_up", arguments: { action: "start", question: "时间", trigger: "daily" } });
  expect(seen.at(-1)).toEqual({ follow: "start", text: "时间", trigger: "daily" });
  await ask({name:"miao_follow_up",arguments:{action:"update",id:"w",days:12,intervalHours:6,context:"只看日期"}});
  expect(seen.at(-1)).toEqual({follow:"update",text:"",id:"w",days:12,intervalHours:6,context:"只看日期"});
  const cliOut = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "comment", "--text", "CLI", "--from", "5", "--to", "18"], {
      stdio: "pipe", env: { ...process.env, ...binding.env }
    });
    let data = "";
    child.stdout.on("data", chunk => data += chunk);
    child.on("error", reject);
    child.on("close", code => code ? reject(new Error(data)) : resolve(data));
  });
  expect(JSON.parse(cliOut)).toMatchObject({ threadId: "t1" });
  await binding.dispose();
  expect((await ask({ name: "miao_comment", arguments: { text: "late", quote: "old paragraph" } })).error).toBeDefined();
});

it("does not expose comment writes when the turn has no bound note", async () => {
  const binding = await bindConversation({}, [], cli, "ext");
  cleanup.push(binding);
  const args = JSON.parse(await readFile(binding.mcpConfigFile, "utf8")).mcpServers["miao-history"].args as string[];
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "miao_comment", arguments: { text: "x", quote: "a" } } }) + "\n";
  const result = JSON.parse(execFileSync(process.execPath, args, { input, encoding: "utf8" }));
  expect(result.error.message).toContain("No note is attached");
});

it("does not post if the bound note changes while resolving the quote", async () => {
  const { comments, saved } = mockComments();
  await comments.open("note.md");
  let valid = true;
  const pending = comments.leaveAgentComment("note.md", "pi", { quote: "old paragraph", text: "试试删去末句" },
    undefined, () => valid);
  valid = false;
  await expect(pending).rejects.toThrow("The note moved or the turn ended");
  expect(comments.threads).toHaveLength(0);
  expect(saved()).toHaveLength(0);
});

it("limits Codex per-tool approval to the follow-up bridge for this turn", async () => {
  const file = path.join(root, "follow-config.json");
  const server = { command:"node", args:[cli,"mcp","--plugin","--conversation","temp"] };
  await writeFile(file,JSON.stringify({mcpServers:{"miao-history":server,other:{command:"other"}}}));
  const codex = new CodexAdapter(), send = vi.fn();
  vi.spyOn(codex,"exchange").mockImplementation(async (_, __, ___, handle) => {
    handle({id:1},{send,done:vi.fn(),started:vi.fn()});
  });
  await codex.run({binary:"unused",cwd:root,prompt:"test",mcpConfigFile:file},{session:vi.fn(),event:vi.fn()});
  const approved = {
    miao_follow_up: { approval_mode: "approve" }, miao_note_read: { approval_mode: "approve" },
    miao_conversation_history: { approval_mode: "approve" }, miao_comment: { approval_mode: "approve" },
    miao_history_location: { approval_mode: "approve" }, miao_history_list: { approval_mode: "approve" },
    miao_history_show: { approval_mode: "approve" }, miao_history_restore: { approval_mode: "approve" }
  };
  expect(send.mock.calls[1]![0].params.config.mcp_servers).toEqual({
    "miao-history":{...server,tools:approved},other:{command:"other"}
  });
  await codex.run({binary:"unused",cwd:root,prompt:"test",mcpConfigFile:file,fullAccess:false},{session:vi.fn(),event:vi.fn()});
  expect(send.mock.calls[3]![0].params.config.mcp_servers["miao-history"]).toEqual({...server, tools: approved});
  expect(await readFile(file,"utf8")).not.toContain("approval_mode");
});

it("resolving a thread aborts an in-flight check without reopening it",async()=>{
  const {comments}=mockComments();
  await comments.open("note.md");
  const {threadId}=await comments.leaveAgentComment("note.md","pi",{text:"讨论",quote:"old paragraph"});
  let signal: AbortSignal | undefined;
  const deliver=vi.fn();
  const board=new Companion({ save:vi.fn(), stamp:()=>"1",report:vi.fn(),deliver,
    run:async (_,s)=>{signal=s;return new Promise<string>(resolve=>s.addEventListener("abort",()=>resolve("late")));} });
  comments.onThreadClosed=id=>board.forget("comment",id);
  board.start();
  board.follow({kind:"comment",target:threadId},"note.md",{agent:"pi",model:"",thinking:""},
    {follow:"start",text:"检查",trigger:"once"},"ask");
  await vi.waitFor(()=>expect(signal).toBeDefined());
  await comments.setResolved(threadId,true);
  expect(signal!.aborted).toBe(true);
  expect(await comments.isOpen("note.md",threadId)).toBe(false);
  expect(board.data.watches).toHaveLength(0);
  expect(deliver).not.toHaveBeenCalled();
  await comments.undoResolve();
  expect(board.data.watches).toHaveLength(0);
  board.dispose();
  comments.dispose();
});

it("keeps the user's prompt and image when another agent comments during the initial save", async () => {
  const { comments, run } = mockComments();
  await comments.open("note.md");
  comments.startDraft(makeAnchor(initial, { from: 5, to: 18 })!);
  const sending = comments.send("review my image", [{ path: "a.png", name: "a" }], undefined, { agent: "pi", model: "", thinking: "" });
  const thread = comments.threads[0]!;
  await comments.leaveAgentComment("note.md", "codex", { text: "background update" }, thread.id, undefined, true);
  await sending;
  expect(run.mock.calls[0]?.[0].request).toMatchObject({ prompt: "review my image", images: ["a.png"] });
  const request = run.mock.calls[0]![0].request;
  expect(request.history?.map(item => item.text)).toEqual(["background update"]);
  expect(request.handoff).toContain("background update");
  expect(request.handoff).not.toContain("review my image");
  expect(thread.messages[0]!.replyId).toBe(thread.messages.at(-1)!.id);
  expect(thread.messages[1]!.replyId).toBeUndefined();
  comments.dispose();
});
