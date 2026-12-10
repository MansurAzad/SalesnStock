import { describe, expect, it } from "vitest";
import migration0062 from "../../drizzle/migrations/0062_edit_partner_financed_sale.sql?raw";
import { salePaymentDiscountRows } from "@/lib/sale-discount-rows";
import { calculatePartnerFinancing } from "@/lib/partner-financing";

/**
 * 0062 — edit a partner-financed sale (Super Admin only).
 * The static pins below guard the RPC text (the live apply + a functional
 * psql run against a fresh local Postgres prove the behaviour); the
 * display-helper tests prove the sale detail shows the discount once.
 */
function section(sql: string, start: string, end: string): string {
  const from = sql.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  const to = sql.indexOf(end, from + start.length);
  expect(to).toBeGreaterThan(from);
  return sql.slice(from, to);
}

const FN_START = "CREATE OR REPLACE FUNCTION public.update_partner_financed_sale(";
const FN_END =
  "REVOKE ALL ON FUNCTION public.update_partner_financed_sale(uuid, numeric, numeric, uuid, text, text, text)";

describe("0062 — update_partner_financed_sale pins", () => {
  it("creates the function with the documented signature", () => {
    expect(migration0062).toContain(FN_START);
    expect(migration0062).toContain("_sale uuid,");
    expect(migration0062).toContain("_down_payment numeric,");
    expect(migration0062).toContain("_down_payment_discount numeric,");
    expect(migration0062).toContain("_partner uuid,");
    expect(migration0062).toContain("RETURNS uuid");
  });

  it("gates on super_admin first — dealer_admin and owner are not admitted", () => {
    const body = section(migration0062, FN_START, FN_END);
    const gate = body.indexOf("has_role(auth.uid(), 'super_admin')");
    expect(gate).toBeGreaterThanOrEqual(0);
    // The gate comes before the sale is even loaded.
    expect(gate).toBeLessThan(body.indexOf("FROM public.sales WHERE id = _sale FOR UPDATE"));
    expect(body).not.toContain("has_role(auth.uid(), 'dealer_admin')");
    expect(body).not.toContain("has_role(auth.uid(), 'owner')");
    expect(body).not.toContain("can_write_hq(auth.uid())");
  });

  it("requires a pending, single finance case with no ledger rows", () => {
    const body = section(migration0062, FN_START, FN_END);
    expect(body).toContain("SELECT count(*) INTO v_case_count FROM public.finance_cases");
    expect(body).toContain("This sale has no finance case");
    expect(body).toContain("This sale has multiple finance cases");
    expect(body).toContain("IF fc.status <> 'pending' THEN");
    expect(body).toContain("FROM public.finance_partner_ledger WHERE case_id = fc.id");
  });

  it("refuses sales with a surviving installment plan or collected kisti", () => {
    const body = section(migration0062, FN_START, FN_END);
    expect(body).toContain("FROM public.installment_plans WHERE sale_id = _sale");
    expect(body).toContain("i.paid_amount > 0");
  });

  it("requires the single Down-payment transaction and nothing else in the cash book", () => {
    const body = section(migration0062, FN_START, FN_END);
    expect(body).toContain("FROM public.transactions WHERE ref_id = _sale");
    expect(body).toContain("Down-payment transaction not found for this sale");
    expect(body).toContain("unexpected cash-book entries");
    expect(body).toContain("tx.kind <> 'income' OR tx.category <> 'Down payment'");
  });

  it("uses the Firoza-funds-the-discount formula (receivable ignores the discount)", () => {
    const body = section(migration0062, FN_START, FN_END);
    expect(body).toContain("v_paid := _down_payment - coalesce(_down_payment_discount, 0);");
    expect(body).toContain("v_total := v_subtotal - coalesce(_down_payment_discount, 0);");
    expect(body).toContain("v_receivable := v_subtotal - _down_payment;");
    // The receivable line must NOT subtract the discount.
    expect(body).not.toContain("v_receivable := v_subtotal - _down_payment +");
    expect(body).not.toContain("v_receivable := v_total - v_paid;");
  });

  it("recomputes the effective catalogue discount like create_sale", () => {
    const body = section(migration0062, FN_START, FN_END);
    expect(body).toContain("v_eff_discount := greatest(v_list_sub - v_total, 0);");
  });

  it("updates the sale, the down-payment row and the case, and audit-logs old→new", () => {
    const body = section(migration0062, FN_START, FN_END);
    expect(body).toContain("UPDATE public.sales");
    expect(body).toContain("UPDATE public.transactions SET amount = v_paid");
    expect(body).toContain("UPDATE public.finance_cases");
    expect(body).toContain("amount = v_receivable");
    expect(body).toContain("'update_partner_financed_sale'");
    expect(body).toContain("'old', jsonb_build_object(");
    expect(body).toContain("'new', jsonb_build_object(");
  });

  it("touches no stock, items or installment schedules", () => {
    const body = section(migration0062, FN_START, FN_END);
    expect(body).not.toContain("UPDATE public.inventory_items");
    expect(body).not.toContain("INSERT INTO public.installment_plans");
    expect(body).not.toContain("INSERT INTO public.installments");
    expect(body).not.toContain("DELETE FROM public.installments");
    expect(body).not.toContain("create_sale(");
  });

  it("grants execute to authenticated and fails loudly if it did not land", () => {
    expect(migration0062).toContain(
      "GRANT EXECUTE ON FUNCTION public.update_partner_financed_sale(uuid, numeric, numeric, uuid, text, text, text) TO authenticated;",
    );
    expect(migration0062).toContain("0062 NOT APPLIED");
  });
});

