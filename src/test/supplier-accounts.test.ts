import { describe, expect, it } from "vitest";
import {
  advanceBalance,
  payableAgeing,
  statementRows,
  supplierBalance,
  validateEntryInput,
  voucherText,
  type SupplierEntry,
  type SupplierPurchase,
} from "@/lib/supplier-accounts";
import mig from "../../drizzle/migrations/0094_supplier_accounts.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES } from "@/lib/admin-backup";

const purchase = (p: Partial<SupplierPurchase>): SupplierPurchase => ({
  id: "p1",
  supplier_id: "s1",
  branch_id: "b1",
  supplier_invoice: "INV-1",
  total: 10000,
  returned: 0,
  paid: 0,
  due_date: "2026-12-01",
  created_at: "2026-11-20T00:00:00Z",
  ...p,
});
const entry = (p: Partial<SupplierEntry>): SupplierEntry => ({
  id: "e1",
  voucher_no: "SPV-1",
  supplier_id: "s1",
  branch_id: "b1",
  kind: "payment",
  amount: 4000,
  method: "cash",
  status: "cleared",
  reference: null,
  cheque_no: null,
  cheque_date: null,
  entry_date: "2026-12-10",
  note: null,
  transaction_id: null,
  created_by: null,
  created_at: "",
  ...p,
});

describe("supplier balance", () => {
  it("opening + purchases - returns - legacy - cleared entries", () => {
    expect(
      supplierBalance({
        purchases: [purchase({ returned: 1000 })],
        entries: [
          entry({ id: "o", kind: "opening", amount: 5000, method: null }),
          entry({ amount: 4000 }),
          entry({ id: "c", kind: "rebate", amount: 500 }),
          entry({ id: "p", amount: 9999, status: "pending", method: "cheque" }),
        ],
        legacyPayments: 2000,
      }),
    ).toBe(5000 + 9000 - 2000 - 4500);
  });
  it("advance balance is unallocated cleared money", () => {
    expect(
      advanceBalance(
        [entry({ kind: "advance", amount: 10000 })],
        [
          {
            id: "a1",
            entry_id: "e1",
            purchase_id: "p1",
            allocation_type: "purchase",
            amount: 6000,
          },
        ],
      ),
    ).toBe(4000);
  });
});

describe("payable ageing", () => {
  it("buckets by days past due date, opening in current", () => {
    const a = payableAgeing({
      purchases: [
        purchase({ id: "a", due_date: "2026-12-20", total: 1000 }),
        purchase({ id: "b", due_date: "2026-12-10", total: 2000 }),
        purchase({ id: "c", due_date: "2026-11-01", total: 3000, paid: 1000 }),
        purchase({ id: "d", due_date: "2026-11-01", total: 500, paid: 500 }),
      ],
      openingUnpaid: 700,
      today: "2026-12-13",
    });
    expect(a.current).toBe(1700);
    expect(a.d1_7).toBe(2000);
    expect(a.d30p).toBe(2000);
    expect(a.total).toBe(5700);
  });
});

describe("statement + voucher + validation", () => {
  it("running balance opening first", () => {
    const rows = statementRows([
      {
        entry_date: "2026-12-02",
        kind: "payment",
        ref: "SPV",
        branch_id: null,
        debit: 300,
        credit: 0,
        note: null,
        source_id: "2",
        status: "cleared",
      },
      {
        entry_date: "2026-12-01",
        kind: "opening",
        ref: "SPV",
        branch_id: null,
        debit: 0,
        credit: 1000,
        note: null,
        source_id: "1",
        status: "cleared",
      },
    ]);
    expect(rows.map((r) => r.running)).toEqual([1000, 700]);
  });
  it("voucher text and validation", () => {
    expect(voucherText({ supplierName: "ABC", entry: entry({}), balanceAfter: 6000 })).toContain(
      "SPV-1",
    );
    expect(
      validateEntryInput({ amount: 0, method: "cash", kind: "payment", branchId: "" }),
    ).toHaveLength(2);
    expect(
      validateEntryInput({ amount: 100, method: "bank", kind: "rebate", branchId: "" }),
    ).toHaveLength(0);
  });
});

describe("migration 0094 contract", () => {
  it("journal + backup allowlist", () => {
    const entries = (journal as { entries: { idx: number; tag: string }[] }).entries;
    expect(entries.find((e) => e.idx === 94)).toMatchObject({
      idx: 94,
      tag: "0094_supplier_accounts",
    });
    expect(BACKUP_SCHEMA_VERSION).toBe(119);
    expect(BACKUP_TABLES).toHaveLength(118);
    expect(BACKUP_TABLES).toContain("supplier_account_entries");
    expect(BACKUP_TABLES).toContain("supplier_entry_allocations");
    const sqlArray = mig.match(/backup_v2_tables\(\)[\s\S]*?ARRAY\[([\s\S]*?)\] \$\$/);
    expect(sqlArray).not.toBeNull();
    const sqlTables = [...sqlArray![1]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(sqlTables).toEqual(
      expect.arrayContaining(["supplier_account_entries", "supplier_entry_allocations"]),
    );
    expect(sqlTables.length).toBe(61);
  });
  it("rpcs, rls, cheque and guard present", () => {
    for (const s of [
      "record_supplier_entry",
      "set_supplier_cheque_status",
      "apply_supplier_advance",
      "update_supplier_entry",
      "delete_supplier_entry",
      "set_supplier_opening",
      "supplier_ledger",
      "0094 NOT APPLIED",
      "supplier_account_entries",
      "REVOKE INSERT, UPDATE, DELETE ON public.suppliers",
    ])
      expect(mig).toContain(s);
    expect(mig.match(/supplier_account_entries/g)!.length).toBeGreaterThan(10);
  });
});
