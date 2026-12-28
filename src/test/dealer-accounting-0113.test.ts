import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  buildAccessorySaleOfflinePayload,
  canReadSrStatement,
  countsAsDrawerCash,
  normalizeSrStatement,
  srStatementExcelRows,
  srStatementReconciles,
  srStatementWhatsAppText,
} from "@/lib/dealer-accounting-0113";
import mig from "../../drizzle/migrations/0113_dealer_accounting_method_sr_statement.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import stockRaw from "../components/Stock360Section.tsx?raw";
import offlineRaw from "../lib/offline.ts?raw";
import { BACKUP_SCHEMA_VERSION } from "@/lib/admin-backup";

describe("0113 migration wiring", () => {
  it("is journal idx 113 after 0112 and bumps backup schema", () => {
    const at = journal.entries.findIndex((e) => e.idx === 113);
    expect(journal.entries[at]).toMatchObject({
      idx: 113,
      tag: "0113_dealer_accounting_method_sr_statement",
    });
    expect(journal.entries[at - 1]).toMatchObject({ idx: 112 });
    expect(BACKUP_SCHEMA_VERSION).toBe(117);
  });

  it("Accounts page is byte-identical (ba7e95d4…)", () => {
    const hash = createHash("sha256").update(accountsRaw).digest("hex");
    expect(hash.startsWith("ba7e95d4")).toBe(true);
  });
});

describe("supplier payment method reaches the cash book", () => {
  it("supplier_apply_entry writes method + reference, not default cash", () => {
    expect(mig).toContain("_entry, coalesce(e.method, 'cash')");
    expect(mig).toContain("coalesce(e.reference, e.cheque_no)");
    expect(mig).toContain("ADD COLUMN IF NOT EXISTS reference text");
  });

  it("only cash counts as drawer cash", () => {
    expect(countsAsDrawerCash("cash")).toBe(true);
    for (const m of ["bkash", "nagad", "bank", "card", "rocket", "online", "cheque"]) {
      expect(countsAsDrawerCash(m)).toBe(false);
    }
  });

  it("historical backfill is unambiguous-only with a counted notice", () => {
    expect(mig).toContain("t.id = e.transaction_id");
    expect(mig).toContain("still mismatched (left untouched)");
    expect(mig).toContain("0113 supplier backfill");
  });

  it("cheque pending has no money, clear applies, bounce reverses", () => {
    expect(mig).toContain("PERFORM public.supplier_reverse_entry(_entry, false)");
    expect(mig).toContain("Cheque already bounced");
    expect(mig).toContain("A reason is required when a cheque bounces");
    // Editing into cheque goes pending; pending into another method clears.
    expect(mig).toContain("WHEN v_method = 'cheque' THEN 'pending'");
  });

  it("rebate / credit note stay non-cash (no cash-book row)", () => {
    expect(mig).toContain("IF e.kind IN ('payment','advance')");
  });
});

describe("accessory sale payment method", () => {
  it("dialog offers method + reference, default cash, cheque fields", () => {
    expect(stockRaw).toContain("PAYMENT_METHODS.map");
    expect(stockRaw).toContain('method: "cash"');
    expect(stockRaw).toContain("_payment_method");
    expect(stockRaw).toContain("Only cash counts in Daily Cash");
  });

  it("movement + cash-book row carry method/reference; cheque pending", () => {
    expect(mig).toContain("payment_method text");
    expect(mig).toContain("v_id, v_method");
    expect(mig).toContain("THEN 'pending' ELSE 'cleared'");
    expect(mig).toContain("set_accessory_cheque_status");
    expect(mig).toContain("Accessory sale cheque bounce");
    expect(mig).toContain("update_accessory_sale_payment");
  });

  it("reversal copies the original method/reference", () => {
    expect(mig).toContain("leg.id, method, reference, auth.uid()");
  });

  it("offline payload carries method + reference through sync", () => {
    const payload = buildAccessorySaleOfflinePayload({
      productId: "p1",
      branchId: "b1",
      qty: 2,
      movedOn: "2026-12-27",
      note: null,
      method: "bkash",
      reference: "TRX123",
      chequeNo: "ignored",
      chequeDate: null,
    });
    expect(payload).toMatchObject({
      product: "p1",
      branch: "b1",
      qty: 2,
      method: "bkash",
      reference: "TRX123",
      cheque_no: null,
    });
    expect(offlineRaw).toContain('"accessory_sale"');
    expect(mig).toContain("ELSIF _kind = 'accessory_sale'");
    expect(stockRaw).toContain('enqueue(\n                "accessory_sale"');
  });

  it("unknown offline method falls back to cash, never garbage", () => {
    const payload = buildAccessorySaleOfflinePayload({
      productId: "p1",
      branchId: "b1",
      qty: 1,
      movedOn: null,
      note: null,
      method: "bitcoin",
      reference: null,
      chequeNo: null,
      chequeDate: null,
    });
    expect(payload["method"]).toBe("cash");
  });
});

