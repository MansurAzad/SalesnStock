import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllPages } from "@/lib/paginated-query";

export const taka = (n: number | string | null | undefined) => {
  const v = Number(n ?? 0);
  // A negative amount reads "-৳31,832.77", never "৳-31,832.77" — the
  // minus sign goes before the currency sign, as in bookkeeping.
  const body = Math.abs(v).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  return v < 0 ? `-৳${body}` : `৳${body}`;
};

export const HQ_WRITE = ["super_admin", "dealer_admin"];

/**
 * Boss dashboard roles (verified against the app_role enum in
 * drizzle/migrations/0000_migration.sql, extended by 0059 with 'owner'
 * and by the Dealer House 360° Phase 1 migration with 'sr' and
 * 'dealer_manager'). There is no 'dealer_house_admin' role — the Dealer
 * House Admin is 'dealer_admin' (see roleLabel below). Exactly these six
 * roles may see the boss dashboard; branch_manager, sales and sr never
 * do. The owner is read-only by construction (see canAccessMenu below
 * and migration 0060: the owner is in no write-side role list).
 */
export const BOSS_ROLES = [
  "super_admin",
  "dealer_admin",
  "dealer_manager",
  "auditor",
  "accountant",
  "owner",
] as const;

export function canAccessBoss(roles: readonly string[]): boolean {
  return roles.some((role) => (BOSS_ROLES as readonly string[]).includes(role));
}

/**
 * Manager shop report roles: EXACTLY 'branch_manager'. A brand-shop
 * manager sees ONLY their own branch's sales/cash/dues report (see
 * managerReportBranch below) — never the boss dashboard, never another
 * branch, never profit. HQ writers, auditor, accountant, owner and
 * sales never qualify: the report is for the person who runs one shop.
 * It is not grantable through extra_menus either (see canAccessMenu).
 */
export const MANAGER_REPORT_ROLES = ["branch_manager"] as const;

export function canAccessManagerReport(roles: readonly string[]): boolean {
  return roles.some((role) => (MANAGER_REPORT_ROLES as readonly string[]).includes(role));
}

/**
 * The one branch a manager's report is scoped to: their own
 * profiles.branch_id, and only when they hold the branch_manager role.
 * Returns null for anyone else and for a branch_manager with no branch
 * assigned — the report page fails closed on null (a clear message, no
 * data, never another branch). Every manager fetch takes this id and
 * filters `.eq("branch_id", id)`; RLS (can_access_branch) and the
 * SECURITY DEFINER RPCs enforce the same bound server-side.
 */
export function managerReportBranch(me: {
  roles: string[];
  branch_id: string | null;
}): string | null {
  if (!canAccessManagerReport(me.roles)) return null;
  return me.branch_id;
}

export const MENU_ACCESS_OPTIONS = [
  { key: "dashboard", label: "Dashboard" },
  { key: "pos", label: "POS" },
  { key: "inventory", label: "Inventory" },
  { key: "purchases", label: "Purchases" },
  { key: "transfers", label: "Transfers" },
  { key: "sales", label: "Sales" },
  { key: "customers", label: "Customers" },
  { key: "retailers", label: "Retailers" },
  { key: "installments", label: "Installments" },
  { key: "accounts", label: "Accounts" },
  { key: "expenses", label: "Expenses" },
  { key: "finance", label: "Finance" },
  { key: "employees", label: "Employees" },
  { key: "labels", label: "Labels" },
  { key: "reports", label: "Reports" },
  { key: "insights", label: "AI insights" },
  { key: "sync", label: "Offline sync" },
] as const;

export type MenuKey =
  | (typeof MENU_ACCESS_OPTIONS)[number]["key"]
  | "branches"
  | "users"
  | "audit"
  | "settings"
  | "boss"
  | "accounting"
  | "my-shop-report"
  | "nightly-reports"
  | "customer-due"
  | "policy-incentive"
  | "price-list"
  | "claims"
  | "sales-orders"
  | "sr-field"
  | "sr-consignment"
  | "bank-recon"
  | "dealer-view"
  | "vat-mushak"
  | "whatsapp"
  | "stock-extras"
  | "payroll";

