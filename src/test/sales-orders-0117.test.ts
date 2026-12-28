import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  canManageSalesOrders,
  canViewSalesOrdersPage,
  isExpiringSoon,
  isOpenSalesOrder,
  isSalesOrderReadOnly,
  lineRemaining,
  lineUnallocated,
  orderAgeingBucket,
  previewOrderTotal,
  salesOrderChallanHtml,
  salesOrderExcelRows,
  salesOrderPrintHtml,
  salesOrderWhatsAppText,
  type SalesOrderRow,
} from "@/lib/sales-orders";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, BACKUP_TABLE_SINCE } from "@/lib/admin-backup";
import mig from "../../drizzle/migrations/0117_sales_order_360.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import pageRaw from "../routes/_authenticated/sales-orders.tsx?raw";
import offlineRaw from "../lib/offline.ts?raw";

const row = (over: Partial<SalesOrderRow> = {}): SalesOrderRow => ({
  id: "o1",
  order_no: "SO-261228-abcd1234",
  status: "partially_invoiced",
  assignment_id: "a1",
  retailer_id: "r1",
  retailer_name: "Afifa Telecom",
  retailer_phone: "01700000000",
  sr_user_id: "sr1",
  sr_name: "Rakib",
  branch_id: "b1",
  branch_name: "Central Dealer House",
  brand: "TECNO",
  order_date: "2026-12-27",
  valid_until: "2027-01-03",
  age_days: 1,
  days_to_expiry: 6,
  subtotal: 44000,
  discount_pct: 0,
  discount: 0,
  total: 44000,
  remaining_value: 22000,
  note: null,
  credit: {
    credit_limit: 100000,
    balance: 39000,
    pending_orders_value: 0,
    amount: 22000,
    available: 61000,
    overdue: false,
    overdue_amount: 0,
    needs_override: false,
  },
  approved_by: "dm1",
  approved_at: "2026-12-27T10:00:00Z",
  approval_override_reason: null,
  rejection_reason: null,
  cancel_reason: null,
  created_by: "sr1",
  created_at: "2026-12-27T09:00:00Z",
  updated_at: "2026-12-27T10:00:00Z",
  qty_ordered: 4,
  qty_delivered: 2,
  qty_reserved: 2,
  lines: [
    {
      id: "l1",
      product_id: "p1",
      product_label: "TECNO Spark 20 8/128",
      qty_ordered: 4,
      unit_price: 11000,
      qty_delivered: 2,
      qty_reserved: 2,
      available_stock: 3,
    },
  ],
  allocations: [
    {
      id: "al1",
      line_id: "l1",
      inventory_item_id: "i1",
      imei: "100000000000001",
      status: "delivered",
      sale_id: "s1",
      challan_id: "ch1",
      reserved_at: "2026-12-27T10:00:00Z",
      delivered_at: "2026-12-27T11:00:00Z",
    },
    {
      id: "al2",
      line_id: "l1",
      inventory_item_id: "i2",
      imei: "100000000000002",
      status: "reserved",
      sale_id: null,
      challan_id: null,
      reserved_at: "2026-12-27T10:00:00Z",
      delivered_at: null,
    },
  ],
  challans: [
    {
      id: "ch1",
      challan_no: "CH-261227-xyz",
      sale_id: "s1",
      invoice_no: "INV-1",
      qty: 1,
      gross_value: 11000,
      net_value: 11000,
      receiver_name: "Owner",
      vehicle: null,
      issued_on: "2026-12-27",
    },
  ],
  ...over,
});

describe("sales order roles and menu", () => {
  it("manage = super/dealer admin/dealer manager; SR own; accountant read-only", () => {
    expect(canManageSalesOrders(["dealer_manager"])).toBe(true);
    expect(canManageSalesOrders(["dealer_admin"])).toBe(true);
    expect(canManageSalesOrders(["sr"])).toBe(false);
    expect(canViewSalesOrdersPage(["sr"])).toBe(true);
    expect(canViewSalesOrdersPage(["branch_manager"])).toBe(false);
    expect(canViewSalesOrdersPage(["sales"])).toBe(false);
    expect(isSalesOrderReadOnly(["accountant"])).toBe(true);
    expect(isSalesOrderReadOnly(["owner"])).toBe(true);
    expect(isSalesOrderReadOnly(["sr"])).toBe(false);
  });

  it("menu access follows the same bound, never extra_menus", () => {
    const user = (roles: string[]) => ({ roles, canWriteHq: false, menuGrants: [] });
    expect(canAccessMenu("sales-orders", user(["sr"]))).toBe(true);
    expect(canAccessMenu("sales-orders", user(["dealer_manager"]))).toBe(true);
    expect(canAccessMenu("sales-orders", user(["accountant"]))).toBe(true);
    expect(canAccessMenu("sales-orders", user(["branch_manager"]))).toBe(false);
    expect(canAccessMenu("sales-orders", user(["sales"]))).toBe(false);
    expect(menuKeyForPath("/sales-orders")).toBe("sales-orders");
  });
});

