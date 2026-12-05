import { describe, expect, it } from "vitest";
import { canAccessInsights, summariseExpenses } from "@/lib/insights-facts";

/**
 * L-10 / L-16 / L-21 (API half) / L-22 unit tests.
 *
 * The HTTP layer of /api/insights is not unit-testable here (it needs a
 * signed-in Supabase session and an AI key), so the two gates live as pure
 * helpers in src/lib/insights-facts.ts and are tested here; the SQL half
 * (can_access_branch for L-10, the 0057 profiles policy for L-22) is
 * verified in ~/workspace/salesnstock-audit/verify-0057-*.sql on a stub
 * Postgres. L-18 / L-19 are verify-only and covered by the same stub
 * script, not by unit tests.
 */

describe("canAccessInsights (L-21: mirror of canAccessMenu('insights', me))", () => {
  it("lets HQ writers through (super_admin / dealer_admin)", () => {
    expect(canAccessInsights({ roles: ["super_admin"], canWriteHq: true, menuGrants: [] })).toBe(
      true,
    );
    expect(canAccessInsights({ roles: ["dealer_admin"], canWriteHq: true, menuGrants: [] })).toBe(
      true,
    );
  });

  it("lets accountant and auditor through — the only roles whose defaults include insights", () => {
    expect(canAccessInsights({ roles: ["accountant"], canWriteHq: false, menuGrants: [] })).toBe(
      true,
    );
    expect(canAccessInsights({ roles: ["auditor"], canWriteHq: false, menuGrants: [] })).toBe(true);
  });

  it("denies sales and branch_manager — the roles the audit flags (L-21)", () => {
    expect(canAccessInsights({ roles: ["sales"], canWriteHq: false, menuGrants: [] })).toBe(false);
    expect(
      canAccessInsights({ roles: ["branch_manager"], canWriteHq: false, menuGrants: [] }),
    ).toBe(false);
  });

  it("lets a sales / branch_manager user through only with an individual insights grant", () => {
    expect(
      canAccessInsights({ roles: ["sales"], canWriteHq: false, menuGrants: ["insights"] }),
    ).toBe(true);
    expect(
      canAccessInsights({
        roles: ["branch_manager"],
        canWriteHq: false,
        menuGrants: ["reports", "insights"],
      }),
    ).toBe(true);
    // A grant for a different menu does not open insights.
    expect(
      canAccessInsights({ roles: ["sales"], canWriteHq: false, menuGrants: ["reports"] }),
    ).toBe(false);
  });

  it("denies a user with no roles and no grant (matches the UI 'Waiting for access' state)", () => {
    expect(canAccessInsights({ roles: [], canWriteHq: false, menuGrants: [] })).toBe(false);
    expect(canAccessInsights({ roles: ["unknown_role"], canWriteHq: false, menuGrants: [] })).toBe(
      false,
    );
  });
});

describe("summariseExpenses (L-16: rejected expenses must not vanish)", () => {
  it("counts rejected separately from pending and approved, over the same rows", () => {
    const out = summariseExpenses([
      { amount: 5000, category: "Shop rent", method: "bank", status: "approved" },
      { amount: 2000, category: "Food", method: "cash", status: "approved" },
      { amount: 1500, category: "Transport", method: "cash", status: "pending" },
      { amount: 3000, category: "Marketing", method: "bank", status: "rejected" },
      { amount: 700, category: "Repair", method: "cash", status: "rejected" },
    ]);
    expect(out.total).toBe(7000);
    expect(out.by_category).toEqual({ "Shop rent": 5000, Food: 2000 });
    expect(out.by_method).toEqual({ bank: 5000, cash: 2000 });
    expect(out.pending_count).toBe(1);
    expect(out.pending_amount).toBe(1500);
    expect(out.rejected_count).toBe(2);
    expect(out.rejected_amount).toBe(3700);
  });

  it("is zero for rejected when nothing was rejected (no regression on the old shape)", () => {
    const out = summariseExpenses([
      { amount: 1000, category: "Food", method: "cash", status: "approved" },
      { amount: 400, category: "Food", method: "cash", status: "pending" },
    ]);
    expect(out).toEqual({
      total: 1000,
      by_category: { Food: 1000 },
      by_method: { cash: 1000 },
      pending_count: 1,
      pending_amount: 400,
      rejected_count: 0,
      rejected_amount: 0,
    });
  });

  it("ignores unknown statuses everywhere, as before (only approved reaches the cash book)", () => {
    const out = summariseExpenses([
      { amount: 999, category: "Other", method: "cash", status: "draft" },
      { amount: 100, category: "Other", method: "cash", status: "approved" },
    ]);
    expect(out.total).toBe(100);
    expect(out.rejected_count).toBe(0);
    expect(out.pending_count).toBe(0);
  });

  it("defaults a missing category/method to Other/cash for approved rows only", () => {
    const out = summariseExpenses([
      { amount: 250, category: null, method: null, status: "approved" },
      { amount: 250, category: null, method: null, status: "rejected" },
    ]);
    expect(out.by_category).toEqual({ Other: 250 });
    expect(out.by_method).toEqual({ cash: 250 });
    expect(out.rejected_amount).toBe(250);
  });
});
