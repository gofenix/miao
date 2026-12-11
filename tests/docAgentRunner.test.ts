import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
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
        note: { path: "original.md", title: "Original" }, titleFile: "title.txt", anchor: { quote: "select me", target: "body" },
        resolved: { range: { from: 7, to: 16 } }, messages: [
          { attachments: [{ path: "old.png" }] },
          { attachments: [{ path: "new.png" }] }
        ]
      });
      expect((await readdir(cwd)).sort()).toEqual(["before.md", "context.json", "new.png", "old.png", "target.md", "title.txt"]);
      expect(request.images).toEqual([path.join(cwd, "new.png")]);
      expect(request.instructions).toContain("Do not fake the title with a # heading in target.md.");
      expect(request.instructions).toContain("Never mention internal scratch filenames (before.md, target.md, title.txt, context.json) or the scratch directory in your user-facing reply.");
      expect(request.instructions).toContain("Refer naturally to the note’s body and title in the user’s language.");
      await writeFile(path.join(cwd, "target.md"), base.replace("select me", "a better line"));
      observer.session("pi-session");
      observer.event({ type: "text", delta: "updated" });
    }, relative => path.join(root, path.basename(relative)));
    expect(await run({
      note: { path: "original.md", title: "Original" }, base, thread: { id: "thread", anchor,
        messages: [message("user", "old image", [old]), message("user", "@Pi edit", [image])] },
      request: { prompt: "@Pi edit", instructions: "", signal: new AbortController().signal, images: [image.path] }, onLive: vi.fn()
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
      note: { title: before },
      anchor: { target: "title", quote: "交付", prefix: "项目", suffix: "手册", offsetHint: 2 },
      resolved: { range: { from: 2, to: 4 }, status: "anchored" }
    });
    expect(request.instructions).toContain('anchor with target "title"');
    await writeFile(path.join(cwd, "title.txt"), "  项目验收手册\r\n");
    observer.event({ type: "text", delta: "标题已改" });
  }, relative => relative);
  expect(await run({
    note: { path: before + ".md", title: before }, base: body,
    thread: { id: "title", anchor: makeAnchor(before, { from: 2, to: 4 }, "title")!, messages: [message("user", "改标题")] },
    request: { prompt: "改标题", instructions: "", signal: new AbortController().signal, images: [] }, onLive: vi.fn()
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
