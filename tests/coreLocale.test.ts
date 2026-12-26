import { afterEach, expect, it } from "vitest";
import { setLanguage } from "../src/i18n";
import { documentAnchor, makeAnchor } from "../src/core/anchorEngine";
import { anchorHeading } from "../src/core/comments";
import { promptWithHandoff } from "../src/core/handoff";
import { titleRenamePath } from "../src/core/noteTitle";
import { incompleteAgentResult } from "../src/core/types";
import { parsePiEvent } from "../src/runtime/piProtocol";

afterEach(() => setLanguage("zh"));

it.each([
  ["en", "Entire note", "The title changed again."],
  ["zh", "全文", "笔记标题后来又改过"]
])("localizes %s labels and errors while preserving note text and agent metadata", (locale, heading, error) => {
  setLanguage(locale);
  expect(anchorHeading(documentAnchor())).toBe(heading);
  const quote = "全文";
  expect(anchorHeading(makeAnchor(quote, { from: 0, to: quote.length })!)).toBe(quote);
  expect(() => titleRenamePath("新.md", "旧", "Next")).toThrow(error);
  expect(titleRenamePath("Notes/旧.md", "旧", "新")).toBe("Notes/新.md");
  const prompt = "  只改这里\n  tighten this\n";
  expect(promptWithHandoff({ prompt, handoff: "昨日" })).toBe(
    "[Conversation history]\n昨日\n[History tool] miao_conversation_history\n\n[Current request]\n" + prompt
  );
});

it.each(["zh", "en"])("rejects incomplete %s output even after a language switch", locale => {
  setLanguage(locale);
  const [event] = parsePiEvent({ type: "turn_end", message: { stopReason: "length" } });
  if (event?.type !== "error") throw new Error("Missing length error");
  setLanguage(locale === "en" ? "zh" : "en");
  expect(incompleteAgentResult("done", event.message)).toBe(true);
  expect(incompleteAgentResult("done", "")).toBe(false);
});
