import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  aggregatePolicyBadges,
  canSeeDueBadges,
  isEditableManualAccrual,
  isSuperAdminRole,
  validateCreditSaleEdit,
} from "@/lib/crud-integration-0105";

const mig = readFileSync(
  join(process.cwd(), "drizzle/migrations/0105_crud_integration_360.sql"),
  "utf8",
);
const journal = JSON.parse(
  readFileSync(join(process.cwd(), "drizzle/migrations/meta/_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string }[] };
const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

describe("0105 lib guards", () => {
  it("due badges: manager own branch (0108), never sales staff", () => {
    expect(canSeeDueBadges(["branch_manager"])).toBe(true);
    expect(canSeeDueBadges(["sales"])).toBe(false);
    expect(canSeeDueBadges(["sr"])).toBe(false);
    expect(canSeeDueBadges(["super_admin"])).toBe(true);
    expect(canSeeDueBadges(["dealer_admin"])).toBe(true);
    expect(canSeeDueBadges(null)).toBe(false);
  });

  it("full-CRUD delete/edit stays Super Admin only", () => {
    expect(isSuperAdminRole(["super_admin"])).toBe(true);
    expect(isSuperAdminRole(["dealer_admin"])).toBe(false);
    expect(isSuperAdminRole(["owner"])).toBe(false);
  });

  it("credit-sale edit validation mirrors the RPC guard", () => {
    expect(validateCreditSaleEdit({ subtotal: 10000, discount: 500, paid: 2000 })).toBeNull();
    expect(validateCreditSaleEdit({ subtotal: 10000, discount: -1, paid: 0 })).toMatch(
      /at least 0/,
    );
    expect(validateCreditSaleEdit({ subtotal: 10000, discount: 10000, paid: 0 })).toMatch(
      /less than the subtotal/,
    );
    expect(validateCreditSaleEdit({ subtotal: 10000, discount: 9000, paid: 2000 })).toMatch(
      /already collected/,
    );
  });

  it("policy badges aggregate per sale and skip reversed/rejected", () => {
    const map = aggregatePolicyBadges([
      { sale_id: "s1", amount: 500, status: "pending", cashback_given: false },
      { sale_id: "s1", amount: "300", status: "approved", cashback_given: true },
      { sale_id: "s1", amount: 999, status: "reversed", cashback_given: false },
      { sale_id: "s2", amount: 100, status: "rejected", cashback_given: false },
      { sale_id: null, amount: 100, status: "pending", cashback_given: false },
    ]);
    expect(map["s1"]).toEqual({ count: 2, total: 800, cashbackGiven: true });
    expect(map["s2"]).toBeUndefined();
  });

  it("only pending unclaimed manual accruals are editable", () => {
    const base = {
      sale_id: null,
      invoice_no: null,
      status: "pending",
      claim_id: null,
      claim_no: null,
      cashback_given: false,
    };
    expect(isEditableManualAccrual(base)).toBe(true);
    expect(isEditableManualAccrual({ ...base, sale_id: "s1" })).toBe(false);
    expect(isEditableManualAccrual({ ...base, invoice_no: "INV-1" })).toBe(false);
    expect(isEditableManualAccrual({ ...base, status: "approved" })).toBe(false);
    expect(isEditableManualAccrual({ ...base, claim_no: "PC-1" })).toBe(false);
    expect(isEditableManualAccrual({ ...base, cashback_given: true })).toBe(false);
  });
});

describe("migration 0105 contract", () => {
  it("is journalled as idx 105", () => {
    expect(
      journal.entries.some((e) => e.idx === 105 && e.tag === "0105_crud_integration_360"),
    ).toBe(true);
  });

  it("recalc trigger covers sale edits and item swaps, never POS insert", () => {
    expect(mig).toContain("tr_policy_recalc_on_sale_edit");
    expect(mig).toContain("AFTER UPDATE OF discount, total, subtotal, sale_type, customer_id");
    expect(mig).toContain("tr_policy_recalc_on_sale_item_edit");
    expect(mig).toContain("AFTER UPDATE OF item_id, price OR DELETE ON public.sale_items");
    expect(mig).not.toMatch(/AFTER INSERT ON public\.sales/);
    expect(mig).not.toMatch(/AFTER INSERT ON public\.sale_items/);
  });

  it("recalc never money-changes locked accruals — it flags variance", () => {
    expect(mig).toContain("accrual variance: was");
    expect(mig).toContain("a.cashback_given");
    expect(mig).toContain("WHERE NOT is_cashback");
    // a sale with no accruals yet is left exactly as before
    expect(mig).toContain("v_had_accruals");
  });

  it("every new write RPC is Super Admin + reason + audit", () => {
    for (const fn of [
      "update_customer_credit_sale",
      "update_customer_due_followup",
      "delete_customer_due_followup",
      "delete_employee_record",
      "delete_retailer_record",
      "delete_policy_claim",
      "update_manual_policy_accrual",
      "delete_manual_policy_accrual",
    ]) {
      expect(mig).toContain(`FUNCTION public.${fn}(`);
      expect(mig).toContain(`'${fn}'`);
    }
    expect(mig.match(/has_role\(auth\.uid\(\), 'super_admin'\)/g)?.length).toBeGreaterThanOrEqual(
      8,
    );
    expect(mig.match(/INSERT INTO public\.audit_logs/g)?.length).toBeGreaterThanOrEqual(9);
  });

  it("due badges are role-gated inside the RPC (no manager rows)", () => {
    expect(mig).toContain("FUNCTION public.sale_due_badges(_sales uuid[])");
    expect(mig).toContain("ARRAY['super_admin', 'dealer_admin', 'owner', 'auditor'");
    expect(mig).not.toContain("'branch_manager'");
  });

  it("history guards refuse destructive deletes", () => {
    expect(mig).toContain("deactivate instead of deleting");
    expect(mig).toContain("block or hold instead of deleting");
    expect(mig).toContain("Money has already moved on this claim");
    expect(mig).toContain("below money already collected/written off");
  });

  it("is idempotent-shaped (create or replace + drop trigger guards)", () => {
    expect(mig).not.toMatch(/CREATE TABLE(?! IF NOT EXISTS)/);
    expect(mig.match(/DROP TRIGGER IF EXISTS/g)?.length).toBe(2);
  });
});

describe("0105 UI wiring", () => {
  it("sales list shows due/policy badges and due-sale edit to Super Admin", () => {
    const sales = read("src/routes/_authenticated/sales.tsx");
    expect(sales).toContain("fetchSaleDueBadges");
    expect(sales).toContain("fetchPolicyBadges");
    // Full edit (all sale types incl. due) opens from every row.
    expect(sales).toContain('<SaleDetailButton saleId={s.id} mode="edit" />');
  });

  it("customer-due follow-up edit/delete is Super Admin gated", () => {
    const page = read("src/routes/_authenticated/customer-due.tsx");
    expect(page).toContain("isSuperAdmin={isSuperAdminRole(me?.roles)}");
    expect(page).toContain("deleteCustomerDueFollowup");
  });

  it("employees/retailers/policy expose the new deletes", () => {
    expect(read("src/routes/_authenticated/employees.tsx")).toContain("deleteEmployeeRecord");
    expect(read("src/routes/_authenticated/retailers.tsx")).toContain("deleteRetailerRecord");
    const policy = read("src/routes/_authenticated/policy-incentive.tsx");
    expect(policy).toContain("deletePolicyClaim");
    expect(policy).toContain("updateManualPolicyAccrual");
    expect(policy).toContain("isEditableManualAccrual(a)");
  });
});
