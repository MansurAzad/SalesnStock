import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, BACKUP_TABLE_SINCE } from "@/lib/admin-backup";
import {
  canManageConsignment,
  canViewConsignmentPage,
  consignmentExcelRows,
  consignmentPrintHtml,
  consignmentWhatsAppText,
  isConsignmentReadOnly,
  normalizeSummary,
  summaryBalances,
  summaryRows,
} from "@/lib/sr-consignment";
import { shapeDealerNightlySection, dealerSummaryLines } from "@/lib/nightly-dealer";
import migRaw from "../../drizzle/migrations/0127_sr_consignment_360.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import pageRaw from "../routes/_authenticated/sr-consignment.tsx?raw";
import offlineRaw from "../lib/offline.ts?raw";

const summary = normalizeSummary({
  issued_qty: 8,
  issued_value: 37500,
  sold_qty: 3,
  sold_value: 12600,
  sold_gross_value: 12600,
  discount: 0,
  received_from_retailer: 5000,
  returned_qty: 4,
  returned_value: 12900,
  in_hand_qty: 0,
  in_hand_value: 0,
  shortage_qty: 1,
  shortage_value: 12000,
  damaged_qty: 0,
  damaged_value: 0,
  deposited_total: 5000,
  deposited_by_method: { cash: 5000 },
  cash_deposited: 5000,
  cheque_pending: 0,
  retailer_due_remaining: 7600,
  consignment_unpaid: 7600,
  cash_with_sr: 0,
  open_liability_qty: 1,
  open_liability_amount: 12000,
  ageing: { days_0_3_qty: 0, days_4_7_qty: 0, days_8_plus_qty: 0, days_8_plus_value: 0 },
});

describe("SR consignment complete account (quantity + taka)", () => {
  it("shows every category with quantity and taka", () => {
    const rows = summaryRows(summary);
    const labels = rows.map((r) => r.label);
    for (const label of [
      "Goods given to SR",
      "Goods sold",
      "Discount given",
      "Goods returned to house",
      "Returned goods + money deposited together",
      "Money deposited",
      "Deposited by cash",
      "Retailer due remaining",
      "Still in SR hand",
      "Shortage",
    ]) {
      expect(labels).toContain(label);
    }
    expect(rows.find((r) => r.label === "Goods given to SR")).toEqual({
      label: "Goods given to SR",
      qty: 8,
      value: 37500,
    });
    expect(rows.find((r) => r.label === "Returned goods + money deposited together")?.value).toBe(
      17900,
    );
  });

  it("reconciliation equations balance", () => {
    expect(summaryBalances(summary)).toEqual({ qtyOk: true, moneyOk: true });
    // issued 8 = sold 3 + returned 4 + in hand 0 + shortage 1
    expect(summary.issued_qty).toBe(
      summary.sold_qty + summary.returned_qty + summary.in_hand_qty + summary.shortage_qty,
    );
    // sold 12600 = deposited 5000 + retailer due 7600
    expect(summary.sold_value).toBe(summary.deposited_total + summary.retailer_due_remaining);
  });

  it("WhatsApp, print and Excel carry the same totals", () => {
    const fmt = (n: number) => `Tk${n}`;
    const wa = consignmentWhatsAppText("Summary", summary, fmt);
    expect(wa).toContain("Goods given to SR: 8 pcs, Tk37500");
    expect(wa).toContain("Retailer due remaining: Tk7600");
    const html = consignmentPrintHtml("Challan", summary, fmt, ["IMEI001"]);
    expect(html).toContain("Quantity");
    expect(html).toContain("Taka value");
    expect(html).toContain("IMEI001");
    const rows = consignmentExcelRows("Summary", summary);
    expect(rows[1]).toEqual(["Category", "Quantity", "Taka value"]);
    expect(rows).toContainEqual(["Goods sold", 3, 12600]);
  });
});

describe("roles and menu", () => {
  const user = (roles: string[]) => ({ roles, canWriteHq: false, menuGrants: [] });
  it("dealer approvers manage, SR own, owner/accountant/auditor read", () => {
    expect(canManageConsignment(["dealer_manager"])).toBe(true);
    expect(canManageConsignment(["sr"])).toBe(false);
    expect(canViewConsignmentPage(["owner"])).toBe(true);
    expect(isConsignmentReadOnly(["owner"])).toBe(true);
    expect(isConsignmentReadOnly(["sr"])).toBe(false);
    expect(canAccessMenu("sr-consignment", user(["owner"]))).toBe(true);
    expect(canAccessMenu("sr-consignment", user(["sr"]))).toBe(true);
    expect(canAccessMenu("sr-consignment", user(["branch_manager"]))).toBe(false);
    expect(canAccessMenu("sr-consignment", user(["sales"]))).toBe(false);
    expect(menuKeyForPath("/sr-consignment")).toBe("sr-consignment");
  });
});

