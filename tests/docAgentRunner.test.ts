import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { Comments } from "../src/core/comments";
import { makeAnchor } from "../src/core/anchorEngine";
import { docAgentRunner } from "../src/core/docAgentRunner";
import { proposedTitle } from "../src/core/noteTitle";
import { message } from "../src/core/types";
it("prepares an isolated note snapshot and attachment copies, then removes the workspace", async () => {
  const testRoot = path.resolve(".smoke");
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(path.join(testRoot, "doc-test-"));
  const tmp = vi.spyOn(os, "tmpdir").mockReturnValue(root);
  const base = "before\nselect me\nafter\n";
  const old = { path: "attachments/old.png", name: "old.png" };
  const image = { path: "attachments/new.png", name: "new.png" };
  const anchor = makeAnchor(base, { from: 7, to: 16 })!;
  await Promise.all([writeFile(path.join(root, "old.png"), "old image"), writeFile(path.join(root, "new.png"), "new image")]);
  let scratch = "";
  try {
    const run = docAgentRunner(async (cwd, request, observer) => {
      scratch = cwd;
      expect(path.basename(cwd)).toMatch(/^miao-obsidian-run-/);
      expect(await readFile(path.join(cwd, "before.md"), "utf8")).toBe(base);
      expect(await readFile(path.join(cwd, "target.md"), "utf8")).toBe(base);
      expect(await readFile(path.join(cwd, "title.txt"), "utf8")).toBe("Original");
      const context = JSON.parse(await readFile(path.join(cwd, "context.json"), "utf8"));
      expect(context).toMatchObject({
        note: "original.md",
        files: { body: "target.md", title: "title.txt", source: "before.md" },
        anchor: { from: 7, to: 16, target: "body" }
      });
      expect(context).not.toHaveProperty("messages");
      expect(context).not.toHaveProperty("writeScope");
      expect(request.prompt).toBe("[Comment on “select me” · L2]\n\n@Pi edit");
      expect(request.instructions).toBeUndefined();
      expect((await readdir(cwd)).sort()).toEqual(["before.md", "context.json", "new.png", "old.png", "target.md", "title.txt"]);
      expect(request.images).toEqual([path.join(cwd, "new.png")]);
      await writeFile(path.join(cwd, "target.md"), base.replace("select me", "a better line"));
      observer.session("pi-session");
      observer.event({ type: "text", delta: "updated" });
    }, relative => path.join(root, path.basename(relative)));
    expect(await run({
      note: { path: "original.md", title: "Original" }, base, thread: { id: "thread", anchor,
        messages: [{ ...message("user", "old image", [old]), segments: [{ type: "thinking", text: "trace" }] }, message("user", "@Pi edit", [image])] },
      request: { prompt: "@Pi edit", signal: new AbortController().signal, images: [image.path] }, onLive: vi.fn()
    })).toMatchObject({ status: "done", proposed: "before\na better line\nafter\n", sessionId: "pi-session", text: "updated" });
    await expect(readdir(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    tmp.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("resolves a title anchor only against title.txt and reads the title edit independently from the body", async () => {
  const before = "项目交付手册", body = "# 正文标题\n\n没有内联标题的文字\n";
  const run = docAgentRunner(async (cwd, request, observer) => {
    expect(await readFile(path.join(cwd, "title.txt"), "utf8")).toBe(before);
    const context = JSON.parse(await readFile(path.join(cwd, "context.json"), "utf8"));
    expect(context).toMatchObject({
      note: before + ".md",
      files: { title: "title.txt" },
      anchor: { from: 2, to: 4, target: "title" }
    });
    expect(request.prompt).toBe("[Comment on title “交付”]\n\n改标题");
    expect(request.instructions).toBeUndefined();
    await writeFile(path.join(cwd, "title.txt"), "  项目验收手册\r\n");
    observer.event({ type: "text", delta: "标题已改" });
  }, relative => relative);
  expect(await run({
    note: { path: before + ".md", title: before }, base: body,
    thread: { id: "title", anchor: makeAnchor(before, { from: 2, to: 4 }, "title")!, messages: [message("user", "改标题")] },
    request: { prompt: "改标题", signal: new AbortController().signal, images: [] }, onLive: vi.fn()
  })).toMatchObject({ status: "done", proposed: body, proposedTitle: "项目验收手册" });
});

it("normalizes leading and trailing whitespace and ignores unchanged titles", () => {
  expect(proposedTitle("  新标题\r\n", "原标题")).toBe("新标题");
  expect(proposedTitle(" 原标题\n", "原标题")).toBeUndefined();
});

it.each(["", "  \n", "two\nlines", ".", "..", ...[...'/\\:*?"<>|'].map(char => "a" + char + "b")])(
  "rejects an invalid or multi-line filename %j", title => {
    expect(() => proposedTitle(title, "原标题")).toThrow("合法");
  }
);

it("recreates a clean thread directory and restores the native session with current edit outcomes", async () => {
  const paths: string[] = [];
  const runner = docAgentRunner(async (cwd, req, observer) => {
    paths.push(cwd);
    expect(req.scratch).toBe(false);
    expect(req.sessionId).toBe(paths.length === 1 ? undefined : "native");
    const ctx = JSON.parse(await readFile(path.join(cwd, "context.json"), "utf8"));
    expect(ctx).not.toHaveProperty("messages");
    expect(req.prompt).toBe("[Comment on “version” · L1]\n\ncontinue");
    expect(await readFile(path.join(cwd, "target.md"), "utf8")).toBe("version " + paths.length);
    observer.session("native");
  }, x => x);
  const id = crypto.randomUUID();
  let sessionId: string | undefined;
  for (const base of ["version 1", "version 2"]) {
    const reply = message("assistant", "earlier reply");
    reply.editRecord = { status: "applied", reverted: true, base: "", addedLines: 0, removedLines: 0, autoMerged: false, diffLines: [] };
    const result = await runner({
      base, note: { path: "doc.md", title: "doc" },
      thread: { id, anchor: makeAnchor(base, { from: 0, to: 7 })!, messages: [reply, message("user", "continue")] },
      request: { prompt: "continue", runtime: { agent: "codex", model: "", thinking: "" }, sessionId,
        signal: new AbortController().signal, images: [] }, onLive: vi.fn()
    });
    expect(result.status).toBe("done");
    sessionId = result.sessionId;
    await expect(readdir(paths.at(-1)!)).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(paths[0]).toEqual(paths[1]);
});

it("falls back to an independent mkdtemp on EEXIST without touching the leftover directory", async () => {
  const testRoot = path.resolve(".smoke");
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(path.join(testRoot, "doc-eexist-"));
  const tmp = vi.spyOn(os, "tmpdir").mockReturnValue(root);
  const id = crypto.randomUUID();
  const leftover = path.join(root, "miao-obsidian-run-" + id);
  await mkdir(leftover, { mode: 0o700 });
  await writeFile(path.join(leftover, "sentinel.txt"), "do-not-touch");
  let used = "";
  try {
    const run = docAgentRunner(async (cwd, req, observer) => {
      used = cwd;
      expect(cwd).not.toBe(leftover);
      expect(path.basename(cwd)).toMatch(/^miao-obsidian-run-/);
      expect(req.scratch).toBe(true);
      expect(req.sessionId).toBeUndefined();
      expect(await readFile(path.join(leftover, "sentinel.txt"), "utf8")).toBe("do-not-touch");
      observer.session("ephemeral-should-drop");
      observer.event({ type: "text", delta: "ok" });
    }, x => x);
    const result = await run({
      note: { path: "doc.md", title: "doc" }, base: "body\n",
      thread: { id, anchor: makeAnchor("body\n", { from: 0, to: 4 })!, messages: [message("user", "hi")] },
      request: { prompt: "hi", signal: new AbortController().signal, images: [] },
      onLive: vi.fn()
    });
    expect(result).toMatchObject({ status: "done", text: "ok", sessionId: undefined });
    expect(await readFile(path.join(leftover, "sentinel.txt"), "utf8")).toBe("do-not-touch");
    await expect(readdir(used)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(leftover)).sort()).toEqual(["sentinel.txt"]);
  } finally {
    tmp.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("lets one concurrent UUID turn keep the stable cwd while the other falls back safely", async () => {
  const testRoot = path.resolve(".smoke");
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(path.join(testRoot, "doc-race-"));
  const tmp = vi.spyOn(os, "tmpdir").mockReturnValue(root);
  const id = crypto.randomUUID();
  const preferred = path.join(root, "miao-obsidian-run-" + id);
  const gate = { release: () => {}, ready: Promise.resolve() };
  gate.ready = new Promise<void>(resolve => { gate.release = resolve; });
  const seen: { cwd: string; scratch?: boolean; sessionId?: string }[] = [];
  try {
    const run = docAgentRunner(async (cwd, req, observer) => {
      seen.push({ cwd, scratch: req.scratch, sessionId: req.sessionId });
      if (cwd === preferred) {
        gate.release();
        await new Promise(resolve => setTimeout(resolve, 40));
      } else await gate.ready;
      observer.session(cwd === preferred ? "stable-session" : "fallback-session");
      observer.event({ type: "text", delta: cwd === preferred ? "stable" : "fallback" });
    }, x => x);
    const input = {
      note: { path: "doc.md", title: "doc" }, base: "race\n",
      thread: { id, anchor: makeAnchor("race\n", { from: 0, to: 4 })!, messages: [message("user", "go")] },
      request: { prompt: "go", signal: new AbortController().signal, images: [] },
      onLive: vi.fn()
    };
    const [first, second] = await Promise.all([run(input), run(input)]);
    expect(seen).toHaveLength(2);
    const stable = seen.find(item => item.cwd === preferred)!;
    const other = seen.find(item => item.cwd !== preferred)!;
    expect(stable).toMatchObject({ scratch: false, sessionId: undefined });
    expect(other.scratch).toBe(true);
    expect(other.sessionId).toBeUndefined();
    expect(other.cwd).toMatch(new RegExp("^" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/miao-obsidian-run-"));
    expect(new Set([first.sessionId, second.sessionId])).toEqual(new Set(["stable-session", undefined]));
    expect(new Set([first.text, second.text])).toEqual(new Set(["fallback", "stable"]));
    await expect(readdir(preferred)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readdir(other.cwd)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    tmp.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("still harvests target.md after stop/error so staged edits are not deleted with the scratch", async () => {
  const testRoot = path.resolve(".smoke");
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(path.join(testRoot, "doc-harvest-"));
  const tmp = vi.spyOn(os, "tmpdir").mockReturnValue(root);
  let scratch = "";
  try {
    const run = docAgentRunner(async (cwd, _req, observer) => {
      scratch = cwd;
      await writeFile(path.join(cwd, "target.md"), "before\nedited body\n");
      observer.event({ type: "text", delta: "working" });
      throw new DOMException("已停止", "AbortError");
    }, x => x);
    const result = await run({
      note: { path: "doc.md", title: "doc" }, base: "before\n",
      thread: { id: "harvest", anchor: makeAnchor("before\n", { from: 0, to: 6 })!, messages: [message("user", "edit")] },
      request: { prompt: "edit", signal: new AbortController().signal, images: [] },
      onLive: vi.fn()
    });
    expect(result.status).toBe("stopped");
    expect(result.proposed).toBe("before\nedited body\n");
    await expect(readdir(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    tmp.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("resumes the native session again after an EEXIST fallback once the stable path is free", async () => {
  const testRoot = path.resolve(".smoke");
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(path.join(testRoot, "doc-resume-"));
  const tmp = vi.spyOn(os, "tmpdir").mockReturnValue(root);
  const id = crypto.randomUUID();
  const preferred = path.join(root, "miao-obsidian-run-" + id);
  await mkdir(preferred, { mode: 0o700 });
  await writeFile(path.join(preferred, "sentinel.txt"), "keep");
  const turns: { cwd: string; scratch?: boolean; sessionId?: string }[] = [];
  try {
    const run = docAgentRunner(async (cwd, req, observer) => {
      turns.push({ cwd, scratch: req.scratch, sessionId: req.sessionId });
      observer.session(cwd === preferred ? "native" : "temp");
      observer.event({ type: "text", delta: "turn" });
    }, x => x);
    const reply = message("assistant", "earlier");
    const ask = async (sessionId?: string) => run({
      note: { path: "doc.md", title: "doc" }, base: "body\n",
      thread: { id, anchor: makeAnchor("body\n", { from: 0, to: 4 })!, messages: [reply, message("user", "next")] },
      request: { prompt: "next", sessionId, signal: new AbortController().signal, images: [] },
      onLive: vi.fn()
    });
    await expect(ask("prior-native")).rejects.toThrow("未发送消息");
    expect(turns).toHaveLength(0);
    expect(await readFile(path.join(preferred, "sentinel.txt"), "utf8")).toBe("keep");
    await rm(preferred, { recursive: true, force: true });
    const resumed = await ask("prior-native");
    expect(resumed).toMatchObject({ status: "done", sessionId: "native" });
    expect(turns[0]).toMatchObject({ cwd: preferred, scratch: false, sessionId: "prior-native" });
    const continued = await ask("native");
    expect(continued).toMatchObject({ status: "done", sessionId: "native" });
    expect(turns[1]).toMatchObject({ cwd: preferred, scratch: false, sessionId: "native" });
  } finally {
    tmp.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["done", "error", "stopped"] as const)("keeps the edited body when the title is invalid after %s", async status => {
  const run = docAgentRunner(async cwd => {
    await Promise.all([
      writeFile(path.join(cwd, "target.md"), "recover me"),
      writeFile(path.join(cwd, "title.txt"), "bad/title")
    ]);
    if (status === "error") throw new Error("tool failed");
    if (status === "stopped") throw new DOMException("stopped", "AbortError");
  }, file => file);
  const result = await run({
    note: { path: "doc.md", title: "doc" }, base: "old",
    thread: { id: crypto.randomUUID(), anchor: makeAnchor("old", { from: 0, to: 3 })!, messages: [message("user", "edit")] },
    request: { prompt: "edit", signal: new AbortController().signal, images: [] }, onLive: vi.fn()
  });
  expect(result.status).toBe(status === "stopped" ? "stopped" : "error");
  expect(result.error).toContain("title.txt");
  if (status === "error") expect(result.error).toContain("tool failed");
  expect(result.proposed).toBe("recover me");
  expect(result.proposedTitle).toBeUndefined();
});

it.each(["", "原文🌱"])("describes an inline block %j in full-note UTF-16 coordinates", async selected => {
  const prefix = "前文🙂\r\n", suffix = "\r\n后文";
  const base = prefix + selected + suffix, prompt = "调整这里";
  const block = { from: prefix.length, to: prefix.length + selected.length };
  const run = docAgentRunner(async (cwd, request, observer) => {
    const location = JSON.parse(await readFile(path.join(cwd, "context.json"), "utf8"));
    expect(location).not.toHaveProperty("writeScope");
    expect(location.anchor).toEqual({ target: "body", ...block });
    expect(base.slice(location.anchor.from, location.anchor.to)).toBe(selected);
    expect(request.prompt).toBe(prompt);
    expect(request.instructions).toBeUndefined();
    for (const file of ["target.md", "before.md"]) expect(await readFile(path.join(cwd, file), "utf8")).toBe(base);
    await writeFile(path.join(cwd, "target.md"), prefix + "新文" + suffix);
    observer.event({ type: "text", delta: "ok" });
  }, relative => relative);
  const result = await run({
    note: { path: "note.md", title: "note" }, base, block,
    thread: { id: "inline", anchor: makeAnchor(base, { from: 0, to: 2 })!, messages: [message("user", prompt)] },
    request: { prompt, signal: new AbortController().signal, images: [] }, onLive: vi.fn()
  });
  expect(result).toMatchObject({ status: "done", proposed: prefix + "新文" + suffix });
});

it.each(["deleted", "invalid UTF-8", "invalid title"])("keeps a block body edit when title.txt is %s", async failure => {
  const block = { from: 1, to: 2 };
  const run = docAgentRunner(async cwd => {
    await writeFile(path.join(cwd, "target.md"), "aBc");
    const title = path.join(cwd, "title.txt");
    if (failure === "deleted") await rm(title, { force: true });
    else await writeFile(title, failure === "invalid UTF-8" ? Buffer.from([0xff]) : "bad/title");
  }, file => file);
  const result = await run({
    note: { path: "doc.md", title: "doc" }, base: "abc", block,
    thread: { id: crypto.randomUUID(), anchor: makeAnchor("abc", block)!, messages: [message("user", "edit")] },
    request: { prompt: "edit", signal: new AbortController().signal, images: [] }, onLive: vi.fn()
  });
  expect(result.status).toBe("done");
  expect(result.proposed).toBe("aBc");
  expect(result.proposedTitle).toBeUndefined();
});

it("refreshes queued comment previews after heading relocation and rewrite without changing stored messages", async () => {
  let body = "## 来源：介绍\n正文";
  const prompts: string[] = [], handoffs: (string | undefined)[] = [];
  const run = docAgentRunner(async (cwd, request, observer) => {
    prompts.push(request.prompt);
    handoffs.push(request.handoff);
    if (prompts.length === 1) await writeFile(path.join(cwd, "target.md"), "新段\n### 资料来源（已核实）\n正文");
    if (prompts.length === 2) await writeFile(path.join(cwd, "target.md"), body.replace("来源", "参考"));
    observer.session("same");
    observer.event({ type: "text", delta: "好" });
  }, name => name);
  const comments = new Comments({ get: vi.fn(), save: async () => {}, rename: vi.fn(), delete: vi.fn() }, {
    read: async () => body, update: async (_, edit) => { body = edit(body); }, readTitle: async () => "n", renameTitle: vi.fn()
  }, run, vi.fn(), vi.fn());
  const pi = { agent: "pi", model: "", thinking: "" } as const;
  try {
    await comments.open("n.md");
    const anchor = makeAnchor(body, { from: 3, to: 5 })!;
    expect(comments.resolveBody({ ...anchor, updatedQuote: "来源", status: "updatedByAgent" }, body, { from: 3, to: 5 }).status).toBe("anchored");
    comments.startDraft(anchor);
    const first = comments.send("调整标题", [], undefined, pi);
    const thread = comments.threads[0]!;
    await comments.send("换个词", [], thread.id, pi, true);
    await comments.send("那你移除掉啊", [], thread.id, pi, true);
    await first;
    expect(prompts).toEqual(["[Comment on “来源” · L1]\n\n调整标题", "[Comment on “来源” · L2]\n\n换个词", "[Comment on “参考” · L2]\n\n那你移除掉啊"]);
    expect(handoffs).toEqual([undefined, undefined, undefined]);
    expect(thread.messages.filter(m => m.role === "user").map(m => m.text)).toEqual(["调整标题", "换个词", "那你移除掉啊"]);
  } finally { comments.dispose(); }
});

it("uses half-open CRLF line spans and bounded Unicode previews, omitting unresolved locations", async () => {
  const seen: string[] = [];
  const run = docAgentRunner(async (_, request) => { seen.push(request.prompt); }, name => name);
  const prompt = " 原话\n保留 ";
  const prefix = "第一行\r\n", selected = "来源\r\n  文献\r\n";
  for (const [quote, text] of [[selected, selected], ["🌱".repeat(100), "🌱".repeat(100)], ["旧文", "已删除"]] as const) {
    await run({
      note: { path: "n.md", title: "n" }, base: prefix + text + "最后一行",
      thread: { id: "a", anchor: makeAnchor(prefix + quote, { from: prefix.length, to: prefix.length + quote.length })!, messages: [message("user", prompt)] },
      request: { prompt, signal: new AbortController().signal, images: [] }, onLive: vi.fn()
    });
  }
  expect(seen).toEqual(["[Comment on “来源 文献” · L2-L3]\n\n" + prompt, "[Comment on “" + "🌱".repeat(80) + "…” · L2]\n\n" + prompt, "[Comment on original passage “旧文”]\n\n" + prompt]);
});
