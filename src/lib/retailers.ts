import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllPages } from "@/lib/paginated-query";

// Dealer House 360° Phase 1: retailers + SR (Sales Representative)
// assignments. Reads come from the retailers / retailer_sr_assignments /
// sr_profiles / sr_brands tables under RLS (approvers + accountant /
// auditor / owner read all; an SR reads only retailers assigned to them
// and only their own assignment rows). Every write goes through a
// SECURITY DEFINER RPC that re-checks the approver role server-side, so
// the client gates below are display only.
//
// The generated Database type does not include these tables/RPCs yet, so
// the typed client's `.from()` / `.rpc()` would reject them at compile
// time. The untyped handle accepts any name; drop this cast after the
// types are regenerated post-apply (same pattern as full-crud-phase1).
const db = supabase as unknown as SupabaseClient;

// ---------------------------------------------------------------------------
// Types (mirror the Phase 1 migration contract)
// ---------------------------------------------------------------------------

export type RetailerStatus = "pending" | "active" | "hold" | "blocked";
export type RetailerApprovalStatus = "pending" | "approved" | "rejected";

export type Retailer = {
  id: string;
  shop_name: string;
  owner_name: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  area: string | null;
  trade_licence: string | null;
  nid: string | null;
  credit_limit: number;
  discount_pct: number;
  payment_days: number;
  status: RetailerStatus;
  approval_status: RetailerApprovalStatus;
  approved_by: string | null;
  approved_at: string | null;
  rejection_reason: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

export type SrProfile = {
  user_id: string;
  territory: string | null;
  commission_pct: number;
  active: boolean;
  created_at: string;
  updated_at: string;
};

export type SrBrand = {
  user_id: string;
  brand: string;
  created_at: string;
};

export type RetailerSrAssignment = {
  id: string;
  retailer_id: string;
  sr_user_id: string;
  brand: string;
  opening_due: number;
  active: boolean;
  assigned_by: string | null;
  created_at: string;
  updated_at: string;
};

/** A user holding the 'sr' role, for the assignment/profile pickers. */
export type SrUser = {
  id: string;
  full_name: string | null;
  email: string | null;
  branch_id: string | null;
};

export type RetailerInput = {
  shop_name: string;
  owner_name: string;
  phone: string;
  email: string;
  address: string;
  area: string;
  trade_licence: string;
  nid: string;
  credit_limit: number;
  discount_pct: number;
  payment_days: number;
  notes: string;
};

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

/** Who may create/edit/approve retailers, assign SRs and edit SR profiles. */
export const RETAILER_APPROVER_ROLES = ["super_admin", "dealer_admin", "dealer_manager"] as const;

/** Who reads every retailer/assignment (approvers + accountant/auditor/owner). */
export const RETAILER_READER_ROLES = [
  ...RETAILER_APPROVER_ROLES,
  "accountant",
  "auditor",
  "owner",
] as const;

export function isRetailerApprover(roles: readonly string[]): boolean {
  return roles.some((role) => (RETAILER_APPROVER_ROLES as readonly string[]).includes(role));
}

export function isRetailerReader(roles: readonly string[]): boolean {
  return roles.some((role) => (RETAILER_READER_ROLES as readonly string[]).includes(role));
}

// ---------------------------------------------------------------------------
// Validation — returns English messages; the page runs them through t().
// The RPCs re-validate server-side; this only gives a clear message first.
// ---------------------------------------------------------------------------

/** Flexible phone check: optional +, 7–15 digits, spaces/dashes ignored. */
export function isValidPhone(phone: string): boolean {
  return /^\+?\d{7,15}$/.test(phone.replace(/[\s()-]/g, ""));
}

export function validateRetailerInput(input: RetailerInput): string[] {
  const errors: string[] = [];
  if (!input.shop_name.trim()) errors.push("Shop name is required");
  if (!input.owner_name.trim()) errors.push("Owner name is required");
  if (!input.phone.trim()) errors.push("Phone is required");
  else if (!isValidPhone(input.phone)) errors.push("Enter a valid phone number");
  if (input.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim()))
    errors.push("Enter a valid email address");
  if (!Number.isFinite(input.credit_limit) || input.credit_limit < 0)
    errors.push("Credit limit cannot be negative");
  if (!Number.isFinite(input.discount_pct) || input.discount_pct < 0 || input.discount_pct > 100)
    errors.push("Discount must be between 0 and 100 percent");
  if (
    !Number.isFinite(input.payment_days) ||
    !Number.isInteger(input.payment_days) ||
    input.payment_days < 0 ||
    input.payment_days > 365
  )
    errors.push("Payment days must be a whole number between 0 and 365");
  return errors;
}

