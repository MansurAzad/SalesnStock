import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  activeWriteOffAllocations,
  agingReport,
  dueReminders,
  openingUnpaidPerAssignment,
  saleBalance,
  saleWrittenOff,
  unpaidInvoices,
  validateWriteOffInput,
  type RetailerCreditSale,
  type RetailerWriteOff,
  type RetailerWriteOffAllocation,
} from "@/lib/retailer-credit";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, requiredBackupTables } from "@/lib/admin-backup";
import type { RetailerSrAssignment } from "@/lib/retailers";

const mig = readFileSync(
  join(process.cwd(), "drizzle/migrations/0109_sr_policy_accrual_retailer_write_off.sql"),
  "utf8",
);
const journal = JSON.parse(
  readFileSync(join(process.cwd(), "drizzle/migrations/meta/_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string }[] };
const retailerCreditRaw = readFileSync(join(process.cwd(), "src/lib/retailer-credit.ts"), "utf8");
const sectionRaw = readFileSync(
  join(process.cwd(), "src/components/RetailerCreditSection.tsx"),
  "utf8",
);
const i18nRaw = readFileSync(join(process.cwd(), "src/lib/i18n.tsx"), "utf8");

const sale = (patch: Partial<RetailerCreditSale> = {}): RetailerCreditSale => ({
  id: "sale-1",
  invoice_no: "INV-1",
  branch_id: "branch-1",
  retailer_id: "retailer-1",
  assignment_id: "assign-1",
  sr_user_id: "sr-1",
  sale_type: "retailer_credit",
  subtotal: 10000,
  discount: 0,
  total: 10000,
  paid: 4000,
  payment_method: "cash",
  status: "completed",
  due_date: "2026-12-01",
  created_at: "2026-11-20T00:00:00Z",
  ...patch,
});

const writeOff = (patch: Partial<RetailerWriteOff> = {}): RetailerWriteOff => ({
  id: "wo-1",
  voucher_no: "WO-1",
  assignment_id: "assign-1",
  retailer_id: "retailer-1",
  sr_user_id: "sr-1",
  branch_id: "branch-1",
  amount: 2500,
  reason: "Shop closed",
  status: "active",
  written_off_on: "2026-12-27",
  commission_paid_flag: false,
  created_by: "admin-1",
  voided_on: null,
  void_reason: null,
  created_at: "2026-12-27T00:00:00Z",
  ...patch,
});

const woAlloc: RetailerWriteOffAllocation[] = [
  { write_off_id: "wo-1", sale_id: "sale-1", allocation_type: "invoice", amount: 2500 },
];

const assignment = {
  id: "assign-1",
  retailer_id: "retailer-1",
  sr_user_id: "sr-1",
  brand: "TECNO",
  opening_due: 3000,
  active: true,
} as RetailerSrAssignment;

describe("retailer due write-off math (0109)", () => {
  it("partial write-off reduces invoice due without moving paid", () => {
    expect(saleWrittenOff("sale-1", woAlloc)).toBe(2500);
    expect(saleBalance(sale(), [], [], woAlloc)).toBe(3500);
    expect(sale().paid).toBe(4000);
  });

  it("full write-off clears the invoice from unpaid/ageing/reminders", () => {
    const full: RetailerWriteOffAllocation[] = [
      { write_off_id: "wo-1", sale_id: "sale-1", allocation_type: "invoice", amount: 6000 },
    ];
    expect(saleBalance(sale(), [], [], full)).toBe(0);
    expect(unpaidInvoices([sale()], [], "2026-12-27", undefined, [], full)).toHaveLength(0);
    expect(dueReminders([sale()], [], "2026-12-27", [], full)).toHaveLength(0);
    const aging = agingReport({
      sales: [sale()],
      allocations: [],
      assignments: [{ ...assignment, opening_due: 0 }],
      collections: [],
      today: "2026-12-27",
      writeOffs: [writeOff({ amount: 6000 })],
      writeOffAllocations: full,
    });
    expect(aging.totals.total).toBe(0);
  });

  it("void write-off allocations no longer reduce due", () => {
    const active = activeWriteOffAllocations([writeOff({ status: "void" })], woAlloc);
    expect(active).toHaveLength(0);
    expect(saleBalance(sale(), [], [], active)).toBe(6000);
  });

  it("opening-due write-off reduces opening unpaid", () => {
    const openingAlloc: RetailerWriteOffAllocation[] = [
      { write_off_id: "wo-1", sale_id: null, allocation_type: "opening", amount: 1200 },
    ];
    const unpaid = openingUnpaidPerAssignment(
      [assignment],
      [],
      [],
      [writeOff({ amount: 1200 })],
      openingAlloc,
    );
    expect(unpaid.get("assign-1")).toBe(1800);
  });

  it("validation: amount, cap and reason", () => {
    expect(
      validateWriteOffInput({ assignmentId: "a", amount: 100, reason: "x", outstanding: 500 }),
    ).toEqual([]);
    expect(
      validateWriteOffInput({ assignmentId: "a", amount: 501, reason: "x", outstanding: 500 }),
    ).toContain("Write-off amount cannot be more than the outstanding due");
    expect(
      validateWriteOffInput({ assignmentId: "a", amount: 0, reason: "", outstanding: 500 }),
    ).toHaveLength(2);
  });
});

describe("migration 0109 contract", () => {
  it("journal carries idx 109", () => {
    expect(journal.entries.find((e) => e.idx === 109)?.tag).toBe(
      "0109_sr_policy_accrual_retailer_write_off",
    );
  });

  it("SR sale accrual is atomic inside the sale RPC, never a client call", () => {
    expect(mig).toContain("policy_record_accruals_internal");
    expect(mig).toContain("create_retailer_credit_sale_0104_inner");
    expect(mig).toContain("'policy_accruals', v_policy");
    // Client no longer makes the best-effort second call that the
    // server denied for SRs.
    expect(retailerCreditRaw).not.toContain("policy accruals failed");
    expect(retailerCreditRaw).not.toContain("recordPolicyAccrualsForSale(result.sale_id");
  });

  it("SR may record only own retailer sale, never cashback/admin", () => {
    expect(mig).toContain("s.sale_type = 'retailer_credit'");
    expect(mig).toContain("NOT coalesce(_cashback_given, false)");
    expect(mig).toContain("auth.uid() = s.sr_user_id");
    expect(mig).toContain(
      "REVOKE ALL ON FUNCTION public.policy_record_accruals_internal(uuid, boolean, text)",
    );
    expect(mig).toContain("backfill_retailer_policy_accruals");
    expect(mig).toContain("Only Super Admin or Dealer House Admin can backfill");
  });

  it("write-off is Super Admin only, reason + audit, no cash row", () => {
    expect(mig).toContain("Only Super Admin can write off retailer due");
    expect(mig).toContain("Only Super Admin can void a retailer due write-off");
    expect(mig).toContain("'record_retailer_write_off'");
    expect(mig).toContain("'void_retailer_write_off'");
    expect(mig).toContain("'writeoff'");
    // The write-off RPC inserts no transaction (Daily Cash untouched).
    const rpc = mig.slice(
      mig.indexOf("CREATE OR REPLACE FUNCTION public.record_retailer_write_off"),
      mig.indexOf("CREATE OR REPLACE FUNCTION public.void_retailer_write_off"),
    );
    expect(rpc).not.toContain("INSERT INTO public.transactions");
    expect(rpc).toContain("pending cheque does not reduce due");
    expect(rpc).toContain("commission_paid_flag");
  });

  it("collectable due subtracts write-offs everywhere it is measured", () => {
    expect(mig).toContain("retailer_sale_written_off(s.id)");
    expect(mig).toContain("retailer_opening_written_off(_assignment)");
    expect(mig).toContain("retailer_invoice_due(sa.id)");
    expect(mig).toContain("void the write-off before this sale can be returned");
    expect(mig).toContain("void the write-off before deleting this sale");
  });

  it("accounting expense once + backup 94 tables schema 109", () => {
    expect(mig).toContain("'Retailer due write-off'");
    expect(mig).toContain("retailer_writeoff_expense");
    expect(mig).toContain("backup allowlist is not 94 tables");
    expect(BACKUP_SCHEMA_VERSION).toBe(116);
    expect(BACKUP_TABLES).toHaveLength(103);
    expect(BACKUP_TABLES).toContain("retailer_write_offs");
    expect(requiredBackupTables(108)).not.toContain("retailer_write_offs");
    expect(requiredBackupTables(109)).toContain("retailer_write_offs");
  });

  it("UI is Super-Admin gated with plain Bangla labels", () => {
    expect(sectionRaw).toContain('t("Write off due (মাফ)")');
    expect(sectionRaw).toContain("superAdmin && assignments.length > 0");
    expect(sectionRaw).toContain('writeoff: "Due write-off (মাফ)"');
    expect(i18nRaw).toContain('"Write off retailer due (মাফ)": "রিটেইলারের বাকি মাফ করুন"');
  });
});