export const ROLE_MENU_DEFAULTS: Record<string, readonly MenuKey[]> = {
  branch_manager: [
    "dashboard",
    "pos",
    "inventory",
    "purchases",
    "transfers",
    "sales",
    "customers",
    "installments",
    "accounts",
    "expenses",
    "finance",
    "employees",
    "labels",
    "reports",
    "sync",
  ],
  sales: ["dashboard", "pos", "inventory", "sales", "customers", "installments", "labels", "sync"],
  accountant: [
    "dashboard",
    "inventory",
    "purchases",
    "sales",
    "customers",
    "retailers",
    "installments",
    "accounts",
    "expenses",
    "finance",
    "employees",
    "reports",
    "insights",
    "sync",
  ],
  auditor: [
    "dashboard",
    "inventory",
    "purchases",
    "transfers",
    "sales",
    "customers",
    "retailers",
    "installments",
    "accounts",
    "expenses",
    "finance",
    "employees",
    "reports",
    "insights",
    "sync",
  ],
  // Dealer Manager: broad dealer-house access including retailers and
  // the boss dashboard (BOSS_ROLES) — but no admin-only menus (branches,
  // users, audit, settings stay HQ-only via ADMIN_ONLY_MENUS below).
  dealer_manager: [
    "dashboard",
    "pos",
    "inventory",
    "purchases",
    "transfers",
    "sales",
    "customers",
    "retailers",
    "installments",
    "accounts",
    "expenses",
    "finance",
    "employees",
    "labels",
    "reports",
    "insights",
    "sync",
  ],
  // An SR sees only their own retailers (RLS scopes the rows to their
  // assignments) — nothing else.
  sr: ["retailers"],
  // The owner sees the boss dashboard and nothing else — no clutter.
  // (The nightly settings page is reached from the boss dashboard, not
  // from a menu entry; see canAccessMenu below.)
  owner: ["boss"],
};

const ADMIN_ONLY_MENUS: readonly MenuKey[] = ["branches", "users", "audit", "settings"];

