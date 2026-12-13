import { describe, expect, it } from "vitest";
import { dueCatchupDates, markerDecision, nightlySendDue, shiftDate } from "@/lib/nightly-catchup";

// Dhaka = UTC+6. 2026-12-13 11:00 Dhaka = 05:00 UTC.
const morning = new Date(Date.UTC(2026, 11, 13, 5, 0));

describe("dueCatchupDates", () => {
  it("next morning: yesterday due, today not yet, capped at 3 days back", () => {
    expect(dueCatchupDates(morning, "22:00")).toEqual(["2026-12-10", "2026-12-11", "2026-12-12"]);
    expect(dueCatchupDates(morning, "23:00")).toEqual(["2026-12-10", "2026-12-11", "2026-12-12"]);
  });

  it("same night after the slot: today is due too", () => {
    const late = new Date(Date.UTC(2026, 11, 12, 17, 30)); // 23:30 Dhaka 12th
    expect(dueCatchupDates(late, "22:00")).toContain("2026-12-12");
    expect(dueCatchupDates(late, "23:00")).toContain("2026-12-12");
  });

  it("before the slot today is not due; malformed time yields nothing", () => {
    const evening = new Date(Date.UTC(2026, 11, 12, 15, 0)); // 21:00 Dhaka
    expect(dueCatchupDates(evening, "22:00")).not.toContain("2026-12-12");
    expect(dueCatchupDates(evening, "bogus")).toEqual([]);
  });
});

describe("nightlySendDue (cron late-fire fix)", () => {
  it("22:47 Dhaka cron fire for a 22:00 slot is due, not skipped", () => {
    expect(nightlySendDue(new Date(Date.UTC(2026, 11, 12, 16, 47)), "22:00")).toBe(true);
  });
  it("exactly on time is due; before the slot is not", () => {
    expect(nightlySendDue(new Date(Date.UTC(2026, 11, 12, 16, 0)), "22:00")).toBe(true);
    expect(nightlySendDue(new Date(Date.UTC(2026, 11, 12, 15, 59)), "22:00")).toBe(false);
  });
});

describe("markerDecision", () => {
  const now = new Date(Date.UTC(2026, 11, 13, 5, 0));
  it("no row claims; sent skips; failed reclaims", () => {
    expect(markerDecision(null, now)).toBe("claim");
    expect(markerDecision({ status: "sent", updated_at: now.toISOString() }, now)).toBe("skip");
    expect(markerDecision({ status: "failed", updated_at: now.toISOString() }, now)).toBe(
      "reclaim",
    );
  });
  it("fresh claim skips (another phone working), stale claim reclaims", () => {
    const fresh = new Date(now.getTime() - 5 * 60_000).toISOString();
    const stale = new Date(now.getTime() - 31 * 60_000).toISOString();
    expect(markerDecision({ status: "claimed", updated_at: fresh }, now)).toBe("skip");
    expect(markerDecision({ status: "claimed", updated_at: stale }, now)).toBe("reclaim");
  });
});

describe("shiftDate", () => {
  it("crosses month and year boundaries", () => {
    expect(shiftDate("2026-01-01", -1)).toBe("2025-12-31");
    expect(shiftDate("2026-12-31", 1)).toBe("2027-01-01");
  });
});