describe("0062 — sale detail shows the discount once", () => {
  it("shows one Down-payment discount line for a partner sale", () => {
    const rows = salePaymentDiscountRows({
      discount: 298,
      downPaymentDiscount: 298,
      discountReason: "Customer request",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      label: "Down-payment discount",
      value: 298,
      reason: "Customer request",
    });
  });

  it("splits a price adjustment above the down-payment discount", () => {
    const rows = salePaymentDiscountRows({
      discount: 800,
      downPaymentDiscount: 298,
      discountReason: null,
    });
    expect(rows).toEqual([
      { label: "Price adjustment", value: 502 },
      { label: "Down-payment discount", value: 298, reason: undefined },
    ]);
  });

  it("keeps the plain Discount line for a cash sale", () => {
    const rows = salePaymentDiscountRows({
      discount: 500,
      downPaymentDiscount: 0,
      discountReason: "Festival offer",
    });
    expect(rows).toEqual([{ label: "Discount", value: 500, reason: "Festival offer" }]);
  });

  it("shows no rows when there is no discount", () => {
    expect(salePaymentDiscountRows({ discount: 0, downPaymentDiscount: 0 })).toEqual([]);
  });
});

describe("0062 — preview math matches the server formula", () => {
  it("recomputes the TECNO 6 Dec sale (16,999 / base 4,550 / discount 550)", () => {
    const r = calculatePartnerFinancing(16999, 4550, 550);
    expect(r.customerDownPayment).toBe(4000);
    expect(r.netSaleTotal).toBe(16449);
    expect(r.partnerReceivable).toBe(12449);
    expect(r.customerDownPayment + r.partnerReceivable).toBe(r.netSaleTotal);
  });

  it("leaves the receivable unchanged when only the discount changes", () => {
    const before = calculatePartnerFinancing(21999, 5500, 0);
    const after = calculatePartnerFinancing(21999, 5500, 298);
    expect(before.partnerReceivable).toBe(16499);
    expect(after.partnerReceivable).toBe(16499);
    expect(after.customerDownPayment).toBe(5202);
    expect(after.netSaleTotal).toBe(21701);
  });
});
