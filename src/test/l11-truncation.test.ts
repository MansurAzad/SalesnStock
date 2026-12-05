import { describe, expect, it } from "vitest";
import migration0056 from "../../drizzle/migrations/0056_truncation_flags.sql?raw";

/**
 * L-11 (0056): stock_imei_ledger (LIMIT 5000) and customer_dues
 * (LIMIT 500) each return an extra `truncated boolean` column on every
 * row — true exactly when the query hit its LIMIT. The UI renders its
 * warning from this flag (separate worker); the contract pinned here is
 * the column itself and the LIMIT + 1 / window-count shape that computes
 * it. The stub-Postgres scenarios (verify-0056-*) prove the flag is true
 * at the cap and false below it.
 */
function section(sql: string, start: string, end: string): string {
  const from = sql.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  const to = sql.indexOf(end, from + start.length);
  expect(to).toBeGreaterThan(from);
  return sql.slice(from, to);
}

describe("0056 — L-11 truncated flags are present", () => {
  it("stock_imei_ledger returns a trailing truncated boolean", () => {
    const body = section(
      migration0056,
      "CREATE OR REPLACE FUNCTION public.stock_imei_ledger",
      "REVOKE ALL ON FUNCTION public.stock_imei_ledger",
    );
    expect(body).toContain("moved_at timestamptz, status text, truncated boolean)");
    expect(body).toContain("(count(*) OVER () > 5000)::boolean");
    // Inner query fetches one past the cap; outer query cuts back to it.
    expect(body).toContain("LIMIT 5001");
    expect(body).toContain("LIMIT 5000;");
  });

  it("customer_dues returns a trailing truncated boolean", () => {
    const body = section(
      migration0056,
      "CREATE OR REPLACE FUNCTION public.customer_dues",
      "REVOKE ALL ON FUNCTION public.customer_dues",
    );
    expect(body).toContain(
      "overdue_count bigint, overdue_amount numeric, oldest_due_date date,\n  truncated boolean)",
    );
    expect(body).toContain("(count(*) OVER () > 500)::boolean");
    expect(body).toContain("LIMIT 501");
    expect(body).toContain("LIMIT 500;");
    // M-12 / M-13 behaviour is still in the same body.
    expect(body).toContain("ORDER BY 6 DESC");
    expect(body).toContain("greatest(i.amount - i.paid_amount, 0)");
  });

  it("both functions are DROP + CREATE (return type changed)", () => {
    expect(migration0056).toContain(
      "DROP FUNCTION IF EXISTS public.stock_imei_ledger(uuid, date, date);",
    );
    expect(migration0056).toContain("DROP FUNCTION IF EXISTS public.customer_dues(uuid);");
  });
});
