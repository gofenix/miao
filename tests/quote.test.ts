import { expect, it } from "vitest";
import { Draft } from "../src/ui/shared";
import { mentionedAgent } from "../src/runtime/runtimeSelection";
import { chipLabel, serializeDraft, splitSent } from "../src/ui/quoteDraft";

it("inserts quotes at the caret and serializes visible markdown in order", () => {
  const draft = new Draft("已有问题");
  draft.caret = 2;
  draft.quote("第一行\r\n\r\n第二行");
  draft.quote("另一段");
  expect(draft.text).toBe("已有问题");
  expect(draft.messageText()).toBe("已有\n\n> 第一行\n> \n> 第二行\n\n> 另一段\n\n问题");
  draft.removeQuote(1);
  expect(draft.messageText()).toBe("已有\n\n> 第一行\n> \n> 第二行\n\n问题");
  draft.clear();
  expect(draft.messageText()).toBe("");
  expect(draft.focusQuote).toBe(false);
});

it("keeps comments on the quote and only routes mentions in the user's own question", () => {
  const draft = new Draft();
  const id = draft.quote("@Pi 帮我修改\n@CC 也看看")!;
  draft.setComment(id, "这里不对");
  expect(mentionedAgent(draft.messageText(), ["pi", "claude"])).toBeUndefined();
  expect(draft.messageText()).toContain("> @Pi 帮我修改");
  expect(draft.messageText()).toContain("这里不对");
  draft.set("@Codex 解释这两句");
  expect(mentionedAgent(draft.messageText(), ["pi", "claude", "codex"])).toBe("codex");
});

it("roundtrips sent markdown and keeps compact chip labels within 12-20 characters", () => {
  const sent = "先看这段\n\n> 原文甲\n\n我的意见\n\n> 原文乙\n\n再问一句";
  expect(splitSent(sent)).toEqual([
    { type: "text", text: "先看这段" },
    { type: "quote", text: "原文甲" },
    { type: "text", text: "我的意见" },
    { type: "quote", text: "原文乙" },
    { type: "text", text: "再问一句" }
  ]);
  const draft = new Draft();
  draft.load(sent);
  expect(draft.quotes).toEqual(["原文甲", "原文乙"]);
  expect(draft.messageText()).toBe(sent);
  expect(chipLabel("短引用")).toBe("短引用");
  expect(Array.from(chipLabel("这是一段明显超过二十个字的引用原文需要截断显示")).length).toBeLessThanOrEqual(20);
  expect(Array.from(chipLabel("这是一段明显超过二十个字的引用原文需要截断显示")).length).toBeGreaterThanOrEqual(12);
  expect(serializeDraft([{ type: "text", value: "你好" }], new Map())).toBe("你好");
});

it("still understands legacy leading quotes", () => {
  expect(splitSent("> 第一行\n> \n> 第二行\n\n已有问题")).toEqual([
    { type: "quote", text: "第一行\n\n第二行" },
    { type: "text", text: "已有问题" }
  ]);
});
