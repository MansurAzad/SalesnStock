import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canUsePolicyCentre,
  isSuperAdmin,
  maskAccountNumber,
  computeAccrualPreview,
  isPolicyAdmin,
  parseSlabText,
  policyAgeingBucket,
  policyMatchesItem,
  profitWithPolicy,
  shapePolicyCentre,
  slabTier,
  statementRows,
  type PolicyAccrual,
  type PolicyMaster,
  type SaleInput,
} from "@/lib/policy-incentive";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES } from "@/lib/admin-backup";

const mig = readFileSync(
  join(process.cwd(), "drizzle/migrations/0102_policy_incentive_360.sql"),
  "utf8",
);
const journal = JSON.parse(
  readFileSync(
    join(process.cwd(), "drizzle/migrations/meta/_journal.json"),
    "utf8",
  ),
) as { entries: { idx: number; tag: string }[] };

const me = (roles: string[]) => ({
  roles,
  canWriteHq: roles.some((r) => ["super_admin", "dealer_admin"].includes(r)),
  menuGrants: [] as string[],
});

const policy = (partial: Partial<PolicyMaster>): PolicyMaster => ({
  id: "p1",
  name: "Policy",
  brand: "Samsung",
  product_id: null,
  model: null,
  branch_id: null,
  starts_on: null,
  ends_on: null,
  policy_type: "per_imei",
  beneficiary: "dealer_house",
  funder: "brand",
  fixed_amount: 500,
  percent: 0,
  slab: null,
  min_qty: 1,
  stacking: true,
  active: true,
  claim_deadline: null,
  sale_types: ["all"],
  note: null,
  expected_days: 30,
  sr_route: "via_dealer_house",
  cancelled_at: null,
  cancellation_reason: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  ...partial,
});

const sale = (partial: Partial<SaleInput> = {}): SaleInput => ({
  branch_id: "b1",
  sale_type: "cash",
  date: "2026-12-24",
  items: [
    { imei: "111", brand: "Samsung", model: "A55", price: 40000 },
    { imei: "222", brand: "Samsung", model: "A15", price: 20000 },
    { imei: "333", brand: "Vivo", model: "V30", price: 30000 },
  ],
  ...partial,
});

describe("policy matching", () => {
  it("matches brand case-insensitively, model and branch when set", () => {
    const item = sale().items[0]!;
    expect(policyMatchesItem(policy({ brand: "samsung" }), sale(), item)).toBe(true);
    expect(policyMatchesItem(policy({ model: "a55" }), sale(), item)).toBe(true);
    expect(policyMatchesItem(policy({ model: "A15" }), sale(), item)).toBe(false);
    expect(policyMatchesItem(policy({ branch_id: "b2" }), sale(), item)).toBe(false);
    expect(policyMatchesItem(policy({ branch_id: "b1" }), sale(), item)).toBe(true);
    expect(policyMatchesItem(policy({ active: false }), sale(), item)).toBe(false);
  });

  it("respects period and sale type", () => {
    const item = sale().items[0]!;
    expect(
      policyMatchesItem(policy({ starts_on: "2026-12-25" }), sale(), item),
    ).toBe(false);
    expect(
      policyMatchesItem(policy({ ends_on: "2026-12-23" }), sale(), item),
    ).toBe(false);
    expect(
      policyMatchesItem(
        policy({ sale_types: ["installment"] }),
        sale(),
        item,
      ),
    ).toBe(false);
    expect(
      policyMatchesItem(
        policy({ sale_types: ["installment"] }),
        sale({ sale_type: "installment" }),
        item,
      ),
    ).toBe(true);
  });
});