describe("migration 0127", () => {
  it("custody stock, existing sale/collection reuse, offline kind", () => {
    expect(migRaw).toContain("'with_sr'");
    expect(migRaw).toContain("create_retailer_credit_sale");
    expect(migRaw).toContain("record_retailer_collection");
    expect(migRaw).toContain("sr_consignment_sale");
    expect(migRaw).toContain("guard_sr_consignment_stock");
    expect(migRaw).toContain("consignment_summary");
    expect(migRaw).toContain("returned goods + money deposited together".split(" ")[0]);
    expect(offlineRaw).toContain('"sr_consignment_sale"');
    expect(pageRaw).toContain("Complete account — quantity and taka");
  });

  it("journal, backup tables and schema version", () => {
    const tags = journal.entries.map((e) => e.tag);
    expect(tags).toContain("0127_sr_consignment_360");
    expect(BACKUP_SCHEMA_VERSION).toBe(127);
    for (const t of [
      "sr_consignment_issues",
      "sr_consignment_lines",
      "sr_consignment_sales",
      "sr_consignment_settlements",
      "sr_consignment_deposits",
      "sr_liabilities",
      "sr_consignment_events",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(127);
      expect(migRaw).toContain(`'${t}'`);
    }
  });

  it("Accounts/Daily Cash page is byte-identical", () => {
    const hash = createHash("sha256").update(accountsRaw).digest("hex");
    expect(hash.startsWith("ba7e95d4")).toBe(true);
  });
});

describe("nightly dealer section includes consignment", () => {
  it("shapes quantity + taka and Bangla lines", () => {
    const section = shapeDealerNightlySection({
      date: "2027-01-02",
      retailers: [],
      assignments: [],
      ledger: [],
      creditSales: [],
      collections: [],
      collectionAllocations: [],
      writeOffs: [],
      writeOffAllocations: [],
      suppliers: [],
      purchases: [],
      supplierEntries: [],
      supplierAllocations: [],
      legacyPayments: [],
      commissionAccruals: [],
      commissionPayouts: [],
      collectionTargets: [],
      policyAccruals: [],
      policySettlements: [],
      policyClaims: [],
      consignmentLines: [
        {
          sr_user_id: "sr1",
          qty_issued: 3,
          qty_sold: 1,
          qty_returned: 1,
          qty_shortage: 0,
          qty_damaged: 0,
          unit_price: 12000,
          sold_value: 12000,
          status: "partial",
          issued_on: "2027-01-01",
        },
      ],
      consignmentSales: [{ total: 12000, discount: 0, received_now: 5000, status: "active" }],
      consignmentDeposits: [
        { amount: 5000, method: "cash", status: "active", deposited_on: "2027-01-02" },
      ],
      srLiabilities: [],
      srName: () => "SR One",
    });
    expect(section.consignment.issuedQty).toBe(3);
    expect(section.consignment.issuedValue).toBe(36000);
    expect(section.consignment.inHandQty).toBe(1);
    expect(section.consignment.retailerDueRemaining).toBe(7000);
    const lines = dealerSummaryLines(section, "safe");
    expect(lines.some((l) => l.label.includes("SR-কে দেওয়া মাল"))).toBe(true);
  });
});

describe("commission chart + payout timing + shortage owner decision", () => {
  it("chart is percent or fixed per piece with explicit base and snapshot", () => {
    expect(migRaw).toContain("sr_commission_chart");
    expect(migRaw).toContain("'percent', 'fixed'");
    expect(migRaw).toContain("'collected', 'sale_price'");
    expect(migRaw).toContain("consignment_accrue_commission");
    expect(migRaw).toContain("commission_amount");
    // No second ledger: chart accrues into existing accruals and
    // collection accrual is adjusted against double counting.
    expect(migRaw).toContain("consignment_adjust_collection_accrual");
    expect(pageRaw).toContain("Calculated / pending (to be given)");
    expect(pageRaw).toContain("Actually paid / received");
    expect(pageRaw).toContain("Remaining to be given");
    expect(pageRaw).toContain("Give commission (Dealer House payout)");
  });

  it("shortage never auto-deducts; owner decision is optional", () => {
    expect(migRaw).toContain("pending_owner_decision");
    expect(migRaw).toContain("decide_sr_liability");
    expect(migRaw).toContain("'auto_deduction', false");
    expect(migRaw).toContain("institution_bears");
    expect(migRaw).toContain("deduct_from_commission");
    expect(pageRaw).toContain("never deducted from SR commission or salary by default");
  });
});
