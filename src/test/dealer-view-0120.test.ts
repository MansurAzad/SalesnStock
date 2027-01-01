import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  ageingRows,
  ageingTotal,
  canOpenDealerView,
  dealerPolicyExcelRows,
  isDealerViewReadOnly,
  isDealerViewSuperAdmin,
  type DealerPolicyView,
} from "@/lib/dealer-view";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import { canViewAccounting, canManageBooks, canManageCapital } from "@/lib/full-accounting";
import { canUsePolicyCentre, isPolicyAdmin, shapePolicyCentre } from "@/lib/policy-incentive";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES } from "@/lib/admin-backup";
import mig from "../../drizzle/migrations/0120_dealer_manager_readonly_view.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import pageRaw from "../routes/_authenticated/dealer-view.tsx?raw";
import libRaw from "../lib/dealer-view.ts?raw";

describe("dealer manager read-only view roles", () => {
  it("only dealer_manager + super_admin preview may open it", () => {
    expect(canOpenDealerView(["dealer_manager"])).toBe(true);
    expect(canOpenDealerView(["super_admin"])).toBe(true);
    for (const role of [
      "dealer_admin",
      "branch_manager",
      "sr",
      "sales",
      "accountant",
      "auditor",
      "owner",
    ])
      expect(canOpenDealerView([role])).toBe(false);
    expect(isDealerViewReadOnly(["dealer_manager"])).toBe(true);
    expect(isDealerViewSuperAdmin(["dealer_manager"])).toBe(false);
    expect(isDealerViewSuperAdmin(["super_admin"])).toBe(true);
  });

  it("menu access follows the same bound, never extra_menus", () => {
    const user = (roles: string[]) => ({
      roles,
      canWriteHq: false,
      menuGrants: ["dealer-view"],
    });
    expect(canAccessMenu("dealer-view", user(["dealer_manager"]))).toBe(true);
    expect(canAccessMenu("dealer-view", user(["super_admin"]))).toBe(true);
    for (const role of ["branch_manager", "sr", "sales", "dealer_admin", "owner"])
      expect(canAccessMenu("dealer-view", user([role]))).toBe(false);
    expect(menuKeyForPath("/dealer-view")).toBe("dealer-view");
  });

  it("existing accounting/policy client gates are unchanged", () => {
    // The Accounting and Policy centre pages keep their old gates;
    // the Dealer Manager reads through the new view only.
    expect(canViewAccounting(["dealer_manager"])).toBe(false);
    expect(canManageBooks(["dealer_manager"])).toBe(false);
    expect(canManageCapital(["dealer_manager"])).toBe(false);
    expect(canUsePolicyCentre(["dealer_manager"])).toBe(false);
    expect(isPolicyAdmin(["dealer_manager"])).toBe(false);
    expect(
      canAccessMenu("accounting", { roles: ["dealer_manager"], canWriteHq: false, menuGrants: [] }),
    ).toBe(false);
    expect(
      canAccessMenu("policy-incentive", {
        roles: ["dealer_manager"],
        canWriteHq: false,
        menuGrants: [],
      }),
    ).toBe(false);
    expect(
      canAccessMenu("policy-incentive", {
        roles: ["branch_manager"],
        canWriteHq: false,
        menuGrants: [],
      }),
    ).toBe(true);
    expect(
      canAccessMenu("policy-incentive", { roles: ["sr"], canWriteHq: false, menuGrants: [] }),
    ).toBe(true);
  });
});

describe("dealer policy view shaping + export", () => {
  const view = {
    ...shapePolicyCentre({
      today: "2026-12-28",
      from: "2026-12-01",
      to: "2026-12-28",
      is_admin: false,
      summary: {
        brand_receivable: "150000",
        sr_payable: 20000,
        retailer_payable: 5000,
        pending_count: 7,
        ageing: { d0_30: 100000, d31_60: 30000, d61_90: 15000, d90_plus: 5000 },
        by_brand: [{ brand: "TECNO", receivable: 150000, accruals: 7 }],
      },
      profit: { revenue: 900000, cogs: 700000 },
      policies: [],
      accruals: [],
      claims: [],
    }),
    read_only: true,
  } as DealerPolicyView;

  it("ageing buckets are plain and total to the receivable", () => {
    expect(ageingRows(view.summary).map((r) => r.label)).toEqual([
      "0–30 days",
      "31–60 days",
      "61–90 days",
      "Over 90 days",
    ]);
    expect(ageingTotal(view.summary)).toBe(150000);
    expect(view.is_admin).toBe(false);
    expect(view.summary.brand_receivable).toBe(150000);
  });

  it("excel export carries summary, ageing and brand rows", () => {
    const sheets = dealerPolicyExcelRows(view);
    expect(sheets.map((s) => s.name)).toEqual(["Policy summary", "Policies", "Accruals", "Claims"]);
    const flat = JSON.stringify(sheets);
    expect(flat).toContain("Brand will pay (receivable)");
    expect(flat).toContain("TECNO");
    expect(flat).toContain("Over 90 days");
  });
});

