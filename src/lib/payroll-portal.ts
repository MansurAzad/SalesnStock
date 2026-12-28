/**
 * Package 8b (0124): payroll detail + retailer self-service.
 * Payroll privacy: super/dealer admin + accountant manage,
 * owner/auditor read, branch manager own-branch staff only,
 * dealer manager/sales/SR none. SR commission is a reference
 * amount only — never added to net pay (no double pay).
 * Retailer portal uses a hashed, expiring, revocable token;
 * retailer price only, never dealer price or cost.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

const db = supabase as unknown as SupabaseClient;

export function canViewPayroll(roles: string[]): boolean {
  return roles.some((r) =>
    ["super_admin", "dealer_admin", "accountant", "owner", "auditor", "branch_manager"].includes(r),
  );
}
export function canManagePayroll(roles: string[]): boolean {
  return roles.some((r) => ["super_admin", "dealer_admin", "accountant"].includes(r));
}
export function canManagePortal(roles: string[]): boolean {
  return roles.some((r) => ["super_admin", "dealer_admin", "dealer_manager"].includes(r));
}

export type PayrollLine = {
  id: string;
  employee_id: string;
  employee_name: string;
  designation: string | null;
  payslip_no: string;
  basic_salary: number;
  allowances: number;
  gross: number;
  present_days: number;
  absent_days: number;
  leave_days: number;
  attendance_deduction: number;
  fixed_deduction: number;
  advance_deduction: number;
  loan_deduction: number;
  other_deduction: number;
  other_allowance: number;
  commission_reference: number;
  net: number;
  method: string;
  reference: string | null;
};

export type PayrollRun = {
  id: string;
  branch_id: string;
  branch_name: string;
  period: string;
  status: string;
  leave_deduct: boolean;
  total_gross: number;
  total_deductions: number;
  total_net: number;
  note: string | null;
  created_at: string;
  lines: PayrollLine[];
};

export type Pay8Centre = {
  can_manage: boolean;
  is_super: boolean;
  can_portal: boolean;
  branches: { id: string; name: string; code: string }[];
  employees: {
    id: string;
    name: string;
    phone: string | null;
    designation: string | null;
    branch_id: string;
    branch_name: string;
    salary: number;
    active: boolean;
    structure: {
      basic_salary: number;
      house_allowance: number;
      transport_allowance: number;
      other_allowance: number;
      fixed_deduction: number;
      payment_method: string;
      payment_reference: string | null;
    } | null;
    advance_balance: number;
  }[];
  advances: {
    id: string;
    employee_name: string;
    amount: number;
    balance: number;
    method: string;
    status: string;
    given_on: string;
  }[];
  runs: PayrollRun[];
  portal_tokens: {
    id: string;
    retailer_id: string;
    retailer_name: string;
    label: string | null;
    expires_at: string;
    revoked_at: string | null;
    last_used_at: string | null;
    access_count: number;
    created_at: string;
  }[];
  retailers: {
    id: string;
    shop_name: string;
    phone: string;
    approval_status: string;
  }[];
};

async function rpc<T>(name: string, p: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, { p });
  if (error) throw new Error(error.message);
  return data as T;
}

export const fetchPay8Centre = (branchId?: string) =>
  rpc<Pay8Centre>("pay8_centre", branchId ? { branch_id: branchId } : {});
export const upsertSalaryStructure = (p: Record<string, unknown>) =>
  rpc("pay8_structure_upsert", p);
export const giveAdvance = (p: Record<string, unknown>) => rpc("pay8_advance_give", p);
export const generatePayroll = (p: Record<string, unknown>) => rpc("pay8_generate", p);
export const editPayrollLine = (p: Record<string, unknown>) => rpc("pay8_line_edit", p);
export const approvePayroll = (runId: string) => rpc("pay8_approve", { run_id: runId });
export const payPayroll = (runId: string) => rpc("pay8_pay", { run_id: runId });
export const voidPayroll = (runId: string, reason: string) =>
  rpc("pay8_void", { run_id: runId, reason });
export const createPortalToken = (p: Record<string, unknown>) =>
  rpc<{ id: string; token: string; path: string; expires_at: string }>("portal8_token_create", p);
export const revokePortalToken = (tokenId: string) =>
  rpc("portal8_token_revoke", { token_id: tokenId });

export type PortalView = {
  company: string;
  retailer: {
    id: string;
    shop_name: string;
    owner_name: string | null;
    phone: string;
    area: string | null;
    credit_limit: number;
    payment_days: number;
    status: string;
  };
  expires_at: string;
  assignments: {
    id: string;
    brand: string;
    sr_name: string | null;
    balance: number;
    active: boolean;
  }[];
  total_balance: number;
  ledger: {
    entry_type: string;
    debit: number;
    credit: number;
    balance_after: number;
    entry_date: string;
    note: string | null;
    brand: string | null;
  }[];
  invoices: {
    id: string;
    invoice_no: string;
    total: number;
    paid: number;
    due: number;
    status: string;
    created_at: string;
  }[];
  receipts: {
    receipt_no: string;
    amount: number;
    method: string;
    cheque_status: string;
    status: string;
    collected_on: string;
  }[];
  orders: {
    id: string;
    order_no: string;
    brand: string;
    status: string;
    total: number;
    order_date: string;
    lines: {
      product_label: string;
      qty_ordered: number;
      unit_price: number;
      qty_delivered: number;
    }[];
  }[];
  price_list: {
    product_id: string;
    brand: string;
    model: string;
    variant: string | null;
    kind: string;
    retailer_price: number;
    retail_price: number;
  }[];
};

export const fetchPortalView = (token: string) => rpc<PortalView>("portal8_view", { token });
export const placePortalOrder = (p: Record<string, unknown>) =>
  rpc<{ order_no: string; status: string; total: number }>("portal8_place_order", p);

/** Net pay never includes the commission reference. */
export function payrollNet(line: {
  gross: number;
  other_allowance: number;
  attendance_deduction: number;
  fixed_deduction: number;
  advance_deduction: number;
  loan_deduction: number;
  other_deduction: number;
}): number {
  return Math.max(
    line.gross +
      line.other_allowance -
      line.attendance_deduction -
      line.fixed_deduction -
      line.advance_deduction -
      line.loan_deduction -
      line.other_deduction,
    0,
  );
}

export function attendanceDeduction(
  basic: number,
  absentDays: number,
  leaveDays: number,
  leaveDeduct: boolean,
): number {
  const days = absentDays + (leaveDeduct ? leaveDays : 0);
  return Math.round(((basic / 30) * days + Number.EPSILON) * 100) / 100;
}
