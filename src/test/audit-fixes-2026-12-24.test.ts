import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BACKUP_BUCKETS,
  BACKUP_FORMAT_V2,
  BACKUP_TABLES,
  planRestoreUpload,
  requiredBackupTables,
  validateManifest,
} from "@/lib/admin-backup";
import {
  computeAccrualPreview,
  statementRows,
  type PolicyAccrual,
  type PolicyMaster,
} from "@/lib/policy-incentive";
import { shapeCustomerDues, shapeSalesRegister } from "@/lib/owner-reports";
import { isMoneyQueryKey } from "@/lib/query-invalidation";

const mig = readFileSync(
  "drizzle/migrations/0104_audit_fixes_2026_12_24.sql",
  "utf8",
);

describe("backup schema-version restore (H2/H3/M3)", () => {
  it("brand_bank_accounts restores before policy_claims", () => {
    expect(BACKUP_TABLES.indexOf("brand_bank_accounts")).toBeLessThan(
      BACKUP_TABLES.indexOf("policy_claims"),
    );
    expect(BACKUP_TABLES).toContain("policy_income_recognitions");
  });

  it("schema-98 backup needs no customer/policy tables and validates", () => {
    const required98 = requiredBackupTables(98);
    for (const t of [
      "customer_collections",
      "policy_master",
      "brand_bank_accounts",
      "policy_income_recognitions",
    ])
      expect(required98).not.toContain(t);
    const sha = "a".repeat(64);
    const manifest = {
      format: BACKUP_FORMAT_V2,
      schemaVersion: 98,
      createdAt: "2026-12-20T00:00:00.000Z",
      label: "old",
      backupDate: null,
      tables: required98.map((name) => ({
        name,
        file: `tables/${name}.ndjson`,
        rows: 0,
        sha256: sha,
      })),
      buckets: BACKUP_BUCKETS.map((bucket) => ({ bucket, status: "ok" })),
      storage: [],
      totalRows: 0,
      totalStorageObjects: 0,
      totalStorageBytes: 0,
      excludes: [],
    };
    expect(validateManifest(manifest).problems).toEqual([]);
    // Same manifest claiming schema 104 must fail (missing tables).
    expect(
      validateManifest({ ...manifest, schemaVersion: 104 }).problems.length,
    ).toBeGreaterThan(0);
  });

  it("restore upload split covers every byte exactly once", () => {
    const parts = planRestoreUpload("backup.zip", 125, 50);
    expect(parts.map((p) => [p.start, p.end])).toEqual([
      [0, 50],
      [50, 100],
      [100, 125],
    ]);
    expect(parts[0]!.name).toContain("part001");
    expect(planRestoreUpload("small.zip", 10, 50)).toEqual([
      { name: "small.zip", start: 0, end: 10 },
    ]);
  });

  it("chunked restore never uploads a single assembled.zip", () => {
    for (const f of [
      "src/routes/api/admin-backup/restore-validate.ts",
      "src/routes/api/admin-backup/restore-apply.ts",
    ])
      expect(readFileSync(f, "utf8")).not.toContain("assembled.zip");
  });
});

function policy(over: Partial<PolicyMaster>): PolicyMaster {
  return {
    id: "p1",
    name: "P",
    brand: "TECNO",
    policy_type: "imei_commission",
    beneficiary: "sr",
    funder: "brand",
    sr_route: "via_dealer",
    fixed_amount: 100,
    percent: 0,
    min_qty: 1,
    model: null,
    product_id: null,
    branch_id: null,
    starts_on: null,
    ends_on: null,
    sale_types: ["all"],
    stacking: false,
    active: true,
    slab: null,
    expected_days: 30,
    note: null,
    ...over,
  } as PolicyMaster;
}

describe("policy preview stacking tie-break (M5)", () => {
  it("equal non-stacking amounts: lower policy_id wins, like SQL", () => {
    const lines = computeAccrualPreview(
      [policy({ id: "zzz" }), policy({ id: "aaa" })],
      {
        branch_id: "b1",
        date: "2026-12-24",
        sale_type: "cash",
        items: [
          {
            sale_item_id: "i1",
            imei: "1",
            brand: "TECNO",
            model: null,
            product_id: null,
            price: 10000,
          },
        ],
      } as never,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]!.policy_id).toBe("aaa");
  });
});