describe("0120 migration contract", () => {
  it("toggle defaults ON, super-admin-only setter, audit-logged", () => {
    expect(mig).toContain("dealer_manager_readonly_view");
    expect(mig).toContain("boolean NOT NULL DEFAULT true");
    expect(mig).toContain("set_dealer_manager_view_enabled");
    expect(mig).toContain("Only Super Admin can change the Dealer Manager view setting");
    expect(mig).toContain("'dealer_manager_view_toggle'");
    expect(mig).toContain("dealer_manager_readonly_view = true");
  });

  it("accounting read widened only through acct_can_view + toggle", () => {
    expect(mig).toContain("CREATE OR REPLACE FUNCTION public.acct_can_view");
    expect(mig).toContain("public.has_role(_uid, 'dealer_manager')");
    expect(mig).toContain("public.dm_view_enabled()");
    // Write helpers are never redefined in this migration.
    expect(mig).not.toContain("CREATE OR REPLACE FUNCTION public.acct_can_manage_books");
    expect(mig).not.toContain("CREATE OR REPLACE FUNCTION public.acct_can_manage_capital");
    expect(mig).not.toContain("CREATE OR REPLACE FUNCTION public.policy_is_admin");
    expect(mig).not.toContain("CREATE OR REPLACE FUNCTION public.policy_centre");
  });

  it("policy read RPC is guarded and contains no writes", () => {
    const start = mig.indexOf("CREATE OR REPLACE FUNCTION public.dealer_manager_policy_view(");
    const end = mig.indexOf(
      "-- ------------------------------------------------- reset scopes",
      start,
    );
    const fn = mig.slice(start, end);
    expect(fn).toContain("dm_view_can_open(auth.uid())");
    expect(fn).toContain("'is_admin', false");
    expect(fn).toContain("'read_only', true");
    expect(fn).not.toMatch(/INSERT INTO|UPDATE public\.|DELETE FROM/);
    // Bank account stays masked to last 4, like policy_centre.
    expect(fn).toContain("right(");
  });

  it("no new table in 0120; backup/schema moved on with 0121", () => {
    expect(mig).not.toContain("CREATE TABLE");
    expect(BACKUP_TABLES.length).toBe(146);
    expect(BACKUP_SCHEMA_VERSION).toBe(127);
    const entries = (journal as { entries: { idx: number; tag: string }[] }).entries;
    const at = entries.findIndex((e) => e.idx === 120);
    expect(entries[at]).toMatchObject({
      idx: 120,
      tag: "0120_dealer_manager_readonly_view",
    });
  });

  it("page and lib expose no write action except the super-admin toggle", () => {
    for (const banned of [
      "upsertPolicy",
      "cancelPolicy",
      "settle_policy",
      "approve_income",
      "create_policy_claim",
      "record_policy_bank_receipt",
      "saveJournalEntry",
      "saveCapitalEntry",
      "saveChartAccount",
      "deleteAccountingEntry",
      "acct_save_",
      "acct_delete_entry",
    ]) {
      expect(pageRaw).not.toContain(banned);
      expect(libRaw).not.toContain(banned);
    }
    expect(pageRaw).toContain("Read-only — nothing can be changed from this page");
    expect(libRaw).toContain("set_dealer_manager_view_enabled");
  });

  it("brand-shop Accounts page is byte-identical", () => {
    const sha = createHash("sha256").update(accountsRaw).digest("hex");
    expect(sha.startsWith("ba7e95d4")).toBe(true);
  });
});