export function canAccessMenu(
  menu: MenuKey,
  user: Pick<Me, "roles" | "canWriteHq" | "menuGrants">,
) {
  // The boss dashboard is role-gated to exactly the six boss roles —
  // it is not an HQ-only menu (auditor and accountant are not HQ
  // writers) and it is never granted through extra_menus.
  if (menu === "boss") return canAccessBoss(user.roles);
  // Full accounting (0097): owner / super_admin / accountant / auditor
  // only — never granted through extra_menus, and the owner (read-only
  // everywhere else) may open it to view and manage capital/assets/loans.
  if (menu === "accounting")
    return user.roles.some((role) =>
      ["super_admin", "owner", "accountant", "auditor"].includes(role),
    );
  // The manager shop report is role-gated to exactly branch_manager —
  // it is never granted through extra_menus or canWriteHq, so an HQ
  // writer or an owner never sees a "my shop" entry for a shop that
  // is not theirs. The branch itself is enforced on the page
  // (managerReportBranch fails closed on a missing branch).
  if (menu === "my-shop-report") return canAccessManagerReport(user.roles);
  // Nightly 11pm reports (0110): super_admin/owner/dealer_admin see
  // combined + all branches (FULL dealer section); dealer_manager
  // sees dealer house files only (SAFE section, no policy);
  // branch_manager sees only their own branch (brand shops carry no
  // dealer section). RLS (0110) enforces the same; auditor/
  // accountant/sales never qualify, not grantable via extra_menus.
  // Customer Due centre (0101+0108): Super Admin + Dealer House
  // Admin every branch; branch managers their OWN branch only
  // (user rule 2026-12-24 evening). Never granted through
  // extra_menus; the 0108 RPCs/RLS enforce the same bound.
  if (menu === "customer-due")
    return user.roles.some((role) =>
      ["super_admin", "dealer_admin", "branch_manager"].includes(role),
    );
  // Policy / Incentive centre (0102): Super Admin + Dealer House
  // Admin full; branch managers view/apply own-branch offers; SRs
  // see only their own accruals. Never granted through extra_menus;
  // the 0102 RPCs/RLS enforce the same bounds server-side.
  if (menu === "policy-incentive")
    return user.roles.some((role) =>
      ["super_admin", "dealer_admin", "branch_manager", "sr"].includes(role),
    );
  // Price List 360 (0114): every staff role may view retailer /
  // retail / minimum prices; dealer price is masked server-side
  // for SR, sales and branch_manager. Manage is Super Admin +
  // Dealer Admin only (RPC-enforced). Never extra_menus.
  if (menu === "price-list") return user.roles.length > 0;
  // DOA / warranty claims (0116): Super/Dealer Admin/Dealer
  // Manager manage; SR own retailers only; branch manager own
  // branch; accountant financial view; owner/auditor read-only.
  // Never granted through extra_menus; 0116 RPCs/RLS enforce it.
  if (menu === "claims")
    return user.roles.some((role) =>
      [
        "super_admin",
        "dealer_admin",
        "dealer_manager",
        "branch_manager",
        "sr",
        "accountant",
        "auditor",
        "owner",
      ].includes(role),
    );
  // Sales orders (0117): dealer approvers manage, SR own orders
  // only, accountant/auditor/owner read-only. Never granted
  // through extra_menus; 0117 RPCs/RLS enforce the same bounds.
  if (menu === "sales-orders")
    return user.roles.some((role) =>
      [
        "super_admin",
        "dealer_admin",
        "dealer_manager",
        "sr",
        "accountant",
        "auditor",
        "owner",
      ].includes(role),
    );
  // SR field (0118): dealer approvers manage routes/targets
  // and view all, SR own only, accountant/auditor/owner
  // read-only. Branch manager and sales get nothing. Never
  // granted through extra_menus; 0118 RPCs/RLS enforce it.
  // SR consignment / van-sales (0127): dealer approvers manage
  // issue/return/settlement, SR own custody only,
  // accountant/auditor/owner read the complete picture. Branch
  // manager and sales get nothing. Never extra_menus; 0127
  // RPCs/RLS enforce it. Dealer-manager essential menus are
  // unchanged (this stays behind the reveal gesture).
  if (menu === "sr-consignment")
    return user.roles.some((role) =>
      [
        "super_admin",
        "dealer_admin",
        "dealer_manager",
        "sr",
        "accountant",
        "auditor",
        "owner",
      ].includes(role),
    );
  if (menu === "sr-field")
    return user.roles.some((role) =>
      [
        "super_admin",
        "dealer_admin",
        "dealer_manager",
        "sr",
        "accountant",
        "auditor",
        "owner",
      ].includes(role),
    );
  // Bank/MFS reconciliation (0119): super/dealer admin +
  // accountant manage; dealer manager/auditor/owner view;
  // branch manager own-branch accounts read-only. SR and
  // sales get nothing. Never extra_menus; 0119 RPCs/RLS
  // enforce the same bounds.
  if (menu === "bank-recon")
    return user.roles.some((role) =>
      [
        "super_admin",
        "dealer_admin",
        "accountant",
        "dealer_manager",
        "auditor",
        "owner",
        "branch_manager",
      ].includes(role),
    );
  // Dealer Manager read-only view (0120): dealer_manager +
  // Super Admin preview only. The Super Admin toggle is checked
  // server-side (dm_view_enabled) and on the page; branch
  // manager/SR/sales/dealer_admin/accountant/auditor/owner get
  // nothing new here. Never granted through extra_menus.
  if (menu === "dealer-view")
    return user.roles.some((role) => ["dealer_manager", "super_admin"].includes(role));
  // VAT / Mushak (0121, DEFAULT OFF): super/dealer admin +
  // accountant manage, dealer_manager read-only, everyone
  // else nothing. Never granted through extra_menus; the
  // 0121 RPCs/RLS enforce the same bounds server-side.
  if (menu === "vat-mushak")
    return user.roles.some((role) =>
      ["super_admin", "dealer_admin", "accountant", "dealer_manager"].includes(role),
    );
  // WhatsApp centre (0122): super/dealer admin + dealer
  // manager manage; SR own retailers; branch manager own
  // branch; sales limited own-branch customer/own rows.
  // Never granted through extra_menus; 0122 RPCs/RLS enforce.
  if (menu === "whatsapp")
    return user.roles.some((role) =>
      ["super_admin", "dealer_admin", "dealer_manager", "sr", "branch_manager", "sales"].includes(
        role,
      ),
    );
  // SIM/spare/bin/import (0123): admins/dealer manager all,
  // accountant import+view, branch manager/sales own branch,
  // auditor/owner read. SR nothing. Never extra_menus; RPCs enforce.
  if (menu === "stock-extras")
    return user.roles.some((role) =>
      [
        "super_admin",
        "dealer_admin",
        "dealer_manager",
        "accountant",
        "auditor",
        "owner",
        "branch_manager",
        "sales",
      ].includes(role),
    );
  // Payroll + retailer portal (0124): salary is private —
  // super/dealer admin + accountant manage, owner/auditor read,
  // branch manager own-branch staff only; dealer manager/sales/SR
  // none. Never extra_menus; 0124 RPCs enforce.
  if (menu === "payroll")
    return user.roles.some((role) =>
      ["super_admin", "dealer_admin", "accountant", "owner", "auditor", "branch_manager"].includes(
        role,
      ),
    );
  if (menu === "nightly-reports")
    return user.roles.some((role) =>
      ["super_admin", "owner", "dealer_admin", "dealer_manager", "branch_manager"].includes(role),
    );
  // The owner sees ONLY the boss dashboard plus the nightly-settings
  // card inside Settings (reached from the boss dashboard, never from a
  // menu entry). No other menu, no matter what extra_menus rows exist —
  // the owner is read-only by construction (migration 0060).
  if (user.roles.includes("owner")) return menu === "settings";
  if (user.canWriteHq) return true;
  if (ADMIN_ONLY_MENUS.includes(menu)) return false;
  return (
    user.roles.some((role) => ROLE_MENU_DEFAULTS[role]?.includes(menu)) ||
    (user.menuGrants ?? []).includes(menu)
  );
}

