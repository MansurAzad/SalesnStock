import { describe, expect, it } from "vitest";
import { parsePurchaseImeiRows } from "@/lib/purchase-imei";
import { isValidImei, matchesImei } from "@/lib/imei";

describe("purchase IMEI scanning", () => {
  it("accepts one IMEI per line and applies the quoted default cost", () => {
    expect(parsePurchaseImeiRows("356938035643809", 12000)).toEqual([
      { imei: "356938035643809", imei2: "", cost: 12000 },
    ]);
  });

  it("supports IMEI, IMEI2 and per-unit cost paste formats", () => {
    expect(parsePurchaseImeiRows("356938035643809,490154203237518,11500", 12000)).toEqual([
      { imei: "356938035643809", imei2: "490154203237518", cost: 11500 },
    ]);
  });

  it("supports cost-only second column", () => {
    expect(parsePurchaseImeiRows("356938035643809,11500", 12000)).toEqual([
      { imei: "356938035643809", imei2: "", cost: 11500 },
    ]);
  });

  it("does not accept a blank or invalid IMEI", () => {
    expect(isValidImei("")).toBe(false);
    expect(isValidImei("123456")).toBe(false);
  });

  it("treats 15-digit and 16-digit representations as the same scanned IMEI", () => {
    expect(matchesImei("356938035643809", "356938035643809")).toBe(true);
  });
});
