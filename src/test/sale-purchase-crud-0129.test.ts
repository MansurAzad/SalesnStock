import { describe, expect, it } from "vitest";
import migration from "../../drizzle/migrations/0129_sale_purchase_detail_full_crud.sql?raw";
import salesRaw from "../routes/_authenticated/sales.tsx?raw";
import purchasesRaw from "../routes/_authenticated/purchases.tsx?raw";
import receiptRaw from "../routes/_authenticated/receipt.$saleId.tsx?raw";
import purchasePrintRaw from "../routes/_authenticated/purchase-print.$purchaseId.tsx?raw";
import customerDueRaw from "../routes/_authenticated/customer-due.tsx?raw";
import retailerRaw from "../components/RetailerCreditSection.tsx?raw";
import srRaw from "../routes/_authenticated/sr-consignment.tsx?raw";
import financeRaw from "../routes/_authenticated/finance.tsx?raw";
import installmentsRaw from "../routes/_authenticated/installments.tsx?raw";
import imeiRaw from "../routes/_authenticated/imei.$imei.tsx?raw";
import {
  previewPurchaseTotals,
  previewSaleTotals,
  purchaseDetailCsvRows,
  saleDetailCsvRows,
  saleWhatsAppText,
  validatePurchaseLines,
  validateSaleLines,
  type PurchaseDetail,
  type SaleDetail,
} from "@/lib/sale-purchase-crud";

// 0129 — detailed invoice + full CRUD for every sale/purchase type.

describe("0129 migration", () => {
  it("adds detail + full-edit RPCs, Super Admin gated", () => {
    for (const fn of [
      "get_sale_detail",
      "get_purchase_detail",
      "update_sale_full",
      "update_purchase_full",
    ]) {
      expect(migration).toContain(`FUNCTION public.${fn}(`);
    }
    expect(migration).toContain("Only a Super Admin can fully edit a sale");
    expect(migration).toContain("Only a Super Admin can fully edit a purchase");
    expect(migration).toContain("audit_crud_edit('update_sale_full'");
    expect(migration).toContain("audit_crud_edit('update_purchase_full'");
  });

  it("detail covers retailer/SR/partner/kisti/collections/policy/commission", () => {
    for (const key of [
      "'retailer'",
      "'sr'",
      "'finance_case'",
      "'installments'",
      "'due_obligations'",
      "'retailer_ledger'",
      "'policy_accruals'",
      "'sr_commission'",
      "'consignment'",
      "'supplier_allocations'",
      "'purchase_order_receipts'",
    ]) {
      expect(migration).toContain(key);
    }
    // Cost masked unless HQ/Super Admin.
    expect(migration).toContain("'cost_visible', v_cost");
  });

  it("installment discount only from down payment", () => {
    expect(migration).toContain("v_total := v_subtotal - v_dp_discount;");
    expect(migration).toContain("v_paid := v_down_base - v_dp_discount;");
    expect(migration).toContain("amount = v_subtotal - v_down_base");
    expect(migration).toContain("Down-payment discount cannot exceed the down payment");
  });

  it("quantity stock reverses on delete/return, retailer routed", () => {
    expect(migration).toContain("crud0129_restore_sale_quantity");
    expect(migration).toContain("delete_sale_0129_inner");
    expect(migration).toContain("delete_purchase_0129_inner");
    expect(migration).toContain("return_sale_0129_inner");
    expect(migration).toContain("delete_retailer_credit_sale_0129_inner");
    expect(migration).toContain("some are already sold/issued");
    expect(migration).toContain("already sold/transferred/in service");
  });

  it("settled/collected safeguards give clear messages", () => {
    expect(migration).toContain("Policy/cashback money for this sale is already");
    expect(migration).toContain("SR commission for this sale is already paid");
    expect(migration).toContain("below already collected/written off");
    expect(migration).toContain("Kisti already collected is");
    expect(migration).toContain("supplier-account payments/allocations");
  });
});

describe("detail reachable from every row surface", () => {
  it("wires SaleDetailButton / PurchaseDetailButton", () => {
    expect(salesRaw).toContain("<SaleDetailButton saleId={s.id} />");
    expect(purchasesRaw).toContain("<PurchaseDetailButton purchaseId={p.id} />");
    expect(customerDueRaw).toContain("<SaleDetailButton saleId={i.sale_id} />");
    expect(retailerRaw).toContain("<SaleDetailButton saleId={sale.id} />");
    expect(srRaw).toContain("SaleDetailButton");
    expect(financeRaw).toContain("<SaleDetailButton saleId={c.sale_id} />");
    expect(installmentsRaw).toContain("<SaleDetailButton saleId={plan.sale_id} />");
    expect(imeiRaw).toContain("<SaleDetailButton saleId={sale.id} />");
    expect(imeiRaw).toContain("<PurchaseDetailButton purchaseId={purchase.purchases.id} />");
    expect(receiptRaw).toContain("<SaleDetailButton saleId={sale.id} />");
    expect(purchasePrintRaw).toContain("<PurchaseDetailButton purchaseId={p.id} />");
  });

  it("receipt/purchase print show quantity lines, not blank IMEI", () => {
    expect(receiptRaw).toContain("Button phone / accessory (IMEI ছাড়া)");
    expect(receiptRaw).toContain("pcs");
    expect(purchasePrintRaw).toContain("Button phone / accessory (IMEI ছাড়া)");
    expect(purchasePrintRaw).toContain("pcs");
  });
});

