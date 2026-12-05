import { describe, expect, it } from "vitest";
import { findBlockingImeiRow } from "@/lib/imei";

/**
 * L-8 (0055): a 'damaged' inventory row frees its IMEI for re-purchase,
 * exactly like a 'returned' row (0048). The server reuses the row instead
 * of inserting a second one (the imei UNIQUE constraint would refuse it),
 * and the client pre-checks in purchases.tsx / PurchaseOrders.tsx share
 * this one rule through findBlockingImeiRow.
 */
describe("findBlockingImeiRow — damaged re-purchase (L-8 / 0055)", () => {
  const imei = "356938035643809";

  it("a 'damaged' row frees its IMEI for re-purchase", () =>
    expect(findBlockingImeiRow([{ imei, status: "damaged" }], imei)).toBeNull());

  it("a 'returned' row still frees its IMEI (0048, no regression)", () =>
    expect(findBlockingImeiRow([{ imei, status: "returned" }], imei)).toBeNull());

  it("sold and in_transit rows still block", () => {
    for (const status of ["sold", "in_transit"]) {
      expect(findBlockingImeiRow([{ imei, status }], imei)).not.toBeNull();
    }
  });

  it("an in_stock row still blocks", () =>
    expect(findBlockingImeiRow([{ imei, status: "in_stock" }], imei)).toEqual({
      imei,
      status: "in_stock",
    }));

  it("a 'damaged' row does not hide a live row with the same IMEI", () =>
    expect(
      findBlockingImeiRow(
        [
          { imei, status: "damaged" },
          { imei, status: "in_stock" },
        ],
        imei,
      ),
    ).toEqual({ imei, status: "in_stock" }));

  it("a 'returned' row does not hide a 'damaged' row's live sibling either", () =>
    expect(
      findBlockingImeiRow(
        [
          { imei, status: "returned" },
          { imei, status: "damaged" },
          { imei, status: "sold" },
        ],
        imei,
      ),
    ).toEqual({ imei, status: "sold" }));

  it("damaged + returned only: the IMEI is free", () =>
    expect(
      findBlockingImeiRow(
        [
          { imei, status: "returned" },
          { imei, status: "damaged" },
        ],
        imei,
      ),
    ).toBeNull());

  it("matches a 16-digit scan against a damaged stored IMEI (frees it)", () =>
    expect(findBlockingImeiRow([{ imei, status: "damaged" }], "3569380356438095")).toBeNull());

  it("a row with a missing or unknown status still blocks (fail-closed)", () => {
    expect(findBlockingImeiRow([{ imei, status: null }], imei)).not.toBeNull();
    expect(findBlockingImeiRow([{ imei, status: undefined }], imei)).not.toBeNull();
    expect(findBlockingImeiRow([{ imei, status: "mystery" }], imei)).not.toBeNull();
  });
});
