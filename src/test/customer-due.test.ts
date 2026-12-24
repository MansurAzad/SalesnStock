import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ageingBucket,
  canAdminCustomerDue,
  canUseCustomerDue,
  canUseCustomerDueAtBranch,
  customerDueWhatsapp,
  dueNeedsOverride,
  fifoAllocations,
  shapeCustomerDueCentre,
  type CustomerDueInvoice,
} from "@/lib/customer-due";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES } from "@/lib/admin-backup";

const mig = readFileSync(
  join(process.cwd(), "drizzle/migrations/0101_customer_due_360.sql"),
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

describe("customer due: admins every branch, manager own branch (0108)", () => {
  it("allows super_admin and dealer_admin (every branch, full control)", () => {
    for (const role of ["super_admin", "dealer_admin"]) {
      expect(canUseCustomerDue([role])).toBe(true);
      expect(canAdminCustomerDue([role])).toBe(true);
      expect(canAccessMenu("customer-due", me([role]))).toBe(true);
      expect(
        canUseCustomerDueAtBranch({ roles: [role], branch_id: null }, "b9"),
      ).toBe(true);
    }
  });

  it("allows a branch manager for the own branch only", () => {
    expect(canUseCustomerDue(["branch_manager"])).toBe(true);
    expect(canAdminCustomerDue(["branch_manager"])).toBe(false);
    expect(canAccessMenu("customer-due", me(["branch_manager"]))).toBe(true);
    const mgr = { roles: ["branch_manager"], branch_id: "b1" };
    expect(canUseCustomerDueAtBranch(mgr, "b1")).toBe(true);
    expect(canUseCustomerDueAtBranch(mgr, "b2")).toBe(false);
    expect(canUseCustomerDueAtBranch(mgr, null)).toBe(false);
    expect(
      canUseCustomerDueAtBranch(
        { roles: ["branch_manager"], branch_id: null },
        "b1",
      ),
    ).toBe(false);
  });

  it("hides the menu from every other role", () => {
    for (const role of [
      "sales",
      "accountant",
      "auditor",
      "dealer_manager",
      "sr",
      "owner",
    ]) {
      expect(canUseCustomerDue([role])).toBe(false);
      expect(canAccessMenu("customer-due", me([role]))).toBe(false);
    }
    // Not grantable through extra_menus either.
    expect(
      canAccessMenu("customer-due", {
        roles: ["sales"],
        canWriteHq: false,
        menuGrants: ["customer-due"],
      }),
    ).toBe(false);
    expect(menuKeyForPath("/customer-due")).toBe("customer-due");
  });

  it("0101 migration keeps its original admin-only contract on record", () => {
    expect(mig).toContain("ARRAY['super_admin','dealer_admin']");
    expect(mig).toContain("customer_due_can_view_branch");
    expect(mig).toContain(
      "REVOKE ALL ON public.customer_collections",
    );
    expect(mig).not.toContain("daily_cash_reconciliation");
    expect(mig).not.toContain("accounts.tsx");
  });

  it("journal carries idx 101 and backup knows the new tables", () => {
    expect(journal.entries.find((e) => e.idx === 101)?.tag).toBe(
      "0101_customer_due_360",
    );
    expect(BACKUP_SCHEMA_VERSION).toBe(108);
    expect(BACKUP_TABLES).toHaveLength(92);
    for (const t of [
      "customer_collections",
      "customer_collection_allocations",
      "customer_due_followups",
      "customer_due_obligations",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
    }
    for (const t of [
      "customer_collections",
      "customer_collection_allocations",
      "customer_due_followups",
    ]) {
      expect(mig).toContain(`'${t}'`);
    }
    expect(mig).toContain("backup allowlist is not 85 tables");
  });
});

const inv = (
  partial: Partial<CustomerDueInvoice>,
): CustomerDueInvoice => ({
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

describe("FIFO allocation preview mirrors the server", () => {
  it("allocates oldest due date first, skipping pending cheques", () => {
    const rows = [
      inv({ sale_id: "new", invoice_no: "INV-2", due_date: "2026-12-20", due: 500 }),
      inv({
        sale_id: "old",
        invoice_no: "INV-1",
        due_date: "2026-11-01",
        due: 800,
        pending_cheque: 300,
      }),
    ];
    expect(fifoAllocations(rows, 700)).toEqual([
      { sale_id: "old", invoice_no: "INV-1", amount: 500 },
      { sale_id: "new", invoice_no: "INV-2", amount: 200 },
    ]);
  });

  it("refuses advance beyond open due", () => {
    expect(fifoAllocations([inv({ due: 100 })], 101)).toBeNull();
    expect(fifoAllocations([inv({ due: 100 })], 0)).toBeNull();
  });
});

describe("ageing and override rules", () => {
  it("buckets by days past due date", () => {
    const today = "2026-12-24";
    expect(ageingBucket("2026-12-24", today)).toBe("not_yet_due");
    expect(ageingBucket("2026-12-01", today)).toBe("age_1_30");
    expect(ageingBucket("2026-11-01", today)).toBe("age_31_60");
    expect(ageingBucket("2026-10-01", today)).toBe("age_61_90");
    expect(ageingBucket("2026-08-01", today)).toBe("age_over_90");
    expect(ageingBucket(null, today)).toBe("not_yet_due");
  });

  it("override when over limit or old due overdue; null limit = none", () => {
    expect(
      dueNeedsOverride({
        existingDue: 900,
        overdueDue: 0,
        newDue: 200,
        creditLimit: 1000,
      }),
    ).toBe(true);
    expect(
      dueNeedsOverride({
        existingDue: 0,
        overdueDue: 1,
        newDue: 10,
        creditLimit: null,
      }),
    ).toBe(true);
    expect(
      dueNeedsOverride({
        existingDue: 0,
        overdueDue: 0,
        newDue: 99999,
        creditLimit: null,
      }),
    ).toBe(false);
    expect(
      dueNeedsOverride({
        existingDue: 0,
        overdueDue: 0,
        newDue: 10,
        creditLimit: 0,
      }),
    ).toBe(true);
  });
});

describe("centre payload shaping stays JSON-safe", () => {
  it("coerces numeric strings and survives a JSON round trip", () => {
    const shaped = shapeCustomerDueCentre({
      today: "2026-12-24",
      summary: { total_due: "1500.50", overdue: "500", customers: 2 },
      customers: [
        {
          customer_id: "c1",
          name: "Rahim",
          phone: "01712345678",
          branch_id: "b1",
          branch_name: "TECNO Konabari",
          credit_limit: null,
          due: "1500.50",
          overdue: "500",
          pending_cheque: 0,
          invoice_count: 2,
          oldest_due_date: "2026-11-01",
          not_yet_due: "1000.50",
          age_1_30: 0,
          age_31_60: "500",
          age_61_90: 0,
          age_over_90: 0,
          kisti_due: 0,
        },
      ],
      invoices: [],
      collections: [],
      followups: [],
    });
    expect(shaped.summary.total_due).toBe(1500.5);
    expect(shaped.customers[0]!.due).toBe(1500.5);
    expect(JSON.parse(JSON.stringify(shaped))).toEqual(shaped);
    expect(shapeCustomerDueCentre(null).customers).toEqual([]);
    expect(shapeCustomerDueCentre({}).summary.total_due).toBe(0);
  });

  it("builds a WhatsApp reminder with due and overdue", () => {
    const link = customerDueWhatsapp(
      {
        name: "Rahim",
        phone: "01712345678",
        due: 1500,
        overdue: 500,
        oldest_due_date: "2026-11-01",
      },
      "TECNO Konabari",
    );
    expect(link).toContain("https://wa.me/8801712345678?text=");
    expect(decodeURIComponent(link ?? "")).toContain("1,500");
  });
});