describe("totals preview + validation", () => {
  it("installment: discount never moves product price or receivable", () => {
    const a = previewSaleTotals({
      saleType: "installment",
      lines: [{ qty: 1, price: 20000 }],
      discount: 0,
      downPayment: 5000,
      downPaymentDiscount: 0,
      paid: 5000,
    });
    const b = previewSaleTotals({
      saleType: "installment",
      lines: [{ qty: 1, price: 20000 }],
      discount: 0,
      downPayment: 5000,
      downPaymentDiscount: 1000,
      paid: 4000,
    });
    expect(a.subtotal).toBe(20000);
    expect(b.subtotal).toBe(20000);
    expect(a.partnerReceivable).toBe(15000);
    expect(b.partnerReceivable).toBe(15000);
    expect(b.paid).toBe(4000);
    expect(b.total).toBe(19000);
  });

  it("cash/retailer totals and purchase totals", () => {
    expect(
      previewSaleTotals({
        saleType: "cash",
        lines: [{ qty: 5, price: 6000 }],
        discount: 500,
        downPayment: 0,
        downPaymentDiscount: 0,
        paid: 5500,
      }),
    ).toMatchObject({ subtotal: 6000, total: 5500, due: 0 });
    expect(
      previewPurchaseTotals(
        [
          { qty: 20, cost: 800 },
          { qty: 1, cost: 10000, returned: true },
        ],
        [{ amount: 10000 }, { amount: 3000 }],
      ),
    ).toEqual({ total: 26000, returned: 10000, paid: 13000, due: 3000 });
  });

  it("validates lines", () => {
    expect(validateSaleLines([])).toMatch(/at least one/);
    expect(validateSaleLines([{ item_id: "a", qty: 2, price: 10 }])).toMatch(/quantity must be 1/);
    expect(
      validateSaleLines([
        { item_id: "a", qty: 1, price: 10 },
        { item_id: "a", qty: 1, price: 10 },
      ]),
    ).toMatch(/twice/);
    expect(validatePurchaseLines([{ product_id: "p", qty: 3, cost: 100 }])).toBeNull();
  });

  it("csv/whatsapp carry qty, IMEI, due", () => {
    const sale = {
      sale: {
        id: "s1",
        invoice_no: "INV-1",
        sale_type: "cash",
        status: "completed",
        branch_id: "b",
        customer_id: null,
        retailer_id: null,
        subtotal: 6000,
        discount: 500,
        down_payment_discount: 0,
        total: 5500,
        paid: 5500,
        payment_method: "cash",
        due_date: null,
        discount_reason: null,
        created_at: "2027-01-02T00:00:00Z",
      },
      branch: { id: "b", name: "Shop" },
      customer: null,
      retailer: null,
      sr: null,
      created_by_profile: null,
      items: [
        {
          id: "i1",
          item_id: null,
          product_id: "p",
          brand: "Button",
          model: "B1",
          variant: null,
          kind: "phone",
          tracking_mode: "quantity",
          imei: null,
          imei2: null,
          item_status: null,
          qty: 5,
          price: 6000,
          unit_price: 1200,
        },
      ],
      finance_case: null,
      finance_ledger: [],
      installment_plan: null,
      installments: [],
      due_obligations: [],
      customer_collections: [],
      retailer_ledger: [],
      retailer_collections: [],
      policy_accruals: [],
      sr_commission: [],
      consignment: [],
      transactions: [],
      can_edit: true,
      cost_visible: true,
    } as SaleDetail;
    expect(saleDetailCsvRows(sale)[0]).toMatchObject({ qty: 5, product: "Button B1", due: 0 });
    expect(saleWhatsAppText(sale)).toContain("× 5");
    const purchase = {
      purchase: {
        id: "p1",
        supplier_id: "sup",
        branch_id: "b",
        supplier_invoice: "SUP-1",
        total: 16000,
        returned: 0,
        paid: 10000,
        note: null,
        due_date: null,
        created_at: "2027-01-02T00:00:00Z",
        seq_no: 7,
      },
      branch: { id: "b", name: "Shop" },
      supplier: { id: "sup", name: "Supplier A" },
      created_by_profile: null,
      items: [
        {
          id: "i1",
          item_id: null,
          product_id: "p",
          brand: "Button",
          model: "B1",
          variant: null,
          kind: "phone",
          tracking_mode: "quantity",
          imei: null,
          imei2: null,
          item_status: null,
          qty: 20,
          cost: 800,
          line_cost: 16000,
          returned: false,
        },
      ],
      payments: [],
      supplier_allocations: [],
      purchase_order_receipts: [],
      transactions: [],
      can_edit: true,
      cost_visible: true,
    } as PurchaseDetail;
    expect(purchaseDetailCsvRows(purchase)[0]).toMatchObject({
      qty: 20,
      supplier_due: 6000,
    });
  });
});
