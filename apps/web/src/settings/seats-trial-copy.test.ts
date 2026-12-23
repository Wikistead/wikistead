// The trial seat note (`billing.seatsChangeTrialNote`, shared by the invite top-up panel and the billing
// seat form) explains that nothing is charged today, billing starts at trial end, and at that day's count.
import { describe, it, expect } from "vitest";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

describe("the trial seat note explains when billing starts", () => {
  it("the English copy covers all three points", () => {
    const note = en.billing.seatsChangeTrialNote;
    expect(note).toMatch(/no charge today|nothing is billed/i);
    expect(note).toMatch(/trial/i);
    expect(note).toMatch(/\bends\b/i);
    expect(note).toMatch(/seat count in effect/i);
  });

  it("the Japanese copy covers all three points", () => {
    const note = ja.billing.seatsChangeTrialNote;
    expect(note).toContain("本日の請求はありません");
    expect(note).toContain("トライアル終了時");
    expect(note).toContain("その時点の席数");
  });
});
