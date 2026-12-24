import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canAdminCustomerDue,
  canUseCustomerDueAtBranch,
  fifoAllocations,
  shapeCustomerDueCentre,
  splitDownPayment,
  type CustomerDueInvoice,
} from "@/lib/customer-due";
import { canSeeDueBadges } from "@/lib/crud-integration-0105";

const mig = readFileSync(
  join(
    process.cwd(),
    "drizzle/migrations/0108_manager_customer_due_down_payment.sql",
  ),
  "utf8",
);
const journal = JSON.parse(
  readFileSync(
    join(process.cwd(), "drizzle/migrations/meta/_journal.json"),
    "utf8",
  ),
) as { entries: { idx: number; tag: string }[] };

describe("down-payment split: paid + discount + due = base (0108)", () => {
  it("keeps partner receivable at subtotal - base down payment", () => {
    const s = splitDownPayment({
      subtotal: 50000,
      baseDownPayment: 10000,
      discount: 1000,
      due: 4000,
    });
    expect(s.valid).toBe(true);
    expect(s.paidNow).toBe(5000);
    expect(s.partnerReceivable).toBe(40000);
    // paid + due + discount + partner receivable = subtotal, and
    // paid + due + partner receivable = sale total (subtotal - discount).
    expect(s.paidNow + s.due + s.discount + s.partnerReceivable).toBe(50000);
    expect(s.paidNow + s.due + s.partnerReceivable).toBe(49000);
  });

  it("allows the whole post-discount down payment on due (paid now 0)", () => {
    const s = splitDownPayment({
      subtotal: 30000,
      baseDownPayment: 6000,
      discount: 500,
      due: 5500,
    });
    expect(s.valid).toBe(true);
    expect(s.paidNow).toBe(0);
    expect(s.partnerReceivable).toBe(24000);
  });

  it("rejects due above the post-discount down payment", () => {
    const s = splitDownPayment({
      subtotal: 30000,
      baseDownPayment: 6000,
      discount: 500,
      due: 5501,
    });
    expect(s.valid).toBe(false);
    expect(s.error).toContain("Due cannot exceed");
  });

  it("rejects discount above the down payment and base >= subtotal", () => {
    expect(
      splitDownPayment({
        subtotal: 30000,
        baseDownPayment: 6000,
        discount: 6001,
        due: 0,
      }).valid,
    ).toBe(false);
    expect(
      splitDownPayment({
        subtotal: 30000,
        baseDownPayment: 30000,
        discount: 0,
        due: 100,
      }).valid,
    ).toBe(false);
  });
});

describe("role scope (0108)", () => {
  const mgr = { roles: ["branch_manager"], branch_id: "tecno" };
  it("manager own branch only; admins any branch; others never", () => {
    expect(canUseCustomerDueAtBranch(mgr, "tecno")).toBe(true);
    expect(canUseCustomerDueAtBranch(mgr, "vivo")).toBe(false);
    expect(
      canUseCustomerDueAtBranch(
        { roles: ["super_admin"], branch_id: null },
        "vivo",
      ),
    ).toBe(true);
    expect(
      canUseCustomerDueAtBranch(
        { roles: ["dealer_admin"], branch_id: null },
        "vivo",
      ),
    ).toBe(true);
    for (const role of ["sales", "accountant", "auditor", "owner", "sr"]) {
      expect(
        canUseCustomerDueAtBranch({ roles: [role], branch_id: "tecno" }, "tecno"),
      ).toBe(false);
    }
    expect(canAdminCustomerDue(["branch_manager"])).toBe(false);
  });

  it("due badges include the manager (server scopes to own branch)", () => {
    expect(canSeeDueBadges(["branch_manager"])).toBe(true);
    expect(canSeeDueBadges(["sales"])).toBe(false);
  });
});

