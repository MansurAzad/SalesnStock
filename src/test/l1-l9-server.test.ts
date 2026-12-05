import { describe, expect, it } from "vitest";
import migration0054 from "../../drizzle/migrations/0054_low_l1_l6_l7_l9.sql?raw";
import migration0055 from "../../drizzle/migrations/0055_imei_damaged_readd.sql?raw";

/**
 * L-1 / L-6 / L-7 / L-9 (0054) and L-8 (0055) are one-line server fixes
 * inside large copied function bodies — exactly the kind of line a later
 * copy-paste of the same function can silently drop. These tests pin each
 * intended line to its function; the stub-Postgres scenarios
 * (verify-0054-* / verify-0055-*) prove the behaviour, these pin the text.
 */
function section(sql: string, start: string, end: string): string {
  const from = sql.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  const to = sql.indexOf(end, from + start.length);
  expect(to).toBeGreaterThan(from);
  return sql.slice(from, to);
}

describe("0054 — L-1/L-6/L-7/L-9 one-line fixes are present", () => {
  it("L-1: daily_cash_reconciliation excludes returned sales from v_credit", () => {
    const body = section(
      migration0054,
      "CREATE OR REPLACE FUNCTION public.daily_cash_reconciliation",
      "REVOKE ALL ON FUNCTION public.daily_cash_reconciliation",
    );
    expect(body).toContain("AND s.status <> 'returned'");
    // And nothing else in that function changed its credit rule: the
    // sale_type filter is still there.
    expect(body).toContain("AND s.sale_type = 'installment'");
  });

  it("L-6: return_sale deletes the returned sale's warranty rows", () => {
    const body = section(
      migration0054,
      "CREATE OR REPLACE FUNCTION public.return_sale(_sale uuid, _reason text, _method text, _partner_refund_confirmed boolean, _partner_refund_method text)",
      "REVOKE ALL ON FUNCTION public.return_sale(uuid, text, text, boolean, text)",
    );
    expect(body).toContain("DELETE FROM public.device_warranties WHERE sale_id = _sale;");
    // The 0047 partner unwind and the M-17 cancel-all-installments line
    // are still in the same body.
    expect(body).toContain("UPDATE public.installments SET cancelled = true WHERE plan_id IN");
    expect(body).toContain("partner_refund");
  });

  it("L-9: create_sale passes method explicitly in its income insert", () => {
    const body = section(
      migration0054,
      "CREATE OR REPLACE FUNCTION public.create_sale(",
      "REVOKE ALL ON FUNCTION public.create_sale(uuid, uuid, jsonb, numeric, numeric, text, text, int, text)",
    );
    expect(body).toContain(
      "INSERT INTO public.transactions (branch_id, kind, category, amount, note, ref_id, method, created_by)",
    );
    expect(body).toContain("coalesce(_method, 'cash'), auth.uid()");
  });

  it("L-7: return_purchase_item records a reversing purchase_payments row", () => {
    const body = section(
      migration0054,
      "CREATE OR REPLACE FUNCTION public.return_purchase_item",
      "INSERT INTO public.audit_logs(user_id, action, details)",
    );
    expect(body).toContain("VALUES (p.id, -v_refund, coalesce(v_method, 'cash'), auth.uid());");
    // The refund maths and the purchases.paid update are untouched.
    expect(body).toContain("UPDATE public.purchases SET paid = total - returned WHERE id = p.id;");
  });

  it("L-7: the purchase_payments amount check admits a negative row", () => {
    expect(migration0054).toContain("CHECK (amount <> 0)");
    expect(migration0054).not.toContain("CHECK (amount > 0)");
  });
});

describe("0055 — L-8 damaged reuse is present", () => {
  it("the dup check ignores 'returned' and 'damaged' rows only", () => {
    expect(migration0055).toContain("AND i.status NOT IN ('returned', 'damaged');");
  });

  it("the reuse branch picks up a 'returned' or 'damaged' row", () => {
    expect(migration0055).toContain(
      "WHERE imei = e->>'imei' AND status IN ('returned', 'damaged') FOR UPDATE;",
    );
  });

  it("a damaged reuse writes its own audit action, distinct from 0048's", () => {
    expect(migration0055).toContain("'imei_damaged_reused'");
    expect(migration0055).toContain("'imei_returned_reused'");
    expect(migration0055).toContain("'old_status', v_old.status");
  });

  it("the error text for genuinely live IMEIs is unchanged", () => {
    expect(migration0055).toContain("RAISE EXCEPTION 'IMEI already exists: %', dup;");
  });
});