export function menuKeyForPath(path: string): MenuKey | null {
  const detailMenus: [string, MenuKey][] = [
    ["/service", "inventory"],
    ["/customers_", "customers"],
    ["/imei/", "inventory"],
    ["/receipt/", "sales"],
    ["/purchase-print/", "purchases"],
    ["/kisti-receipt/", "installments"],
  ];
  const detail = detailMenus.find(([prefix]) => path.startsWith(prefix));
  if (detail) return detail[1];

  const direct = MENU_ACCESS_OPTIONS.find(
    ({ key }) => path === `/${key}` || path.startsWith(`/${key}/`),
  );
  if (direct) return direct.key;
  const adminRoute = (
    [
      "branches",
      "users",
      "audit",
      "settings",
      "boss",
      "accounting",
      "my-shop-report",
      "nightly-reports",
      "customer-due",
      "policy-incentive",
      "price-list",
      "claims",
      "sales-orders",
      "sr-field",
      "sr-consignment",
      "bank-recon",
      "dealer-view",
      "vat-mushak",
      "whatsapp",
      "stock-extras",
      "payroll",
    ] as const
  ).find((key) => path === `/${key}` || path.startsWith(`/${key}/`));
  if (adminRoute) return adminRoute;
  return null;
}

export function navPathForLocation(path: string) {
  const detailMenus: [string, string][] = [
    ["/receipt/", "/sales"],
    ["/purchase-print/", "/purchases"],
    ["/kisti-receipt/", "/installments"],
    ["/imei/", "/inventory"],
  ];
  return detailMenus.find(([prefix]) => path.startsWith(prefix))?.[1] ?? path;
}