describe("accrual calculation (mirrors SQL)", () => {
  it("IMEI commission: brand pays fixed per model item", () => {
    const lines = computeAccrualPreview(
      [policy({ model: "A55", fixed_amount: 700 })],
      sale(),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ imei: "111", amount: 700, funder: "brand" });
  });

  it("SR commission: fixed + percent together", () => {
    const lines = computeAccrualPreview(
      [
        policy({
          beneficiary: "sr",
          policy_type: "percent",
          fixed_amount: 100,
          percent: 1,
        }),
      ],
      sale(),
    );
    // Two Samsung items: 100 + 1% of 40000, 100 + 1% of 20000.
    expect(lines.map((l) => l.amount)).toEqual([500, 300]);
  });

  it("percent-only and fixed-only both work", () => {
    expect(
      computeAccrualPreview(
        [policy({ fixed_amount: 0, percent: 2 })],
        sale(),
      ).map((l) => l.amount),
    ).toEqual([800, 400]);
    expect(
      computeAccrualPreview([policy({ fixed_amount: 250 })], sale()),
    ).toHaveLength(2);
  });

  it("min_qty gates the policy on matching items in the sale", () => {
    expect(
      computeAccrualPreview([policy({ min_qty: 3 })], sale()),
    ).toHaveLength(0);
    expect(
      computeAccrualPreview([policy({ min_qty: 2 })], sale()),
    ).toHaveLength(2);
  });

  it("slab picks the highest reached tier and adds bonus once", () => {
    const slabPolicy = policy({
      policy_type: "slab",
      fixed_amount: 0,
      slab: [
        { min_qty: 1, fixed_amount: 100, percent: 0, bonus: 0 },
        { min_qty: 2, fixed_amount: 150, percent: 0, bonus: 1000 },
        { min_qty: 5, fixed_amount: 200, percent: 0, bonus: 5000 },
      ],
    });
    expect(slabTier(slabPolicy, 2)?.fixed_amount).toBe(150);
    expect(slabTier(slabPolicy, 9)?.fixed_amount).toBe(200);
    const lines = computeAccrualPreview([slabPolicy], sale());
    expect(lines.map((l) => l.amount)).toEqual([1150, 150]);
  });

  it("stacking policies all apply; non-stacking keep only the best", () => {
    const lines = computeAccrualPreview(
      [
        policy({ id: "a", fixed_amount: 500, stacking: true }),
        policy({ id: "b", fixed_amount: 300, stacking: false }),
        policy({ id: "c", fixed_amount: 800, stacking: false }),
      ],
      sale({ items: [sale().items[0]!] }),
    );
    expect(lines.map((l) => l.policy_id).sort()).toEqual(["a", "c"]);
  });

  it("non-stacking competition is per beneficiary", () => {
    const lines = computeAccrualPreview(
      [
        policy({ id: "a", beneficiary: "sr", fixed_amount: 300, stacking: false }),
        policy({ id: "b", beneficiary: "retailer", fixed_amount: 200, stacking: false }),
      ],
      sale({ items: [sale().items[0]!] }),
    );
    expect(lines).toHaveLength(2);
  });

  it("cashback lines are flagged; festival funder is per policy", () => {
    const lines = computeAccrualPreview(
      [
        policy({
          id: "cb",
          policy_type: "cashback",
          beneficiary: "customer",
          fixed_amount: 2000,
        }),
        policy({
          id: "fest",
          policy_type: "festival",
          beneficiary: "customer",
          funder: "dealer_house",
          fixed_amount: 1000,
          stacking: false,
        }),
      ],
      sale({ items: [sale().items[0]!] }),
    );
    const cb = lines.find((l) => l.policy_id === "cb");
    expect(cb?.is_cashback).toBe(true);
    expect(lines.find((l) => l.policy_id === "fest")?.funder).toBe(
      "dealer_house",
    );
  });

  it("zero-amount policies create nothing", () => {
    expect(
      computeAccrualPreview(
        [policy({ fixed_amount: 0, percent: 0 })],
        sale(),
      ),
    ).toHaveLength(0);
  });
});

