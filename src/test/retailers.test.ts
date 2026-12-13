import { describe, expect, it } from "vitest";

import {
  BOSS_ROLES,
  MENU_ACCESS_OPTIONS,
  ROLE_MENU_DEFAULTS,
  canAccessBoss,
  canAccessMenu,
  menuKeyForPath,
  roleLabel,
} from "@/lib/erp";
import {
  isRetailerApprover,
  isRetailerReader,
  isValidPhone,
  myAssignments,
  openingDueTotalsPerSr,
  parseBrandsText,
  retailerOpeningDue,
  validateAssignmentInput,
  validateRetailerInput,
  validateSrProfileInput,
  visibleAssignments,
  type RetailerInput,
  type RetailerSrAssignment,
} from "@/lib/retailers";

const user = (roles: string[], canWriteHq = false, menuGrants: string[] = []) => ({
  roles,
  canWriteHq,
  menuGrants,
});

const validInput: RetailerInput = {
  shop_name: "Rahim Telecom",
  owner_name: "Rahim Uddin",
  phone: "01712345678",
  email: "",
  address: "",
  area: "Konabari",
  trade_licence: "",
  nid: "",
  credit_limit: 500000,
  discount_pct: 2,
  payment_days: 30,
  notes: "",
};

const assignment = (
  patch: Partial<RetailerSrAssignment> & { id: string },
): RetailerSrAssignment => ({
  retailer_id: "retailer-1",
  sr_user_id: "sr-a",
  brand: "Samsung",
  opening_due: 0,
  active: true,
  assigned_by: null,
  created_at: "2026-12-13T00:00:00Z",
  updated_at: "2026-12-13T00:00:00Z",
  ...patch,
});

describe("retailer validation", () => {
  it("accepts a complete valid retailer", () => {
    expect(validateRetailerInput(validInput)).toEqual([]);
  });

  it("requires shop name, owner name and phone", () => {
    const errors = validateRetailerInput({
      ...validInput,
      shop_name: "  ",
      owner_name: "",
      phone: "",
    });
    expect(errors).toContain("Shop name is required");
    expect(errors).toContain("Owner name is required");
    expect(errors).toContain("Phone is required");
  });

  it("validates phone numbers flexibly", () => {
    expect(isValidPhone("01712345678")).toBe(true);
    expect(isValidPhone("+880 1712-345678")).toBe(true);
    expect(isValidPhone("123")).toBe(false);
    expect(isValidPhone("01712abc678")).toBe(false);
    expect(validateRetailerInput({ ...validInput, phone: "123" })).toContain(
      "Enter a valid phone number",
    );
  });

  it("validates optional email only when present", () => {
    expect(validateRetailerInput({ ...validInput, email: "" })).toEqual([]);
    expect(validateRetailerInput({ ...validInput, email: "shop@example.com" })).toEqual([]);
    expect(validateRetailerInput({ ...validInput, email: "not-an-email" })).toContain(
      "Enter a valid email address",
    );
  });

  it("credit limit must be zero or more", () => {
    expect(validateRetailerInput({ ...validInput, credit_limit: 0 })).toEqual([]);
    expect(validateRetailerInput({ ...validInput, credit_limit: -1 })).toContain(
      "Credit limit cannot be negative",
    );
    expect(validateRetailerInput({ ...validInput, credit_limit: Number.NaN })).toContain(
      "Credit limit cannot be negative",
    );
  });

  it("discount must be within 0–100", () => {
    expect(validateRetailerInput({ ...validInput, discount_pct: 0 })).toEqual([]);
    expect(validateRetailerInput({ ...validInput, discount_pct: 100 })).toEqual([]);
    expect(validateRetailerInput({ ...validInput, discount_pct: 100.5 })).toContain(
      "Discount must be between 0 and 100 percent",
    );
    expect(validateRetailerInput({ ...validInput, discount_pct: -0.5 })).toContain(
      "Discount must be between 0 and 100 percent",
    );
  });

  it("payment days must be a whole number within 0–365", () => {
    expect(validateRetailerInput({ ...validInput, payment_days: 0 })).toEqual([]);
    expect(validateRetailerInput({ ...validInput, payment_days: 365 })).toEqual([]);
    for (const days of [-1, 366, 30.5, Number.NaN]) {
      expect(validateRetailerInput({ ...validInput, payment_days: days })).toContain(
        "Payment days must be a whole number between 0 and 365",
      );
    }
  });
});

describe("SR profile / assignment validation", () => {
  it("commission must be within 0–100", () => {
    expect(validateSrProfileInput({ commission_pct: 1.5, brands: ["Samsung"] })).toEqual([]);
    expect(validateSrProfileInput({ commission_pct: 101, brands: [] })).toContain(
      "Commission must be between 0 and 100 percent",
    );
    expect(validateSrProfileInput({ commission_pct: -1, brands: [] })).toContain(
      "Commission must be between 0 and 100 percent",
    );
  });

  it("assignment needs a brand and a non-negative opening due", () => {
    expect(validateAssignmentInput({ brand: "Vivo", opening_due: 0 })).toEqual([]);
    expect(validateAssignmentInput({ brand: " ", opening_due: 0 })).toContain("Brand is required");
    expect(validateAssignmentInput({ brand: "Vivo", opening_due: -100 })).toContain(
      "Opening due cannot be negative",
    );
  });

  it("parseBrandsText splits, trims and dedupes case-insensitively", () => {
    expect(parseBrandsText("Samsung, Vivo\nsamsung, , Oppo ")).toEqual(["Samsung", "Vivo", "Oppo"]);
    expect(parseBrandsText("")).toEqual([]);
  });
});

