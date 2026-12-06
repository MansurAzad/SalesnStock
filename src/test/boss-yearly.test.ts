import { describe, expect, it } from "vitest";
import {
  aggregateYearSales,
  currentYear,
  isValidYear,
  yearLabel,
  yearOptions,
  yearRange,
} from "@/lib/boss-yearly";

describe("year helpers", () => {
  it("yearRange covers the whole calendar year", () => {
    const y2026 = yearRange("2026");
    expect(y2026.start).toBe("2026-01-01");
    expect(y2026.end).toBe("2026-12-31");
    expect(y2026.startIso).toMatch(/T18:00:00/); // Dhaka day-start is 18:00Z the day before
    expect(y2026.endIso).toMatch(/T17:59:59/);
    expect(yearRange("2024").end).toBe("2024-12-31");
  });

  it("validates YYYY strictly", () => {
    expect(isValidYear("2026")).toBe(true);
    expect(isValidYear("1999")).toBe(true);
    expect(isValidYear("2026-01")).toBe(false);
    expect(isValidYear("26")).toBe(false);
    expect(isValidYear("")).toBe(false);
  });

  it("yearOptions lists newest first, back N years", () => {
    expect(yearOptions(3, "2026")).toEqual(["2026", "2025", "2024"]);
    expect(yearOptions(2, "2026")).toEqual(["2026", "2025"]);
    expect(yearOptions(6)).toHaveLength(6);
    expect(yearOptions(1)[0]).toBe(currentYear());
  });

  it("yearLabel is the year itself", () => {
    expect(yearLabel("2026")).toBe("2026");
    expect(yearLabel("2024")).toBe("2024");
  });
});

describe("aggregateYearSales", () => {
  const sale = (over: Record<string, unknown>) => ({
    id: "s1",
    total: 20000,
    paid: 20000,
    status: "completed",
    sale_type: "cash",
    created_at: "2026-12-05T10:00:00.000Z",
    sale_items: [],
    ...over,
  });

  it("splits cash / partner / kisti and excludes returned sales", () => {
    const sales = [
      sale({ id: "cash", total: 20000, paid: 20000 }),
      sale({ id: "partner", total: 15490, paid: 5000, sale_items: [] }),
      sale({ id: "kisti", total: 23999, paid: 6513, sale_type: "installment" }),
      sale({ id: "gone", total: 80000, paid: 80000, status: "returned" }),
    ];
    const agg = aggregateYearSales(sales, new Set(["partner"]));
    expect(agg.total).toBe(59489);
    expect(agg.paid).toBe(31513);
    expect(agg.receivable).toBe(27976);
    expect(agg.count).toBe(3);
    expect(agg.cash).toBe(20000);
    expect(agg.partner).toBe(15490);
    expect(agg.kisti).toBe(23999);
  });

  it("buckets by Dhaka month, not UTC month", () => {
    const sales = [
      // 23:00 Dhaka on 5 Dec — still December in Dhaka.
      sale({ id: "dec", created_at: "2026-12-05T17:00:00.000Z", total: 10000, paid: 10000 }),
      // 01:30 Dhaka on 1 Jan, although 19:30 UTC on 31 Dec.
      sale({ id: "jan", created_at: "2026-12-31T19:30:00.000Z", total: 5000, paid: 5000 }),
      // February, same year.
      sale({ id: "feb", created_at: "2026-02-10T10:00:00.000Z", total: 7000, paid: 7000 }),
    ];
    const agg = aggregateYearSales(sales, new Set());
    expect(agg.byMonth).toEqual([
      { month: "2026-02", total: 7000, count: 1 },
      { month: "2026-12", total: 10000, count: 1 },
      { month: "2027-01", total: 5000, count: 1 },
    ]);
  });

  it("an empty year is honest zeros, never a blank", () => {
    const agg = aggregateYearSales([], new Set());
    expect(agg).toEqual({
      total: 0,
      paid: 0,
      receivable: 0,
      cash: 0,
      partner: 0,
      kisti: 0,
      cogs: 0,
      count: 0,
      phones: 0,
      byMonth: [],
    });
  });
});
