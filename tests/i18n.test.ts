import { afterEach, expect, it } from "vitest";
import { getLanguage, setLanguage, tr } from "../src/i18n";

afterEach(() => setLanguage("zh"));

it.each(["zh", "zh-CN", "zh-TW", "zh_Hant", "ZH-hk"])("uses Chinese for %s", locale => {
  setLanguage(locale);
  expect(tr("评论", "Comment")).toBe("评论");
});

it.each(["en", "en-GB", "de", "ja", "", "zho"])("uses English for %s", locale => {
  setLanguage(locale);
  expect(tr("评论", "Comment")).toBe("Comment");
});

it("remembers the locale given to setLanguage", () => {
  setLanguage("zh-TW");
  expect(getLanguage()).toBe("zh-TW");
});