describe("sales order helpers", () => {
  it("open statuses, remaining and unallocated quantities", () => {
    expect(isOpenSalesOrder("pending_approval")).toBe(true);
    expect(isOpenSalesOrder("partially_invoiced")).toBe(true);
    expect(isOpenSalesOrder("completed")).toBe(false);
    expect(isOpenSalesOrder("expired")).toBe(false);
    const line = row().lines[0]!;
    expect(lineRemaining(line)).toBe(2);
    expect(lineUnallocated(line)).toBe(0);
    expect(lineUnallocated({ ...line, qty_reserved: 1 })).toBe(1);
  });

  it("ageing buckets and expiry warning", () => {
    expect(orderAgeingBucket(0)).toBe("0-3 days");
    expect(orderAgeingBucket(5)).toBe("4-7 days");
    expect(orderAgeingBucket(10)).toBe("8-14 days");
    expect(orderAgeingBucket(20)).toBe("15+ days");
    expect(isExpiringSoon(row({ status: "approved", days_to_expiry: 2 }))).toBe(true);
    expect(isExpiringSoon(row({ status: "approved", days_to_expiry: 5 }))).toBe(false);
    expect(isExpiringSoon(row({ status: "completed", days_to_expiry: 1 }))).toBe(false);
  });

  it("preview total applies retailer discount like the server", () => {
    expect(previewOrderTotal([{ qty: 4, unit_price: 11000 }], 0)).toEqual({
      subtotal: 44000,
      discount: 0,
      total: 44000,
    });
    expect(previewOrderTotal([{ qty: 3, unit_price: 10000 }], 2.5)).toEqual({
      subtotal: 30000,
      discount: 750,
      total: 29250,
    });
  });

  it("print order, challan, WhatsApp and Excel carry the order facts", () => {
    const r = row();
    const orderHtml = salesOrderPrintHtml(r);
    expect(orderHtml).toContain("SO-261228-abcd1234");
    expect(orderHtml).toContain("Afifa Telecom");
    expect(orderHtml).toContain("not an invoice");
    const challanHtml = salesOrderChallanHtml(r, r.challans[0]!);
    expect(challanHtml).toContain("CH-261227-xyz");
    expect(challanHtml).toContain("100000000000001");
    expect(challanHtml).not.toContain("100000000000002");
    const wa = salesOrderWhatsAppText(r);
    expect(wa).toContain("SO-261228-abcd1234");
    expect(wa).toContain("2/4");
    const excel = salesOrderExcelRows([r]);
    expect(excel[0]).toContain("Order no");
    expect(excel[1]).toContain("SO-261228-abcd1234");
    expect(excel[1]).toContain("CH-261227-xyz");
  });
});

describe("migration 0117 contract", () => {
  it("creates the five tables with reservation uniqueness", () => {
    for (const t of [
      "sales_orders",
      "sales_order_lines",
      "sales_order_challans",
      "sales_order_allocations",
      "sales_order_events",
    ]) {
      expect(mig).toContain(`CREATE TABLE IF NOT EXISTS public.${t}`);
    }
    expect(mig).toContain("uq_sales_order_alloc_reserved_item");
    expect(mig).toContain("WHERE status = 'reserved'");
  });

  it("delivery converts through the existing retailer credit RPC exactly once", () => {
    expect(mig).toContain("public.create_retailer_credit_sale(");
    expect(mig).toContain("app.sales_order_op");
    // No second ledger/policy/stock leg is written by 0117 itself.
    expect(mig).not.toContain("INSERT INTO public.retailer_ledger");
    expect(mig).not.toContain("INSERT INTO public.policy_accruals");
    expect(mig).not.toContain("UPDATE public.inventory_items SET status");
  });

  it("reserved IMEI guards block other sale/transfer paths", () => {
    expect(mig).toContain("guard_sales_order_stock");
    expect(mig).toContain("trg_guard_sales_order_sale_item");
    expect(mig).toContain("trg_guard_sales_order_transfer_item");
    expect(mig).toContain("reserved for sales order");
  });

  it("credit check counts balance, other approved orders and overdue", () => {
    expect(mig).toContain("so_credit_check");
    expect(mig).toContain("pending_orders_value");
    expect(mig).toContain("retailer_invoice_due");
    expect(mig).toContain("needs_override");
  });

  it("offline kind replays through create_sales_order idempotently", () => {
    expect(mig).toContain("'sales_order'");
    expect(mig).toContain("offline_ops_kind_check");
    expect(offlineRaw).toContain('"sales_order"');
    expect(pageRaw).toContain("enqueueSalesOrder");
  });

  it("accounting only gains information keys; backup is 108 tables / schema 117", () => {
    expect(mig).toContain("acct_subledger_totals_0117_inner");
    expect(mig).toContain("sales_order_open_count");
    expect(mig).toContain("backup tables % <> 108");
    expect(BACKUP_SCHEMA_VERSION).toBe(118);
    expect(BACKUP_TABLES).toHaveLength(114);
    for (const t of [
      "sales_orders",
      "sales_order_lines",
      "sales_order_challans",
      "sales_order_allocations",
      "sales_order_events",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(117);
      expect(mig).toContain(`'${t}'`);
    }
    // FK order: allocations after challans, events after orders.
    expect(BACKUP_TABLES.indexOf("sales_order_allocations")).toBeGreaterThan(
      BACKUP_TABLES.indexOf("sales_order_challans"),
    );
    expect(BACKUP_TABLES.indexOf("sales_order_events")).toBeGreaterThan(
      BACKUP_TABLES.indexOf("sales_orders"),
    );
  });

  it("journal registers 0117 after 0116 and Accounts page is byte-identical", () => {
    const entries = (journal as { entries: { idx: number; tag: string }[] }).entries;
    const at = entries.findIndex((e) => e.idx === 117);
    expect(entries[at]).toMatchObject({ idx: 117, tag: "0117_sales_order_360" });
    expect(entries[at - 1]).toMatchObject({ idx: 116, tag: "0116_doa_warranty_claim_360" });
    const sha = createHash("sha256").update(accountsRaw).digest("hex");
    expect(sha.startsWith("ba7e95d4")).toBe(true);
  });
});