describe("profit incl. policy and retailer margin", () => {
  it("retailer margin stays within profit, shown separately", () => {
    const r = profitWithPolicy({
      revenue: 100000,
      cogs: 80000,
      retailerMargin: 5000,
      policyIncome: 3000,
      dealerFundedCost: 1000,
      writeoffLoss: 500,
    });
    expect(r.grossProfit).toBe(20000);
    expect(r.retailerMargin).toBe(5000);
    // Margin NOT deducted again: 20000 + 3000 - 1000 - 500.
    expect(r.netProfit).toBe(21500);
  });
});

describe("ageing and statements", () => {
  it("buckets by days since sale", () => {
    expect(policyAgeingBucket("2026-12-20", "2026-12-24")).toBe("d0_30");
    expect(policyAgeingBucket("2026-11-20", "2026-12-24")).toBe("d31_60");
    expect(policyAgeingBucket("2026-10-20", "2026-12-24")).toBe("d61_90");
    expect(policyAgeingBucket("2026-08-01", "2026-12-24")).toBe("d90_plus");
  });

  const accrual = (partial: Partial<PolicyAccrual>): PolicyAccrual => ({
    id: "a1",
    policy_id: "p1",
    policy_name: "P",
    policy_type: "per_imei",
    sale_id: "s1",
    invoice_no: "INV-1",
    sale_item_id: null,
    imei: "111",
    branch_id: "b1",
    branch_name: "Shop",
    brand: "Samsung",
    beneficiary: "dealer_house",
    funder: "brand",
    sr_user_id: null,
    sr_name: null,
    retailer_id: null,
    retailer_name: null,
    customer_id: null,
    customer_name: null,
    customer_phone: null,
    sr_route: "via_dealer_house",
    flagged: false,
    flag_reason: null,
    proof_photo_url: null,
    proof_note: null,
    income_recognized_at: null,
    amount: 1000,
    settled_amount: 400,
    brand_received_amount: 0,
    paid_out_amount: 0,
    income_recognized_amount: 0,
    payable_outstanding: 0,
    outstanding: 600,
    status: "partial",
    cashback_given: false,
    cashback_method: null,
    cashback_given_on: null,
    claim_id: null,
    claim_no: null,
    sale_date: "2026-12-01",
    note: null,
    created_at: "2026-12-01T00:00:00Z",
    ...partial,
  });

  it("groups by brand/SR and excludes reversed/rejected from owed", () => {
    const rows = statementRows(
      [
        accrual({}),
        accrual({ id: "a2", status: "reversed", amount: 999, outstanding: 999 }),
        accrual({
          id: "a3",
          brand: "Vivo",
          cashback_given: true,
          amount: 2000,
          settled_amount: 0,
          outstanding: 2000,
        }),
      ],
      "brand",
    );
    expect(rows[0]!).toMatchObject({
      label: "Vivo",
      outstanding: 2000,
      cashback_given: 2000,
    });
    expect(rows[1]!).toMatchObject({ label: "Samsung", total: 1000, outstanding: 600 });

    const srRows = statementRows(
      [
        accrual({ sr_user_id: "u1", sr_name: "Rakib", beneficiary: "sr" }),
        accrual({ id: "a4" }),
      ],
      "sr",
    );
    expect(srRows).toHaveLength(1);
    expect(srRows[0]!.label).toBe("Rakib");
  });
});