describe("FIFO across cash due + down-payment due", () => {
  const inv = (partial: Partial<CustomerDueInvoice>): CustomerDueInvoice => ({
    sale_id: "s1",
    invoice_no: "INV-1",
    customer_id: "c1",
    branch_id: "b1",
    sale_type: "customer_credit",
    due_kind: "cash_due",
    due_base: 1000,
    total: 1000,
    paid: 0,
    due: 1000,
    written_off: 0,
    pending_cheque: 0,
    due_date: "2026-12-01",
    created_at: "2026-11-01T00:00:00Z",
    overdue_days: 0,
    ...partial,
  });

  it("allocates oldest first across both kinds, cheque reservation held", () => {
    const rows = [
      inv({
        sale_id: "down",
        invoice_no: "INV-2",
        sale_type: "installment",
        due_kind: "down_payment",
        due_base: 4000,
        due: 4000,
        due_date: "2026-12-20",
      }),
      inv({
        sale_id: "cash",
        invoice_no: "INV-1",
        due: 800,
        pending_cheque: 300,
        due_date: "2026-11-01",
      }),
    ];
    expect(fifoAllocations(rows, 1500)).toEqual([
      { sale_id: "cash", invoice_no: "INV-1", amount: 500 },
      { sale_id: "down", invoice_no: "INV-2", amount: 1000 },
    ]);
    // Collection may not exceed open due minus pending cheque.
    expect(fifoAllocations(rows, 4501)).toBeNull();
  });

  it("centre shaping carries due kind/base and stays JSON-safe", () => {
    const shaped = shapeCustomerDueCentre({
      today: "2026-12-24",
      summary: { total_due: "4000" },
      customers: [],
      invoices: [
        {
          sale_id: "s9",
          invoice_no: "INV-9",
          customer_id: "c1",
          branch_id: "b1",
          sale_type: "installment",
          due_kind: "down_payment",
          due_base: "4000",
          total: 49000,
          paid: 5000,
          due: "4000",
          written_off: 0,
          pending_cheque: 0,
          due_date: "2027-01-15",
          created_at: "2026-12-24T00:00:00Z",
          overdue_days: 0,
        },
      ],
      collections: [],
      followups: [],
    });
    expect(shaped.invoices[0]!.due_kind).toBe("down_payment");
    expect(shaped.invoices[0]!.due_base).toBe(4000);
    expect(JSON.parse(JSON.stringify(shaped))).toEqual(shaped);
  });
});

describe("migration 0108 contract", () => {
  it("journal carries idx 108", () => {
    expect(journal.entries.find((e) => e.idx === 108)?.tag).toBe(
      "0108_manager_customer_due_down_payment",
    );
  });

  it("manager scope is own-branch, never can_access_branch alone", () => {
    expect(mig).toContain("customer_due_is_branch_manager");
    expect(mig).toContain("public.user_branch(_uid) = _branch");
    expect(mig).toContain(
      "Branch managers can view customer due for their own branch only",
    );
    expect(mig).toContain("customer_due_can_give_branch");
  });

  it("override, write-off, void and limit stay admin-only", () => {
    expect(mig).toContain(
      "only Super Admin or Dealer House Admin can approve this due sale",
    );
    // 0104 bodies for write-off/void/limit are not redefined here.
    expect(mig).not.toContain(
      "CREATE OR REPLACE FUNCTION public.record_customer_write_off",
    );
    expect(mig).not.toContain(
      "CREATE OR REPLACE FUNCTION public.void_customer_collection",
    );
    expect(mig).not.toContain(
      "CREATE OR REPLACE FUNCTION public.set_customer_credit_limit",
    );
  });

  it("down-payment due money model is exact and obligation-backed", () => {
    expect(mig).toContain("customer_due_obligations");
    expect(mig).toContain(
      "round(paid_now_amount + discount_amount + amount, 2)",
    );
    expect(mig).toContain("create_partner_financed_sale_with_due");
    expect(mig).toContain("must equal the down payment");
    // Partner receivable path is the existing RPC, untouched.
    expect(mig).not.toContain(
      "CREATE OR REPLACE FUNCTION public.create_partner_financed_sale(",
    );
    // Accounting counts the obligation receivable exactly once.
    expect(mig).toContain("down_payment_due_receivable");
    expect(mig).toContain("acct_subledger_totals_0108_inner");
    expect(mig).toContain("acct_balance_sheet_as_of_0108_inner");
  });

  it("direct-table bypass is closed for due-adjacent tables", () => {
    for (const pol of [
      "sales_auth_all",
      "sale_items_auth_all",
      "transactions_auth_all",
      "customers_auth_all",
    ]) {
      expect(mig).toContain(`DROP POLICY IF EXISTS "${pol}"`);
    }
    expect(mig).toContain(
      "REVOKE ALL ON public.customer_due_obligations",
    );
    expect(mig).toContain("backup allowlist is not 92 tables");
  });

  it("return/delete of a due sale is admin-only with collection guard", () => {
    expect(mig).toContain(
      "Only Super Admin or Dealer House Admin can return or delete a customer due (বাকি) sale",
    );
    expect(mig).toContain("void them in the Customer Due centre first");
  });

  it("Accounts / Daily Cash page is untouched by the migration", () => {
    expect(mig).not.toContain("accounts.tsx");
    expect(mig).not.toContain("daily_cash_reconciliation");
  });
});
