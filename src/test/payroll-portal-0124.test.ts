import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  attendanceDeduction,
  canManagePayroll,
  canManagePortal,
  canViewPayroll,
  payrollNet,
} from "@/lib/payroll-portal";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import {
  BACKUP_SCHEMA_VERSION,
  BACKUP_TABLES,
  BACKUP_TABLE_SINCE,
  RESET_SCOPE_TABLES,
} from "@/lib/admin-backup";
import migRaw from "../../drizzle/migrations/0124_payroll_retailer_portal_360.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";
import pageRaw from "../routes/_authenticated/payroll.tsx?raw";
import portalRaw from "../routes/retailer-portal.$token.tsx?raw";
import i18nRaw from "../lib/i18n.tsx?raw";

const mig = migRaw.toLowerCase();

describe("0124 payroll privacy + math", () => {
  it("dealer manager/sales/SR get no payroll; BM view only", () => {
    expect(canViewPayroll(["dealer_manager"])).toBe(false);
    expect(canViewPayroll(["sales"])).toBe(false);
    expect(canViewPayroll(["sr"])).toBe(false);
    expect(canViewPayroll(["branch_manager"])).toBe(true);
    expect(canManagePayroll(["branch_manager"])).toBe(false);
    expect(canManagePayroll(["accountant"])).toBe(true);
    expect(canManagePortal(["dealer_manager"])).toBe(true);
    const me = (roles: string[]) => ({ roles, canWriteHq: false, menuGrants: [] });
    expect(canAccessMenu("payroll", me(["dealer_manager"]))).toBe(false);
    expect(canAccessMenu("payroll", me(["branch_manager"]))).toBe(true);
    expect(menuKeyForPath("/payroll")).toBe("payroll");
  });

  it("net excludes commission reference; attendance deduction basic/30", () => {
    expect(
      payrollNet({
        gross: 37000,
        other_allowance: 0,
        attendance_deduction: 2000,
        fixed_deduction: 500,
        advance_deduction: 4000,
        loan_deduction: 0,
        other_deduction: 0,
      }),
    ).toBe(30500);
    expect(attendanceDeduction(30000, 2, 1, false)).toBe(2000);
    expect(attendanceDeduction(30000, 2, 1, true)).toBe(3000);
  });
});

describe("0124 migration guards", () => {
  it("payroll + portal tables/RPCs, hashed token, retailer price only", () => {
    for (const t of [
      "employee_salary_structures",
      "employee_advances",
      "payroll_runs",
      "payroll_lines",
      "retailer_portal_tokens",
      "retailer_portal_access_log",
    ])
      expect(mig).toContain(`create table if not exists public.${t}`);
    for (const fn of [
      "pay8_centre",
      "pay8_structure_upsert",
      "pay8_advance_give",
      "pay8_generate",
      "pay8_line_edit",
      "pay8_approve",
      "pay8_pay",
      "pay8_void",
      "portal8_token_create",
      "portal8_token_revoke",
      "portal8_view",
      "portal8_place_order",
    ])
      expect(mig).toContain(`function public.${fn}`);
    expect(mig).toContain("token_hash");
    expect(mig).toContain("sha256");
    expect(mig).toContain("commission_reference");
    expect(mig).toContain("only super admin can approve payroll");
    expect(mig).toContain("pending_approval");
    // portal view must not select dealer price / cost
    const view = mig.slice(mig.indexOf("function public.portal8_view"));
    expect(view.slice(0, view.indexOf("portal8_place_order"))).not.toContain("dealer_price");
    expect(mig).toContain("backup tables % <> 138");
    const journal = JSON.parse(journalRaw) as { entries: { tag: string }[] };
    expect(journal.entries.map((e) => e.tag)).toContain("0126_policy_helper_execute_grants");
  });

  it("backup grows to 138 tables, schema 124", () => {
    expect(BACKUP_SCHEMA_VERSION).toBe(127);
    expect(BACKUP_TABLES).toHaveLength(146);
    for (const t of [
      "employee_salary_structures",
      "employee_advances",
      "payroll_runs",
      "payroll_lines",
      "retailer_portal_tokens",
      "retailer_portal_access_log",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(124);
      expect(RESET_SCOPE_TABLES.operational).toContain(t);
    }
  });

  it("pages + Bangla exist; Accounts/Daily Cash byte-identical", () => {
    expect(pageRaw).toContain("Monthly payroll run");
    expect(pageRaw).toContain("Retailer self-service link");
    expect(portalRaw).toContain("Send order request");
    expect(i18nRaw).toContain("বেতন ও রিটেইলার পোর্টাল");
    const sha = (p: string) =>
      createHash("sha256")
        .update(readFileSync(join(process.cwd(), p)))
        .digest("hex");
    expect(sha("src/routes/_authenticated/accounts.tsx")).toBe(
      "ba7e95d4f28ecf414f9201825ba5d3f59fd89fc52f5eb5b5e63c7cbfa5b2fb76",
    );
    expect(sha("src/components/DailyCash.tsx")).toBe(
      "423df50733c895e0b1a5df4b458e2bc305261ffea2d6941f3a6e229582eaed38",
    );
  });
});
