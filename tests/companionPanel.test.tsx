/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { Companion } from "../src/core/companion";
import { FollowMenu } from "../src/ui/companion";

it("keeps controls in the conversation menu and starts without a confirmation card", () => {
  const host = document.createElement("div");
  const run = vi.fn(), save = vi.fn();
  const board = new Companion({ run, save, stamp: () => "one", report: vi.fn() });
  board.start();
  const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name)!;
  const origin = { kind:"comment", target:"t" } as const;
  const show = () => render(<FollowMenu board={board} jump={vi.fn()}/>,host);
  act(show);
  expect(host.textContent).toBe("");
  act(() => {
    board.follow(origin,"末班船.md",{agent:"pi",model:"m",thinking:""},
      {follow:"start",text:"检查时间线"},"ask");
    show();
  });
  expect(host.textContent).not.toContain("确认跟进");
  expect(host.querySelector("details")?.open).toBe(false);
  expect(host.textContent).toContain("末班船.md");
  const watch = board.data.watches[0]!;
  expect(watch.origin).toEqual(origin);
  expect(run).not.toHaveBeenCalled();
  act(() => {button("暂停").click();show();});
  expect(watch.paused).toBe(true);
  act(() => {button("继续跟进").click();show();});
  expect(watch.paused).toBe(false);
  act(() => button("停止跟进").click());
  expect(board.data.watches).toHaveLength(0);
  act(() => render(null,host));
  board.dispose();
});
