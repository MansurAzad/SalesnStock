import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ageingBuckets,
  buildShopStatement,
  canConfirmInternalCheque,
  canManageInternalTransfers,
  canSettleInternalPair,
  canViewInternalLedger,
  fifoPreview,
  obligationCollectable,
  obligationOutstanding,
  pairBalances,
  type InternalLedgerData,
  type InternalObligation,
  type InternalSettlement,
} from "@/lib/internal-transfer-ledger";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, requiredBackupTables } from "@/lib/admin-backup";
import { buildReports, EMPTY_SUBLEDGER, type AccountingData } from "@/lib/full-accounting";

const mig = readFileSync(
  join(process.cwd(), "drizzle/migrations/0112_internal_transfer_ledger.sql"),
  "utf8",
);
const mig106 = readFileSync(
  join(process.cwd(), "drizzle/migrations/0106_e2e_audit_fixes.sql"),
  "utf8",
);
const journal = JSON.parse(
  readFileSync(join(process.cwd(), "drizzle/migrations/meta/_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string }[] };
const transfersPage = readFileSync(
  join(process.cwd(), "src/routes/_authenticated/transfers.tsx"),
  "utf8",
);
const section = readFileSync(
  join(process.cwd(), "src/components/InternalTransferLedgerSection.tsx"),
  "utf8",
);
const i18n = readFileSync(join(process.cwd(), "src/lib/i18n.tsx"), "utf8");

const HOUSE = "house";
const SHOP = "shop";
const SHOP2 = "shop2";

function obligation(partial: Partial<InternalObligation>): InternalObligation {
  return {
    id: "o1",
    voucher_no: "ITL-1",
    kind: "transfer",
    status: "open",
    creditor_branch_id: HOUSE,
    debtor_branch_id: SHOP,
    stock_transfer_id: "t1",
    accessory_transfer_group: null,
    amount: 10000,
    dispatch_date: "2026-12-01",
    entry_date: "2026-12-02",
    due_date: "2026-12-02",
    note: null,
    reversed_on: null,
    reverse_reason: null,
    created_at: "2026-12-02T00:00:00Z",
    ...partial,
  };
}
function settlement(partial: Partial<InternalSettlement>): InternalSettlement {
  return {
    id: "s1",
    voucher_no: "ITS-1",
    creditor_branch_id: HOUSE,
    debtor_branch_id: SHOP,
    amount: 4000,
    method: "cash",
    status: "cleared",
    settled_on: "2026-12-10",
    cleared_on: "2026-12-10",
    cheque_no: null,
    cheque_date: null,
    reference: null,
    note: null,
    voided_on: null,
    void_reason: null,
    created_at: "2026-12-10T00:00:00Z",
    ...partial,
  };
}

const data: InternalLedgerData = {
  obligations: [
    obligation({ id: "o1", voucher_no: "ITL-1", amount: 10000, entry_date: "2026-10-01" }),
    obligation({
      id: "o2",
      voucher_no: "ITL-2",
      amount: 5000,
      entry_date: "2026-12-20",
      created_at: "2026-12-20T00:00:00Z",
    }),
    obligation({
      id: "o3",
      voucher_no: "ITL-3",
      status: "in_transit",
      amount: 7000,
      entry_date: null,
      dispatch_date: "2026-12-26",
    }),
    obligation({
      id: "o4",
      voucher_no: "ITL-4",
      creditor_branch_id: SHOP,
      debtor_branch_id: HOUSE,
      amount: 2000,
      entry_date: "2026-12-15",
    }),
  ],
  settlements: [
    settlement({ id: "s1", amount: 4000 }),
    settlement({
      id: "s2",
      voucher_no: "ITS-2",
      amount: 3000,
      method: "cheque",
      status: "pending",
      settled_on: "2026-12-24",
      cleared_on: null,
      cheque_no: "CH-1",
    }),
    settlement({ id: "s3", voucher_no: "ITS-3", amount: 9000, settled_on: "2026-12-25" }),
  ],
  allocations: [
    { id: "a1", settlement_id: "s1", obligation_id: "o1", amount: 4000 },
    { id: "a2", settlement_id: "s2", obligation_id: "o1", amount: 3000 },
    { id: "a3", settlement_id: "s3", obligation_id: "o2", amount: 5000 },
  ],
};

describe("internal transfer ledger math (0112)", () => {
  it("outstanding counts cleared money only; pending cheque is reserved, not paid", () => {
    const o1 = data.obligations[0]!;
    expect(obligationOutstanding(o1, data)).toBe(6000);
    expect(obligationCollectable(o1, data)).toBe(3000);
    expect(obligationOutstanding(data.obligations[2]!, data)).toBe(0); // in transit
  });

  it("pair balances separate outstanding, pending, in-transit and advance", () => {
    const pairs = pairBalances(data, "2026-12-27");
    const houseShop = pairs.find(
      (p) => p.creditor_branch_id === HOUSE && p.debtor_branch_id === SHOP,
    )!;
    expect(houseShop.outstanding).toBe(6000);
    expect(houseShop.pending_cheque).toBe(3000);
    expect(houseShop.in_transit_value).toBe(7000);
    // s3 paid 9000, allocated 5000 to o2 -> 4000 advance.
    expect(houseShop.advance).toBe(4000);
    const reverse = pairs.find(
      (p) => p.creditor_branch_id === SHOP && p.debtor_branch_id === HOUSE,
    )!;
    expect(reverse.outstanding).toBe(2000);
  });

  it("ageing buckets use collectable (net of pending cheque) by entry date", () => {
    const buckets = ageingBuckets(data.obligations, data, "2026-12-27");
    // o1: 2026-10-01, collectable 3000 -> 61-90 (87 days).
    // o4: 2026-12-15, collectable 2000 -> 0-30. o2 fully paid.
    expect(buckets.bucket_0_30).toBe(2000);
    expect(buckets.bucket_61_90).toBe(3000);
    expect(buckets.total).toBe(5000);
  });

  it("FIFO preview pays oldest first and leaves the rest as advance", () => {
    const pair = data.obligations.filter(
      (o) => o.creditor_branch_id === HOUSE && o.debtor_branch_id === SHOP,
    );
    const preview = fifoPreview(pair, data, 4500);
    expect(preview.allocations).toEqual([
      { obligation_id: "o1", voucher_no: "ITL-1", amount: 3000 },
    ]);
    expect(preview.advance).toBe(1500);
  });

  it("shop statement running balance is net payable for that shop", () => {
    const rows = buildShopStatement(SHOP, data, (id) => id);
    const last = rows[rows.length - 1]!;
    // Shop owes 10000 + 5000, is owed 2000, paid 4000 + 9000 cleared.
    expect(last.balance).toBe(0);
    const pendingRow = rows.find((r) => r.voucher_no === "ITS-2")!;
    expect(pendingRow.debit).toBe(0);
    expect(pendingRow.credit).toBe(0);
    const inTransit = rows.find((r) => r.voucher_no === "ITL-3")!;
    expect(inTransit.credit).toBe(0);
  });

  it("role scope: managers manage, branch manager own shop only, sales never", () => {
    for (const role of ["super_admin", "dealer_admin", "dealer_manager", "accountant"]) {
      expect(canManageInternalTransfers([role])).toBe(true);
    }
    const mgr = { roles: ["branch_manager"], branch_id: SHOP };
    expect(canViewInternalLedger(mgr)).toBe(true);
    expect(canSettleInternalPair(mgr, SHOP)).toBe(true);
    expect(canSettleInternalPair(mgr, SHOP2)).toBe(false);
    expect(canConfirmInternalCheque(mgr, SHOP)).toBe(true);
    expect(canConfirmInternalCheque(mgr, HOUSE)).toBe(false);
    expect(canViewInternalLedger({ roles: ["sales"], branch_id: SHOP })).toBe(false);
    expect(canViewInternalLedger({ roles: ["sr"], branch_id: SHOP })).toBe(false);
    expect(canViewInternalLedger({ roles: ["owner"], branch_id: null })).toBe(true);
  });
});

describe("accounting integration (0112)", () => {
  const chart = [
    {
      id: "c1250",
      code: "1250",
      name: "Internal transfer receivable",
      account_type: "asset",
      normal_balance: "debit",
      branch_id: null,
      opening_debit: 0,
      opening_credit: 0,
      is_system: true,
      is_active: true,
      note: null,
    },
    {
      id: "c2220",
      code: "2220",
      name: "Internal transfer payable",
      account_type: "liability",
      normal_balance: "credit",
      branch_id: null,
      opening_debit: 0,
      opening_credit: 0,
      is_system: true,
      is_active: true,
      note: null,
    },
    {
      id: "c1100",
      code: "1100",
      name: "Inventory — phones",
      account_type: "asset",
      normal_balance: "debit",
      branch_id: null,
      opening_debit: 0,
      opening_credit: 0,
      is_system: true,
      is_active: true,
      note: null,
    },
  ] as AccountingData["chart"];

  it("branch view shows internal receivable/payable; consolidated eliminates", () => {
    const branchData: AccountingData = {
      chart,
      capital: [],
      assets: [],
      loans: [],
      loanPayments: [],
      bankAccounts: [],
      reconciliations: [],
      journals: [],
      journalLines: [],
      period: { ...EMPTY_SUBLEDGER },
      allTime: {
        ...EMPTY_SUBLEDGER,
        inventory_cost: 10000,
        internal_receivable: 0,
        internal_payable: 10000,
        internal_receivable_gross: 10000,
        internal_payable_gross: 10000,
      },
    };
    const branch = buildReports(branchData, {
      from: "2026-12-01",
      to: "2026-12-31",
      branchId: SHOP,
    });
    expect(branch.balanceSheet.liabilities.find((l) => l.label.includes("Internal"))?.amount).toBe(
      10000,
    );
    expect(branch.balanceSheet.balanced).toBe(true);

    const consolidatedData: AccountingData = {
      ...branchData,
      allTime: {
        ...branchData.allTime,
        internal_receivable: 0,
        internal_payable: 0,
        internal_eliminated: 10000,
      },
    };
    const consolidated = buildReports(consolidatedData, {
      from: "2026-12-01",
      to: "2026-12-31",
      branchId: "",
    });
    expect(
      consolidated.balanceSheet.assets.find((l) => l.label.includes("Internal")),
    ).toBeUndefined();
    expect(
      consolidated.balanceSheet.liabilities.find((l) => l.label.includes("Internal")),
    ).toBeUndefined();
    // No revenue/profit from the internal movement.
    expect(consolidated.profitLoss.revenue).toBe(0);
    expect(consolidated.profitLoss.netProfit).toBe(0);
  });
});

describe("migration 0112", () => {
  it("is registered in the journal as 0112", () => {
    expect(journal.entries.find((e) => e.idx === 112)?.tag).toBe("0112_internal_transfer_ledger");
  });

  it("verifies and repairs the 0106 public.transfers break", () => {
    // The break exists in 0106: transfer RPCs against the legacy table.
    expect(mig106).toContain("FROM public.transfers WHERE id = _transfer");
    expect(mig106).toContain("INSERT INTO public.transfers");
    expect(mig106).toContain("JOIN public.transfers tr");
    // 0112 redefines them on stock_transfers and patches the fourth.
    expect(mig).toContain("INSERT INTO public.stock_transfers");
    expect(mig).toContain("public.internal_transfer_receive_core");
    expect(mig).toContain("replace(v_def, 'public.transfers', 'public.stock_transfers')");
    expect(mig).not.toMatch(/FROM public\.transfers\b/);
    expect(mig).not.toMatch(/INTO public\.transfers\b/);
    expect(mig).not.toMatch(/UPDATE public\.transfers\b/);
    expect(mig).toContain("still referencing public.transfers");
  });

  it("creates the four ledger tables with RLS and no direct writes", () => {
    for (const table of [
      "internal_transfer_obligations",
      "internal_transfer_lines",
      "internal_transfer_settlements",
      "internal_transfer_allocations",
    ]) {
      expect(mig).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(mig).toContain(`ALTER TABLE public.${table}`);
    }
    expect(mig).toContain("can_view_internal_transfer_pair");
    expect(mig).toContain("can_manage_internal_transfers");
    // Unit-cost lines have no direct SELECT grant.
    expect(mig).not.toMatch(/GRANT SELECT ON[^;]*internal_transfer_lines/);
  });

  it("values at cost with documented fallback; no dealer_price exists", () => {
    expect(mig).toContain("NO dealer_price column");
    expect(mig).toContain("nullif(i.purchase_price, 0), p.purchase_price");
    expect(mig).toContain("accessory_stock.avg_cost");
  });

  it("timing: in-transit on dispatch, financial entry on receive, cancel/reverse", () => {
    expect(mig).toContain("'transfer', 'in_transit'");
    expect(mig).toContain("SET status = 'open', amount = v_total");
    expect(mig).toContain("receive_transfer_with_exceptions");
    expect(mig).toContain("reverse_received_transfer");
    expect(mig).toContain("resolve_transfer_exception");
    expect(mig).toContain("'lost'");
    // No retroactive debt for pre-go-live in-transit transfers.
    expect(mig).toContain("creates no retroactive debt");
  });

  it("settlement FIFO, cheque pending/clear/bounce, cash book both branches", () => {
    expect(mig).toContain("internal_transfer_allocate");
    expect(mig).toContain("ORDER BY ob.entry_date, ob.created_at");
    expect(mig).toContain("set_internal_cheque_status");
    expect(mig).toContain("'Internal transfer settlement'");
    expect(mig).toContain("'Internal transfer receipt'");
    expect(mig).toContain("s.debtor_branch_id, 'expense'");
    expect(mig).toContain("s.creditor_branch_id, 'income'");
    expect(mig).toContain("void_internal_settlement");
  });

  it("opening balance + backfill preview/apply, never silent", () => {
    expect(mig).toContain("record_internal_opening_balance");
    expect(mig).toContain("internal_transfer_backfill_preview");
    expect(mig).toContain("internal_transfer_backfill_apply");
    expect(mig).toContain("Only Super Admin can apply a backfill");
  });

  it("accounting wrapper eliminates consolidated and excludes settlement P&L", () => {
    expect(mig).toContain("acct_subledger_totals_0112_inner");
    expect(mig).toContain("'1250','Internal transfer receivable'");
    expect(mig).toContain("'2220','Internal transfer payable'");
    expect(mig).toContain("internal_eliminated");
    expect(mig).toContain("other_income");
    expect(mig).toContain("cash_in_period");
  });

  it("backup tables + schema bump to 112 / 98 tables", () => {
    expect(BACKUP_SCHEMA_VERSION).toBe(124);
    expect(BACKUP_TABLES).toHaveLength(138);
    for (const table of [
      "internal_transfer_obligations",
      "internal_transfer_lines",
      "internal_transfer_settlements",
      "internal_transfer_allocations",
    ]) {
      expect(BACKUP_TABLES).toContain(table);
      expect(mig).toContain(`'${table}'`);
    }
    expect(mig).toContain("backup allowlist is not 98 tables");
    expect(requiredBackupTables(109)).not.toContain("internal_transfer_obligations");
    expect(requiredBackupTables(112)).toContain("internal_transfer_obligations");
  });

  it("UI section, voucher print and Bangla strings are wired", () => {
    expect(transfersPage).toContain("InternalTransferLedgerSection");
    expect(transfersPage).toContain("receiveTransferWithExceptions");
    expect(section).toContain("Balances and ageing");
    expect(section).toContain("Shop statement");
    expect(section).toContain("printVoucher");
    expect(i18n).toContain('"Internal transfer ledger": "অভ্যন্তরীণ ট্রান্সফার লেজার"');
    expect(i18n).toContain('"Settle internal balance"');
  });
});