describe("centre payload shaping stays JSON-safe", () => {
  it("normalises string numerics and survives a JSON round trip", () => {
    const shaped = shapePolicyCentre({
      today: "2026-12-24",
      from: "2026-12-01",
      to: "2026-12-24",
      is_admin: true,
      summary: {
        brand_receivable: "1500.50",
        ageing: { d0_30: "100" },
        by_brand: [{ brand: "Samsung", receivable: "1500.50", accruals: "3" }],
      },
      profit: { revenue: "1000", cogs: "800" },
      policies: [
        {
          id: "p1",
          fixed_amount: "500",
          percent: "1.5",
          slab: [{ min_qty: "2", fixed_amount: "150" }],
        },
      ],
      accruals: [{ id: "a1", amount: "500", outstanding: "500" }],
      claims: [{ id: "c1", approved_amount: null, total_amount: "900" }],
      settlements: [],
      recent_sales: [],
    });
    expect(shaped.summary.brand_receivable).toBe(1500.5);
    expect(shaped.policies[0]!.slab?.[0]?.fixed_amount).toBe(150);
    expect(shaped.claims[0]!.approved_amount).toBeNull();
    const roundTripped = shapePolicyCentre(
      JSON.parse(JSON.stringify(shaped)),
    );
    expect(roundTripped.summary.brand_receivable).toBe(1500.5);
    expect(roundTripped.accruals[0]!.amount).toBe(500);
  });

  it("empty/corrupt payload shapes to zeros, never throws", () => {
    const shaped = shapePolicyCentre({});
    expect(shaped.summary.brand_receivable).toBe(0);
    expect(shaped.policies).toEqual([]);
    expect(shaped.profit).toBeNull();
  });
});

describe("slab text parsing", () => {
  it("parses tiers and rejects garbage", () => {
    expect(parseSlabText("50, 100, 0, 0\n100, 150, 1, 5000")).toEqual([
      { min_qty: 50, fixed_amount: 100, percent: 0, bonus: 0 },
      { min_qty: 100, fixed_amount: 150, percent: 1, bonus: 5000 },
    ]);
    expect(parseSlabText("")).toBeNull();
    expect(parseSlabText("abc")).toBeNull();
  });
});

describe("roles and menu", () => {
  it("admins full, manager + SR may open, others may not", () => {
    for (const role of ["super_admin", "dealer_admin"]) {
      expect(isPolicyAdmin([role])).toBe(true);
      expect(canAccessMenu("policy-incentive", me([role]))).toBe(true);
    }
    for (const role of ["branch_manager", "sr"]) {
      expect(isPolicyAdmin([role])).toBe(false);
      expect(canUsePolicyCentre([role])).toBe(true);
      expect(canAccessMenu("policy-incentive", me([role]))).toBe(true);
    }
    for (const role of ["sales", "accountant", "auditor", "dealer_manager", "owner"]) {
      expect(canUsePolicyCentre([role])).toBe(false);
      expect(canAccessMenu("policy-incentive", me([role]))).toBe(false);
    }
    // Not grantable through extra_menus.
    expect(
      canAccessMenu("policy-incentive", {
        roles: ["sales"],
        canWriteHq: false,
        menuGrants: ["policy-incentive"],
      }),
    ).toBe(false);
    expect(menuKeyForPath("/policy-incentive")).toBe("policy-incentive");
  });
});