export function isHqUser(roles: string[], branchId: string | null) {
  return (
    roles.some((role) => HQ_WRITE.includes(role)) ||
    // The owner reads every branch (SQL is_hq, migration 0060) — HQ-read
    // regardless of branch, exactly like the HQ writers.
    roles.includes("owner") ||
    // 0106: dealer_manager is house-wide server-side (is_hq);
    // client must agree or menus/POS were a dead end.
    roles.includes("dealer_manager") ||
    (!branchId && roles.some((role) => ["accountant", "auditor"].includes(role)))
  );
}

/**
 * A branch manager whose own branch is the dealer house. Dealer-house
 * managers handle every brand, so they are not locked to one branch or brand
 * the way showroom managers are (see migration 0043).
 */
export function isDealerHouseManager(
  roles: string[],
  branchId: string | null,
  branches: { id: string; is_dealer_house?: boolean | null }[],
): boolean {
  return (
    roles.includes("branch_manager") &&
    !!branchId &&
    branches.some((b) => b.id === branchId && !!b.is_dealer_house)
  );
}

/**
 * Any user whose own branch is the dealer house, whatever their role.
 * Unlike isDealerHouseManager, this says nothing about read access — it only
 * marks the staff who handle every brand at the house, so the product form
 * never blocks them for a missing brand (see migration 0044).
 */
export function isDealerHouseUser(
  branchId: string | null,
  branches: { id: string; is_dealer_house?: boolean | null }[],
): boolean {
  return !!branchId && branches.some((b) => b.id === branchId && !!b.is_dealer_house);
}

/**
 * Who may add a product: HQ, or any user with a branch while the
 * "Allow staff to add products" setting is on. No role list — auditors and
 * every other user type are included; the setting is the on/off control
 * (see migration 0044).
 */
export function canAddProduct(opts: {
  canWriteHq: boolean;
  staffProductCreationEnabled: boolean | undefined;
  branchId: string | null;
}): boolean {
  return opts.canWriteHq || (!!opts.staffProductCreationEnabled && !!opts.branchId);
}

/**
 * Who may permanently delete a branch record (product, sale, purchase,
 * inventory item): HQ writers, or a branch manager for records of their
 * own branch. Auditors and other non-HQ roles never qualify, and a record
 * with no branch never qualifies for a non-HQ user.
 */
export function canDeleteBranchRecord(
  me: { canWriteHq: boolean; roles: string[]; branch_id: string | null } | null | undefined,
  branchId: string | null | undefined,
): boolean {
  if (!me) return false;
  if (me.canWriteHq) return true;
  return me.roles.includes("branch_manager") && me.branch_id !== null && me.branch_id === branchId;
}

/**
 * Which branch a picker selects when nothing is picked yet. HQ users used
 * to land on "all" wherever allowAll was on, which left the product form
 * unusable until a branch was picked by hand. With defaultOwnBranch, HQ
 * lands on their own branch (or the first branch when they have none), so
 * a branch name is selected and the form works immediately. Non-HQ users
 * always land on their own branch.
 */
export function defaultPickerBranch(opts: {
  isHq: boolean;
  ownBranchId: string | null;
  branches: { id: string }[];
  allowAll: boolean;
  defaultOwnBranch: boolean;
}): string {
  if (opts.isHq && opts.defaultOwnBranch) {
    return opts.ownBranchId ?? opts.branches[0]?.id ?? "";
  }
  if (opts.isHq) {
    return opts.allowAll ? "all" : (opts.branches[0]?.id ?? "");
  }
  return opts.ownBranchId ?? "";
}

export type Me = {
  id: string;
  email: string | null;
  full_name: string | null;
  /** Profile-photo storage path (migration 0084), or null. */
  avatar_url: string | null;
  branch_id: string | null;
  roles: string[];
  menuGrants: string[];
  isHq: boolean;
  canWriteHq: boolean;
};