export function validateSrProfileInput(input: {
  commission_pct: number;
  brands: string[];
}): string[] {
  const errors: string[] = [];
  if (
    !Number.isFinite(input.commission_pct) ||
    input.commission_pct < 0 ||
    input.commission_pct > 100
  )
    errors.push("Commission must be between 0 and 100 percent");
  if (input.brands.some((brand) => !brand.trim())) errors.push("Brand names cannot be blank");
  return errors;
}

export function validateAssignmentInput(input: { brand: string; opening_due: number }): string[] {
  const errors: string[] = [];
  if (!input.brand.trim()) errors.push("Brand is required");
  if (!Number.isFinite(input.opening_due) || input.opening_due < 0)
    errors.push("Opening due cannot be negative");
  return errors;
}

/** Split the SR-profile brands text (comma / newline separated), deduped. */
export function parseBrandsText(text: string): string[] {
  const seen = new Set<string>();
  const brands: string[] = [];
  for (const part of text.split(/[,\n]/)) {
    const brand = part.trim();
    if (!brand || seen.has(brand.toLowerCase())) continue;
    seen.add(brand.toLowerCase());
    brands.push(brand);
  }
  return brands;
}

// ---------------------------------------------------------------------------
// Assignment helpers (SR isolation is enforced by RLS; these keep the UI
// honest even if a wider row set ever reaches the client)
// ---------------------------------------------------------------------------

/** Only this SR's own assignment rows — never another SR's. */
export function myAssignments(
  assignments: readonly RetailerSrAssignment[],
  userId: string,
): RetailerSrAssignment[] {
  return assignments.filter((a) => a.sr_user_id === userId);
}

/**
 * The assignment rows a viewer may see: readers (approvers, accountant,
 * auditor, owner) see all; anyone else — an SR — sees only their own.
 */
export function visibleAssignments(
  assignments: readonly RetailerSrAssignment[],
  viewer: { id: string; roles: readonly string[] },
): RetailerSrAssignment[] {
  if (isRetailerReader(viewer.roles)) return [...assignments];
  return myAssignments(assignments, viewer.id);
}

/** Active opening-due total per SR user id. */
export function openingDueTotalsPerSr(
  assignments: readonly RetailerSrAssignment[],
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const a of assignments) {
    if (!a.active) continue;
    totals.set(a.sr_user_id, (totals.get(a.sr_user_id) ?? 0) + Number(a.opening_due || 0));
  }
  return totals;
}