describe("migration 0102", () => {
  it("creates the four tables with the duplicate-IMEI guard", () => {
    for (const table of [
      "policy_master",
      "policy_accruals",
      "policy_claims",
      "policy_settlements",
    ]) {
      expect(mig).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
    }
    expect(mig).toContain("uq_policy_accrual_imei");
    expect(mig).toContain("status NOT IN ('reversed','rejected')");
    for (const type of [
      "per_imei", "percent", "slab", "model_percent", "model_fixed",
      "festival", "price_drop", "cashback",
    ]) {
      expect(mig).toContain(`'${type}'`);
    }
    for (const beneficiary of [
      "dealer_house", "shop_owner", "sr", "salesman", "retailer", "customer",
    ]) {
      expect(mig).toContain(`'${beneficiary}'`);
    }
  });

  it("money moves only through RPCs; direct writes revoked", () => {
    for (const fn of [
      "upsert_policy",
      "set_policy_active",
      "record_policy_accruals_for_sale",
      "record_cashback_given",
      "record_manual_policy_accrual",
      "create_policy_claim",
      "set_policy_claim_status",
      "record_policy_bank_receipt",
      "settle_policy_accrual",
      "reject_or_writeoff_accrual",
      "reverse_policy_accruals_for_sale",
      "policy_centre",
    ]) {
      expect(mig).toContain(`FUNCTION public.${fn}(`);
    }
    expect(mig).toContain("REVOKE ALL ON public.policy_master");
    expect(mig).toContain("direct writes to policy tables must stay revoked");
    // Cashback only enters accounts when given.
    expect(mig).toContain("WHERE NOT is_cashback OR coalesce(_cashback_given, false)");
    // Accounts / Daily Cash untouched.
    expect(mig).not.toContain("daily_cash_reconciliation");
    expect(mig).not.toContain("accounts.tsx");
  });

  it("role bounds are enforced server-side", () => {
    expect(mig).toContain("ARRAY['super_admin','dealer_admin']");
    expect(mig).toContain("sr_user_id = auth.uid()");
    expect(mig).toContain("ARRAY['branch_manager']");
    expect(mig).toContain(
      "Only Super Admin or Dealer House Admin can manage policies",
    );
    expect(mig).toContain(
      "Only Super Admin or Dealer House Admin can record bank receipts",
    );
  });

  it("journal idx 102 and backup knows the new tables", () => {
    expect(journal.entries.find((e) => e.idx === 102)?.tag).toBe(
      "0102_policy_incentive_360",
    );
    expect(BACKUP_SCHEMA_VERSION).toBe(108);
    expect(BACKUP_TABLES).toHaveLength(92);
    for (const t of [
      "policy_master",
      "policy_claims",
      "policy_accruals",
      "policy_settlements",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(mig).toContain(`'${t}'`);
    }
    expect(mig).toContain("backup allowlist is not 89 tables"); // 0102; 0103 widens to 90
  });
});

describe("migration 0103 follow-up answers", () => {
  const mig103 = readFileSync(
    join(process.cwd(), "drizzle/migrations/0103_policy_answers.sql"),
    "utf8",
  );

  it("brand bank accounts, expected days, SR route, proof, cancellation", () => {
    expect(mig103).toContain("CREATE TABLE IF NOT EXISTS public.brand_bank_accounts");
    expect(mig103).toContain("expected_days");
    expect(mig103).toContain("'direct_brand','via_dealer_house'");
    expect(mig103).toContain("attachment_urls");
    expect(mig103).toContain("proof_photo_url");
    expect(mig103).toContain("FUNCTION public.cancel_policy(");
    expect(mig103).toContain("flagged = true");
    expect(mig103).toContain("brand_direct_sr");
    expect(mig103).toContain("overdue_claims");
  });

  it("income recognition is Super Admin only, after bank arrival", () => {
    expect(mig103).toContain("FUNCTION public.approve_income_recognition(");
    expect(mig103).toContain("Only Super Admin can approve income recognition");
    expect(mig103).toContain("income_recognized_at");
    expect(mig103).toContain("pending_policy_income");
    expect(isSuperAdmin(["super_admin"])).toBe(true);
    expect(isSuperAdmin(["dealer_admin"])).toBe(false);
  });

  it("return auto-reverses accruals; backup widens to 90 / schema 103", () => {
    expect(mig103).toContain("tr_policy_reverse_on_sale_return");
    expect(mig103).toContain("Auto-reversed: sale returned");
    expect(journal.entries.find((e) => e.idx === 103)?.tag).toBe(
      "0103_policy_answers",
    );
    expect(BACKUP_SCHEMA_VERSION).toBe(108);
    expect(BACKUP_TABLES).toHaveLength(92);
    expect(BACKUP_TABLES).toContain("brand_bank_accounts");
    expect(mig103).toContain("backup allowlist is not 90 tables");
    expect(mig103).not.toContain("daily_cash_reconciliation");
  });

  it("account numbers are masked in lists", () => {
    expect(maskAccountNumber("1234567890123")).toBe("••••0123");
    expect(maskAccountNumber("12")).toBe("••••");
  });
});
