/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { Companion } from "../src/core/companion";
import { CompanionPanel, FollowMenu } from "../src/ui/companion";

it("keeps controls in the companion panel and starts without a confirmation card", () => {
  const host = document.createElement("div");
  const run = vi.fn(), save = vi.fn();
  const board = new Companion({ run, save, stamp: () => "one", report: vi.fn() });
  board.start();
  const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name)!;
  const origin = { kind:"comment", target:"t" } as const;
  const show = () => render(<CompanionPanel board={board} jump={vi.fn()}/>,host);
  act(show);
  expect(host.textContent).toContain("我在这儿");
  act(() => {
    board.follow(origin,"末班船.md",{agent:"pi",model:"m",thinking:"high"},
      {follow:"start",text:"看看时间线有没有对上"},"ask");
    show();
  });
  expect(host.textContent).not.toContain("确认跟进");
  expect(host.textContent).toContain("《末班船》");
  expect(host.textContent).toContain("改动后留意");
  expect(host.textContent).not.toContain("本机结果");
  expect(host.textContent).not.toContain("当前工具");
  const watch = board.data.watches[0]!;
  expect(watch.origin).toEqual(origin);
  expect(run).not.toHaveBeenCalled();
  act(() => { host.querySelector("details")!.open = true; show(); });
  act(() => { host.querySelectorAll("details")[1]!.open = true; show(); });
  act(() => { button("先暂停").click(); show(); });
  expect(watch.paused).toBe(true);
  act(() => { button("继续留意").click(); show(); });
  expect(watch.paused).toBe(false);
  act(() => button("停止留意").click());
  expect(board.data.watches).toHaveLength(0);
  act(() => render(null,host));
  board.dispose();
});

it("renders unread follow-up results with confirm and cancel", () => {
  const host = document.createElement("div");
  const board = new Companion({ run: vi.fn(), save: vi.fn(), stamp: () => "one", report: vi.fn() });
  board.start();
  const watch = board.create({
    paths: ["计划.md"], question: "看看计划有没有过期",
    runtime: { agent: "pi", model: "", thinking: "" },
    trigger: "change", days: 3, limit: 3
  });
  board.add({ kind: "watch", target: watch.id, path: "计划.md", title: watch.question }, "截止日期改到周五。");
  const jump = vi.fn();
  act(() => render(<FollowMenu board={board} jump={jump} openFile={vi.fn()} />, host));
  expect(host.textContent).toContain("正在留意");
  expect(host.textContent).toContain("截止日期改到周五。");
  const remove = [...host.querySelectorAll("button")].find(b => b.textContent === "删除记录")!;
  act(() => remove.click());
  expect([...host.querySelectorAll("button")].map(b => b.textContent)).toEqual(expect.arrayContaining(["确认删除", "取消"]));
  act(() => [...host.querySelectorAll("button")].find(b => b.textContent === "取消")!.click());
  expect(board.data.watches).toHaveLength(1);
  act(() => render(null, host));
  board.dispose();
});
