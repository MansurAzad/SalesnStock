import { describe, expect, it } from "vitest";
import { nextServiceStatuses, parseWarrantyMonths } from "@/lib/service-workflow";

describe("service workflow rules", () => {
  it("only exposes valid next statuses and makes closed cases terminal", () => {
    expect(nextServiceStatuses("received")).toEqual(["received", "diagnosing", "cancelled"]);
    expect(nextServiceStatuses("ready")).toEqual(["ready", "repairing", "handed_over"]);
    expect(nextServiceStatuses("handed_over")).toEqual([]);
    expect(nextServiceStatuses("unknown")).toEqual([]);
  });

  it("accepts only whole warranty months from 0 to 120", () => {
    expect(parseWarrantyMonths("0")).toBe(0);
    expect(parseWarrantyMonths("24")).toBe(24);
    expect(parseWarrantyMonths("১২")).toBe(12);
    expect(parseWarrantyMonths("1.5")).toBeNull();
    expect(parseWarrantyMonths("-1")).toBeNull();
    expect(parseWarrantyMonths("121")).toBeNull();
    expect(parseWarrantyMonths("invalid")).toBeNull();
  });
});