describe("SR isolation helpers", () => {
  const rows = [
    assignment({ id: "1", sr_user_id: "sr-a", brand: "Samsung", opening_due: 10000 }),
    assignment({ id: "2", sr_user_id: "sr-b", brand: "Vivo", opening_due: 20000 }),
    assignment({
      id: "3",
      sr_user_id: "sr-a",
      brand: "Oppo",
      opening_due: 5000,
      retailer_id: "retailer-2",
    }),
    assignment({ id: "4", sr_user_id: "sr-a", brand: "itel", opening_due: 7000, active: false }),
  ];

  it("myAssignments returns only the SR's own rows", () => {
    expect(myAssignments(rows, "sr-a").map((a) => a.id)).toEqual(["1", "3", "4"]);
    expect(myAssignments(rows, "sr-b").map((a) => a.id)).toEqual(["2"]);
    expect(myAssignments(rows, "nobody")).toEqual([]);
  });

  it("an SR viewer never sees another SR's assignment rows", () => {
    const visible = visibleAssignments(rows, { id: "sr-a", roles: ["sr"] });
    expect(visible.map((a) => a.id)).toEqual(["1", "3", "4"]);
    expect(visible.some((a) => a.sr_user_id === "sr-b")).toBe(false);
  });

  it("approvers and readers see every assignment row", () => {
    for (const role of [
      "super_admin",
      "dealer_admin",
      "dealer_manager",
      "accountant",
      "auditor",
      "owner",
    ]) {
      expect(visibleAssignments(rows, { id: "viewer", roles: [role] })).toHaveLength(4);
    }
  });

  it("a non-reader non-SR role sees only rows assigned to them (none)", () => {
    expect(visibleAssignments(rows, { id: "sales-1", roles: ["sales"] })).toEqual([]);
  });

  it("approver/reader role sets match the server contract", () => {
    for (const role of ["super_admin", "dealer_admin", "dealer_manager"])
      expect(isRetailerApprover([role])).toBe(true);
    for (const role of ["sr", "accountant", "auditor", "owner", "branch_manager", "sales"])
      expect(isRetailerApprover([role])).toBe(false);
    for (const role of ["accountant", "auditor", "owner"])
      expect(isRetailerReader([role])).toBe(true);
    expect(isRetailerReader(["sr"])).toBe(false);
  });

  it("opening due totals per SR count active rows only", () => {
    const totals = openingDueTotalsPerSr(rows);
    expect(totals.get("sr-a")).toBe(15000);
    expect(totals.get("sr-b")).toBe(20000);
    expect(totals.get("nobody")).toBeUndefined();
  });

  it("retailer opening due sums that retailer's active rows", () => {
    expect(retailerOpeningDue(rows, "retailer-1")).toBe(30000);
    expect(retailerOpeningDue(rows, "retailer-2")).toBe(5000);
    expect(retailerOpeningDue(rows, "retailer-9")).toBe(0);
  });
});

describe("retailers menu access", () => {
  it("retailers is a grantable menu option and maps from its path", () => {
    expect(MENU_ACCESS_OPTIONS.some((o) => o.key === "retailers")).toBe(true);
    expect(menuKeyForPath("/retailers")).toBe("retailers");
    expect(menuKeyForPath("/retailers/anything")).toBe("retailers");
  });

  it("role labels name the new roles", () => {
    expect(roleLabel["sr"]).toBe("SR (Sales Representative)");
    expect(roleLabel["dealer_manager"]).toBe("Dealer Manager");
  });

  it("an SR's only menu is retailers", () => {
    expect(ROLE_MENU_DEFAULTS["sr"]).toEqual(["retailers"]);
    const sr = user(["sr"]);
    expect(canAccessMenu("retailers", sr)).toBe(true);
    for (const menu of [
      "dashboard",
      "pos",
      "inventory",
      "sales",
      "customers",
      "boss",
      "users",
    ] as const)
      expect(canAccessMenu(menu, sr)).toBe(false);
  });

  it("dealer_manager gets a broad list including retailers, no admin-only menus", () => {
    const dm = user(["dealer_manager"]);
    for (const menu of [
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
    ] as const)
      expect(canAccessMenu(menu, dm)).toBe(true);
    for (const menu of ["branches", "users", "audit", "settings"] as const)
      expect(canAccessMenu(menu, dm)).toBe(false);
  });

  it("dealer_manager is a boss role; sr is not", () => {
    expect(BOSS_ROLES).toContain("dealer_manager");
    expect(canAccessBoss(["dealer_manager"])).toBe(true);
    expect(canAccessMenu("boss", user(["dealer_manager"]))).toBe(true);
    expect(canAccessBoss(["sr"])).toBe(false);
    expect(canAccessMenu("boss", user(["sr"]))).toBe(false);
  });

  it("accountant and auditor gain retailers; branch_manager and sales do not", () => {
    expect(canAccessMenu("retailers", user(["accountant"]))).toBe(true);
    expect(canAccessMenu("retailers", user(["auditor"]))).toBe(true);
    expect(canAccessMenu("retailers", user(["branch_manager"]))).toBe(false);
    expect(canAccessMenu("retailers", user(["sales"]))).toBe(false);
  });

  it("HQ writers get retailers; the owner stays boss-only", () => {
    expect(canAccessMenu("retailers", user(["super_admin"], true))).toBe(true);
    expect(canAccessMenu("retailers", user(["dealer_admin"], true))).toBe(true);
    expect(canAccessMenu("retailers", user(["owner"]))).toBe(false);
  });

  it("retailers can be granted through extra menus", () => {
    expect(canAccessMenu("retailers", user(["sales"], false, ["retailers"]))).toBe(true);
  });
});
