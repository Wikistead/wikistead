import { describe, it, expect } from "vitest";
import { PRESETS } from "./DateRangePicker";

// The analytics presets, with `now` injected so each case states its expected range.
const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const preset = (key: string) => PRESETS.find((p) => p.key === key)!;

describe("the analytics presets", () => {
  it("counts inclusively at both ends", () => {

    // Seven days ending today starts six days back: `day >= from AND day <= to` includes both ends.
    expect(preset("7d").range(at("2026-08-06"))).toEqual({ from: "2026-07-31", to: "2026-08-06" });
    expect(preset("30d").range(at("2026-08-06"))).toEqual({ from: "2026-07-08", to: "2026-08-06" });
  });

  it("this month starts at the first, whatever day it is", () => {
    expect(preset("month").range(at("2026-08-06"))).toEqual({ from: "2026-08-01", to: "2026-08-06" });
    // Including on the first itself, where from and to are the same day.
    expect(preset("month").range(at("2026-08-01"))).toEqual({ from: "2026-08-01", to: "2026-08-01" });
  });

  it("crosses a month and a year boundary without arriving in the wrong one", () => {
    expect(preset("7d").range(at("2026-03-03"))).toEqual({ from: "2026-02-25", to: "2026-03-03" });
    expect(preset("7d").range(at("2026-01-03"))).toEqual({ from: "2025-12-28", to: "2026-01-03" });
    // A leap February, where a naive "subtract a month" lands on a day that does not exist.
    expect(preset("30d").range(at("2028-03-05"))).toEqual({ from: "2028-02-05", to: "2028-03-05" });
  });

  it("reads the clock in UTC, so the range matches the day buckets the chart draws", () => {
    // 2026-08-06 22:00 UTC is already the 7th in Tokyo, but the window must still end on the 6th, the
    // server's bucket.
    expect(preset("7d").range(Date.parse("2026-08-06T22:00:00Z")).to).toBe("2026-08-06");
    expect(preset("7d").range(Date.parse("2026-08-06T00:30:00Z")).to).toBe("2026-08-06");
  });
});
