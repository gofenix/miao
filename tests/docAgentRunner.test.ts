import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { makeAnchor } from "../src/core/anchorEngine";
import { docAgentRunner } from "../src/core/docAgentRunner";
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
      const context = JSON.parse(await readFile(path.join(cwd, "context.json"), "utf8"));
      expect(context).toMatchObject({
        note: { path: "original.md", title: "Original" }, anchor: { quote: "select me" },
        resolved: { range: { from: 7, to: 16 } }, messages: [
          { attachments: [{ path: "old.png" }] },
          { attachments: [{ path: "new.png" }] }
        ]
      });
      expect((await readdir(cwd)).sort()).toEqual(["before.md", "context.json", "new.png", "old.png", "target.md"]);
      expect(request.images).toEqual([path.join(cwd, "new.png")]);
      expect(request.instructions).toContain("edit target.md only");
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