/** Active opening-due total for one retailer (visible rows only). */
export function retailerOpeningDue(
  assignments: readonly RetailerSrAssignment[],
  retailerId: string,
): number {
  return assignments
    .filter((a) => a.retailer_id === retailerId && a.active)
    .reduce((sum, a) => sum + Number(a.opening_due || 0), 0);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function fetchRetailers(): Promise<Retailer[]> {
  return fetchAllPages(
    db.from("retailers").select("*").order("shop_name").order("created_at"),
    1000,
    { tiebreaker: "id" },
  ) as Promise<Retailer[]>;
}

export async function fetchRetailerAssignments(): Promise<RetailerSrAssignment[]> {
  return fetchAllPages(
    db.from("retailer_sr_assignments").select("*").order("brand").order("created_at"),
    1000,
    { tiebreaker: "id" },
  ) as Promise<RetailerSrAssignment[]>;
}

export async function fetchSrProfiles(): Promise<SrProfile[]> {
  return fetchAllPages(db.from("sr_profiles").select("*").order("created_at"), 1000, {
    tiebreaker: "user_id",
  }) as Promise<SrProfile[]>;
}

export async function fetchSrBrands(): Promise<SrBrand[]> {
  return fetchAllPages(db.from("sr_brands").select("*").order("brand"), 1000, {
    tiebreaker: "user_id",
  }) as Promise<SrBrand[]>;
}

/** Users holding the 'sr' role (user_roles + profiles), for the pickers. */
export async function fetchSrUsers(): Promise<SrUser[]> {
  const { data: roleRows, error: rolesError } = await supabase
    .from("user_roles")
    .select("user_id")
    .eq("role", "sr" as never);
  if (rolesError) throw rolesError;
  const ids = [...new Set((roleRows ?? []).map((r) => r.user_id))];
  if (ids.length === 0) return [];
  const profiles = await fetchAllPages(
    supabase
      .from("profiles")
      .select("id,full_name,email,branch_id")
      .in("id", ids)
      .order("full_name"),
    1000,
    { tiebreaker: "id" },
  );
  return profiles as SrUser[];
}

/** Brand names known to the business: branch brands + product brands. */
export async function fetchBrandNames(): Promise<string[]> {
  const [branches, products] = await Promise.all([
    fetchAllPages(supabase.from("branches").select("id,brand").order("brand"), 1000, {
      tiebreaker: "id",
    }),
    fetchAllPages(supabase.from("products").select("id,brand").order("brand"), 1000, {
      tiebreaker: "id",
    }),
  ]);
  const seen = new Map<string, string>();
  for (const row of [...branches, ...products]) {
    const brand = (row as { brand: string | null }).brand?.trim();
    if (brand && !seen.has(brand.toLowerCase())) seen.set(brand.toLowerCase(), brand);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------------------
// Writes — approver-only RPCs (server re-checks the role)
// ---------------------------------------------------------------------------

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data as T;
}

const orNull = (value: string) => value.trim() || null;

/** Create (id null → pending approval) or edit a retailer. Returns its id. */
export function upsertRetailer(id: string | null, input: RetailerInput): Promise<string> {
  return rpc<string>("upsert_retailer", {
    _id: id,
    _shop_name: input.shop_name.trim(),
    _owner_name: orNull(input.owner_name),
    _phone: orNull(input.phone),
    _email: orNull(input.email),
    _address: orNull(input.address),
    _area: orNull(input.area),
    _trade_licence: orNull(input.trade_licence),
    _nid: orNull(input.nid),
    _credit_limit: input.credit_limit,
    _discount_pct: input.discount_pct,
    _payment_days: input.payment_days,
    _notes: orNull(input.notes),
  });
}

export function setRetailerApproval(
  retailerId: string,
  approve: boolean,
  reason: string | null,
): Promise<void> {
  return rpc<void>("set_retailer_approval", {
    _retailer: retailerId,
    _approve: approve,
    _reason: reason?.trim() || null,
  });
}

export function setRetailerStatus(
  retailerId: string,
  status: "active" | "hold" | "blocked",
): Promise<void> {
  return rpc<void>("set_retailer_status", { _retailer: retailerId, _status: status });
}

/** Assign (or reactivate/update) an SR for one brand of a retailer. */
export function assignRetailerSr(
  retailerId: string,
  srUserId: string,
  brand: string,
  openingDue: number,
): Promise<string> {
  return rpc<string>("assign_retailer_sr", {
    _retailer: retailerId,
    _sr: srUserId,
    _brand: brand.trim(),
    _opening_due: openingDue,
  });
}

export function unassignRetailerSr(assignmentId: string): Promise<void> {
  return rpc<void>("unassign_retailer_sr", { _assignment: assignmentId });
}

export function upsertSrProfile(
  userId: string,
  input: { territory: string; commission_pct: number; brands: string[]; active: boolean },
): Promise<void> {
  return rpc<void>("upsert_sr_profile", {
    _user: userId,
    _territory: orNull(input.territory),
    _commission_pct: input.commission_pct,
    _brands: input.brands,
    _active: input.active,
  });
}
