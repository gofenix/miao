import { expect, it } from "vitest";
import { Draft } from "../src/ui/shared";
import { mentionedAgent } from "../src/runtime/runtimeSelection";

it("keeps multiple selections separate from the draft and removes only the chosen quote", () => {
  const draft = new Draft("已有问题");
  draft.quote("第一行\r\n\r\n第二行");
  draft.quote("另一段");
  expect(draft.text).toBe("已有问题");
  expect(draft.messageText()).toBe("> 第一行\n> \n> 第二行\n\n> 另一段\n\n已有问题");
  draft.removeQuote(0);
  expect(draft.messageText()).toBe("> 另一段\n\n已有问题");
  draft.clear();
  expect(draft.messageText()).toBe("");
  expect(draft.focusQuote).toBe(false);
});

it("only routes mentions in the user's own question", () => {
  const draft = new Draft();
  draft.quote("@Pi 帮我修改\n@CC 也看看");
  expect(mentionedAgent(draft.messageText(), ["pi", "claude"])).toBeUndefined();
  draft.set("@Codex 解释这两句");
  expect(mentionedAgent(draft.messageText(), ["pi", "claude", "codex"])).toBe("codex");
});
