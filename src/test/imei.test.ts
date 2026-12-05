import { describe, expect, it } from "vitest";
import { extractImei, findBlockingImeiRow, isValidImei } from "@/lib/imei";

describe("IMEI", () => {
  it("accepts a Luhn-valid 15-digit IMEI", () => expect(isValidImei("356938035643809")).toBe(true));
  it("rejects a wrong check digit", () => expect(isValidImei("356938035643808")).toBe(false));
  it("rejects 14 digits", () => expect(isValidImei("35693803564380")).toBe(false));
  it("extracts IMEI from labelled scan text", () =>
    expect(extractImei("IMEI1: 356938035643809")).toBe("356938035643809"));
  it("returns null when no valid IMEI", () => expect(extractImei("ABC123")).toBeNull());
});

describe("findBlockingImeiRow (0048 re-purchase rule)", () => {
  const imei = "356938035643809";
  it("a 'returned' row frees its IMEI for re-purchase", () =>
    expect(findBlockingImeiRow([{ imei, status: "returned" }], imei)).toBeNull());
  it("an in_stock row blocks", () =>
    expect(findBlockingImeiRow([{ imei, status: "in_stock" }], imei)).toEqual({
      imei,
      status: "in_stock",
    }));
  it("a 'damaged' row frees its IMEI for re-purchase (0055, like 'returned')", () =>
    expect(findBlockingImeiRow([{ imei, status: "damaged" }], imei)).toBeNull());
  it("sold and in_transit rows block", () => {
    for (const status of ["sold", "in_transit"]) {
      expect(findBlockingImeiRow([{ imei, status }], imei)).not.toBeNull();
    }
  });
  it("a row with a missing or unknown status blocks (fail-closed)", () => {
    expect(findBlockingImeiRow([{ imei, status: null }], imei)).not.toBeNull();
    expect(findBlockingImeiRow([{ imei, status: undefined }], imei)).not.toBeNull();
    expect(findBlockingImeiRow([{ imei, status: "mystery" }], imei)).not.toBeNull();
  });
  it("returns null when no row carries the IMEI", () =>
    expect(
      findBlockingImeiRow([{ imei: "490154203237518", status: "in_stock" }], imei),
    ).toBeNull());
  it("matches a 16-digit scan against the stored 15-digit IMEI", () =>
    expect(findBlockingImeiRow([{ imei, status: "in_stock" }], "3569380356438095")).not.toBeNull());
  it("a 'returned' row does not hide a live row with the same IMEI", () =>
    expect(
      findBlockingImeiRow(
        [
          { imei, status: "returned" },
          { imei, status: "in_stock" },
        ],
        imei,
      ),
    ).toEqual({ imei, status: "in_stock" }));
});