const statementRaw = {
  sr: { id: "sr1", name: "Rakib" },
  from: "2026-12-01",
  to: "2026-12-27",
  commission: { accrued: "1000", paid: 400, payable: 600, count: 3 },
  policy_direct: {
    accrued: 500,
    paid_by_brand: 500,
    payable_by_brand: 0,
    count: 1,
  },
  policy_via: {
    accrued: 800,
    claim_submitted: 800,
    brand_received: 800,
    paid: 300,
    payable: 500,
    count: 2,
  },
  payouts: { commission_paid: 400, policy_paid: 300, policy_direct_paid: 500 },
  payable_as_of: { commission: 600, policy_via: 500, total: 1100 },
  ageing: { d0_30: 1100, d31_60: 0, d61_90: 0, d90_plus: 0 },
  totals: { earned: 2300, paid_in_period: 1200, payable_as_of: 1100 },
  lines: [
    {
      date: "2026-12-10",
      kind: "commission",
      label: "Retailer collection commission",
      amount: "1000",
      paid: 400,
      payable: 600,
      status: "accrued",
    },
  ],
};

describe("SR unified income statement", () => {
  it("normalizes numeric strings and reconciles without double counting", () => {
    const s = normalizeSrStatement(statementRaw);
    expect(s.commission.accrued).toBe(1000);
    expect(s.totals.earned).toBe(2300);
    expect(srStatementReconciles(s)).toBe(true);
    // Direct-brand payable is the brand's, not in dealer payable.
    expect(s.payable_as_of.total).toBe(s.payable_as_of.commission + s.payable_as_of.policy_via);
  });

  it("detects a broken reconciliation", () => {
    const s = normalizeSrStatement({
      ...statementRaw,
      totals: { earned: 9999, paid_in_period: 1200, payable_as_of: 1100 },
    });
    expect(srStatementReconciles(s)).toBe(false);
  });

  it("roles: SR own only, dealer roles read, branch manager never", () => {
    expect(canReadSrStatement(["sr"], "sr1", "sr1")).toBe(true);
    expect(canReadSrStatement(["sr"], "sr2", "sr1")).toBe(false);
    for (const role of ["super_admin", "dealer_admin", "dealer_manager", "accountant"]) {
      expect(canReadSrStatement([role], "boss", "sr1")).toBe(true);
    }
    expect(canReadSrStatement(["branch_manager"], "mgr", "sr1")).toBe(false);
    expect(canReadSrStatement(["sales"], "x", "sr1")).toBe(false);
    // Server enforces the same bound.
    expect(mig).toContain("'dealer_manager'");
    expect(mig).toContain("Not allowed to read this SR statement");
    expect(mig).not.toContain(
      "'branch_manager',\n                                     'accountant'",
    );
  });

  it("WhatsApp text and Excel rows carry the totals", () => {
    const s = normalizeSrStatement(statementRaw);
    const text = srStatementWhatsAppText(s, (n) => `৳${n}`);
    expect(text).toContain("Rakib");
    expect(text).toContain("Total earned: ৳2300");
    expect(text).toContain("Payable now (dealer house): ৳1100");
    const rows = srStatementExcelRows(s);
    expect(rows.flat()).toContain(2300);
    expect(rows.flat()).toContain("Retailer collection commission");
  });

  it("RPC splits direct vs via-dealer-house and ages payable", () => {
    expect(mig).toContain("sr_income_statement");
    expect(mig).toContain("sr_route = 'direct_brand'");
    expect(mig).toContain("sr_route = 'via_dealer_house'");
    expect(mig).toContain("brand_received_amount");
    expect(mig).toContain("d90_plus");
    expect(mig).toContain("brand_direct_sr");
  });
});
