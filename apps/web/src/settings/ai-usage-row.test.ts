// AI is bring-your-own-key only. A "0 / 2,000,000" AI tokens row on Pro and Business without a key would
// read as AI the plan includes, so the row follows the key.
import { describe, it, expect } from "vitest";
import { aiUsageRow } from "./ai-usage-row";

describe("the AI usage row", () => {
  it("a key is registered → the recorded usage", () => expect(aiUsageRow({ entitled: true, configured: true })).toBe("usage"));
  it("the plan has AI, no key → point to the AI settings", () => expect(aiUsageRow({ entitled: true, configured: false })).toBe("needsKey"));
  it("the plan has no AI → no row", () => expect(aiUsageRow({ entitled: false, configured: false })).toBe("hidden"));
  it("not answered yet → the usage, without a ceiling", () => expect(aiUsageRow(undefined)).toBe("usage"));
});
