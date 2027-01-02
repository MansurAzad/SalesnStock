import { describe, expect, it } from "vitest";
import salesRaw from "../routes/_authenticated/sales.tsx?raw";
import purchasesRaw from "../routes/_authenticated/purchases.tsx?raw";
import detailRaw from "../components/SalePurchaseDetail.tsx?raw";
import { lineTotalFromUnitPrice, unitPriceFromLineTotal } from "@/lib/sale-purchase-crud";

// Owner complaint 2027-01-02: Edit/Delete form must open with the
// complete original entry — every line, stock, unit price, totals.
describe("full edit form discoverability + completeness", () => {
  it("sales and purchase rows have direct Edit and Delete for Super Admin", () => {
    expect(salesRaw).toContain('<SaleDetailButton saleId={s.id} mode="edit" />');
    expect(salesRaw).toContain('<SaleDetailButton saleId={s.id} mode="delete" />');
    expect(purchasesRaw).toContain('<PurchaseDetailButton purchaseId={p.id} mode="edit" />');
    expect(purchasesRaw).toContain('<PurchaseDetailButton purchaseId={p.id} mode="delete" />');
    expect(salesRaw).toContain("sticky right-0");
    expect(purchasesRaw).toContain("sticky right-0");
  });

  it("edit opens directly in edit mode, delete opens the delete box", () => {
    expect(detailRaw).toContain('initialMode === "edit"');
    expect(detailRaw).toContain('defaultOpen={initialMode === "delete"}');
    expect(detailRaw).toContain("startEdit(data)");
  });

  it("line editor shows stock, unit price, qty and line total", () => {
    expect(detailRaw).toContain("Stock now");
    expect(detailRaw).toContain("Line total");
    expect(detailRaw).toContain("Items total");
    expect(detailRaw).toContain("accessory_stock");
    expect(detailRaw).toContain("Original entry");
  });

  it("unit price round-trips to the RPC line amount", () => {
    // 5 pcs button phones, line total 6000 -> unit 1200 -> back to 6000.
    expect(unitPriceFromLineTotal(6000, 5)).toBe(1200);
    expect(lineTotalFromUnitPrice(1200, 5)).toBe(6000);
    // Editing qty 5 -> 7 at unit 1200 makes the line 8400.
    expect(lineTotalFromUnitPrice(1200, 7)).toBe(8400);
    expect(unitPriceFromLineTotal(20000, 1)).toBe(20000);
  });
});
