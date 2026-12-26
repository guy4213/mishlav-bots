import { isWithinBusinessHours } from "@mishlav/shared";
import { describe, expect, it } from "vitest";
import { applyHours, fileHours } from "../src/business-hours";
import { testConfig } from "./helpers";

describe("the business hours on the shared settings (Guy, 27.12)", () => {
  it("the dialer's check obeys the change at once; null fields keep the file's; bad values ignored", () => {
    const bh = testConfig().settings.business_hours;
    const file = fileHours(bh);
    // Sunday 27.12.2026, 17:30 Israel time (15:30Z): closed by the file (until 17:00)
    const at = new Date("2026-12-27T15:30:00Z");
    expect(isWithinBusinessHours(at, bh)).toBe(false);
    applyHours(bh, file, { biz_open: null, biz_close: "18:00", biz_days: null });
    expect(isWithinBusinessHours(at, bh)).toBe(true);
    expect([bh.open, bh.days]).toEqual([file.open, file.days]);
    // Friday opened
    const friday = new Date("2027-01-01T08:00:00Z");
    expect(isWithinBusinessHours(friday, bh)).toBe(false);
    applyHours(bh, file, { biz_days: "sun,mon,tue,wed,thu,fri" });
    expect(isWithinBusinessHours(friday, bh)).toBe(true);
    // back, and garbage ignored
    applyHours(bh, file, { biz_open: "25:00", biz_close: null, biz_days: "xyz" });
    expect([bh.open, bh.close, bh.days]).toEqual([file.open, file.close, file.days]);
    expect(isWithinBusinessHours(at, bh)).toBe(false);
  });
});