describe("statement rows exclude reversed/rejected (M7)", () => {
  it("counts, totals and cashback ignore reversed/rejected", () => {
    const base = {
      brand: "TECNO",
      sr_user_id: "sr1",
      sr_name: "SR",
      retailer_id: null,
      retailer_name: null,
      customer_id: null,
      customer_name: null,
      amount: 100,
      settled_amount: 0,
      outstanding: 100,
      cashback_given: true,
    } as unknown as PolicyAccrual;
    const rows = statementRows(
      [
        { ...base, status: "pending" },
        { ...base, status: "reversed" },
        { ...base, status: "rejected" },
      ],
      "brand",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.accruals).toBe(1);
    expect(rows[0]!.total).toBe(100);
    expect(rows[0]!.cashback_given).toBe(100);
  });
});

describe("boss register বাকি + write-off (H2/M6)", () => {
  it("shapeCustomerDues labels the credit portion", () => {
    const { rows, total, creditTotal } = shapeCustomerDues(
      [
        {
          customer_id: "c1",
          name: "A",
          phone: "01",
          branch_id: "b1",
          due_count: 2,
          due_amount: 5000,
          overdue_count: 0,
          overdue_amount: 0,
          oldest_due_date: null,
          credit_amount: 3000,
          truncated: false,
        },
      ],
      () => "Branch",
    );
    expect(total).toBe(5000);
    expect(creditTotal).toBe(3000);
    expect(rows[0]!.creditDue).toBe(3000);
  });

  it("sales register due subtracts write-offs", () => {
    const { rows } = shapeSalesRegister(
      [
        {
          id: "s1",
          created_at: "2026-12-24T04:00:00Z",
          invoice_no: "INV-1",
          branch_id: "b1",
          sale_type: "customer_credit",
          payment_method: "cash",
          discount: 0,
          total: 10000,
          paid: 2000,
          status: "completed",
          customers: { name: "A", phone: "01" },
          sale_items: [],
        } as never,
      ],
      () => "Branch",
      new Map([["s1", 3000]]),
    );
    expect(rows[0]!.due).toBe(5000);
  });
});

describe("money query invalidation (M6/M8)", () => {
  it("policy and customer-due keys are money keys", () => {
    expect(isMoneyQueryKey(["policy-centre", "b1"])).toBe(true);
    expect(isMoneyQueryKey(["customer-due-centre"])).toBe(true);
    expect(isMoneyQueryKey(["pos-active-policies", "b1"])).toBe(true);
  });
});

describe("migration 0104 contract", () => {
  it("guards credit-sale inserts and credit_limit updates", () => {
    expect(mig).toContain("guard_credit_sale_insert");
    expect(mig).toContain("erp.customer_credit_create");
    expect(mig).toContain("erp.retailer_credit_op");
    expect(mig).toContain("guard_customer_credit_limit");
  });

  it("RLS hides customer-credit sales and collection rows from non-admins", () => {
    expect(mig).toContain("sale_type <> 'customer_credit'");
    expect(mig).toContain("category <> 'Customer due collection'");
  });

  it("grants policy role helpers to authenticated (POS preview)", () => {
    expect(mig).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.policy_has_role\(uuid, text\[\]\)\s+TO authenticated/,
    );
    expect(mig).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.policy_is_admin\(uuid\)\s+TO authenticated/,
    );
  });

  it("two-leg accruals, recognitions table, reserved categories", () => {
    expect(mig).toContain("brand_received_amount");
    expect(mig).toContain("paid_out_amount");
    expect(mig).toContain("policy_income_recognitions");
    expect(mig).toContain("'Customer due collection'");
    expect(mig).toContain("release_policy_claim_remainder");
    expect(mig).toContain("reclaim_rejected_accrual");
  });

  it("drops the old 7-arg bank receipt overload", () => {
    expect(mig).toContain(
      "DROP FUNCTION IF EXISTS public.record_policy_bank_receipt(\n  uuid, numeric, text, text, text, date, uuid)",
    );
  });

  it("Accounts page untouched marker: no accounts route in migration", () => {
    expect(mig).not.toContain("accounts.tsx");
  });
});