export function useMe() {
  return useQuery({
    queryKey: ["me"],
    queryFn: async (): Promise<Me | null> => {
      const { data: u, error } = await supabase.auth.getUser();
      // Only a genuinely missing session means "signed out". Any other
      // failure (network, 5xx) must throw so react-query retries and the
      // error is visible, instead of silently presenting a signed-in user
      // as logged out / role-less.
      if (error) {
        if (error.name === "AuthSessionMissingError" || /auth session missing/i.test(error.message))
          return null;
        throw error;
      }
      if (!u.user) return null;
      const id = u.user.id;
      const [{ data: p, error: profileError }, { data: r, error: rolesError }] = await Promise.all([
        supabase.from("profiles").select("*").eq("id", id).maybeSingle(),
        supabase.from("user_roles").select("role,extra_menus").eq("user_id", id),
      ]);
      // A failed profile/roles read used to degrade to branch=null,
      // roles=[] — the user looked locked out with no explanation.
      if (profileError) throw profileError;
      if (rolesError) throw rolesError;
      const roles = (r ?? []).map((x) => x.role as string);
      return {
        id,
        email: p?.email ?? u.user.email ?? null,
        full_name: p?.full_name ?? null,
        avatar_url: (p as { avatar_url?: string | null } | null)?.avatar_url ?? null,
        branch_id: p?.branch_id ?? null,
        roles,
        menuGrants: (r ?? []).flatMap((role) => role.extra_menus ?? []),
        isHq: isHqUser(roles, p?.branch_id ?? null),
        canWriteHq: roles.some((x) => HQ_WRITE.includes(x)),
      };
    },
    staleTime: 60_000,
    retry: 2,
  });
}

export function useBranches() {
  return useQuery({
    queryKey: ["branches"],
    queryFn: async () => {
      return fetchAllPages(
        supabase
          .from("branches")
          .select("*")
          .order("is_dealer_house", { ascending: false })
          .order("name"),
        1000,
        { tiebreaker: "id" },
      );
    },
  });
}

/**
 * A product row as the client may read it. purchase_price is NOT selected
 * (migration 0091 revokes column SELECT on it; `select *` would error) —
 * it is present in the shape only so existing code keeps compiling, always
 * undefined here. Components that may show dealer price merge it in via
 * useProductCosts / fetchProductCosts from src/lib/cost.ts, gated on
 * canSeeCost(roles).
 */
export type Product = {
  id: string;
  brand: string;
  model: string;
  variant: string | null;
  kind: string;
  tracking_mode?: string;
  branch_id: string | null;
  sale_price: number;
  min_stock: number;
  warranty_months: number;
  created_at: string;
  purchase_price?: number | undefined;
};

export function useProducts() {
  return useQuery({
    queryKey: ["products"],
    queryFn: async (): Promise<Product[]> => {
      const rows = await fetchAllPages(
        supabase
          .from("products")
          .select(
            "id,brand,model,variant,kind,tracking_mode,branch_id,sale_price,min_stock,warranty_months,created_at",
          )
          .order("brand")
          .order("model"),
        1000,
        {
          tiebreaker: "id",
        },
      );
      return rows.map((row) => ({ ...row, purchase_price: undefined }));
    },
  });
}

export const productLabel = (
  p?: { brand: string; model: string; variant: string | null } | null,
) => (p ? `${p.brand} ${p.model}${p.variant ? " " + p.variant : ""}` : "—");

export const roleLabel: Record<string, string> = {
  super_admin: "Super Admin",
  dealer_admin: "Dealer House Admin",
  branch_manager: "Branch Manager",
  sales: "Sales / Cashier",
  accountant: "Accountant",
  auditor: "Auditor",
  owner: "Owner",
  sr: "SR (Sales Representative)",
  dealer_manager: "Dealer Manager",
};

export function useSettings() {
  return useQuery({
    queryKey: ["settings"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("app_settings")
        .select("*")
        .eq("id", 1)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
    staleTime: 5 * 60_000,
  });
}
