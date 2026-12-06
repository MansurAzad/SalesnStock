import { QueryClient } from "@tanstack/react-query";
import { createRouter, rootRouteId } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";

import { routeTree } from "@/routeTree.gen";
import {
  MANAGER_REPORT_ROLES,
  canAccessManagerReport,
  canAccessMenu,
  managerReportBranch,
  menuKeyForPath,
} from "@/lib/erp";
import { aggregateManagerDailySales, type ManagerDailySaleRow } from "@/lib/boss-daily";
import { aggregateManagerMonthSales, type ManagerMonthSaleRow } from "@/lib/boss-monthly";
import {
  bnDigits,
  buildDailySummary,
  buildMonthlySummary,
  compareText,
  compareToPrevious,
  formatReportCount,
  formatReportTaka,
  previousDay,
  previousMonth,
} from "@/lib/manager-report";

const user = (roles: string[], canWriteHq: boolean) => ({
  roles,
  canWriteHq,
  menuGrants: [] as string[],
});

// Same figures as the boss-daily fixture, but WITHOUT any
// inventory_items / purchase_price — a manager's rows never carry one.
const returnedSale: ManagerDailySaleRow = {
  total: 9999,
  paid: 9999,
  status: "returned",
  sale_items: [{ price: 9999 }],
};
const managerSalesRows: ManagerDailySaleRow[] = [
  { total: 16999, paid: 4800, status: "active", sale_items: [{ price: 16999 }] },
  { total: 30000, paid: 30000, status: "active", sale_items: [{ price: 30000 }] },
  returnedSale,
];

describe("manager report role gate", () => {
  it("MANAGER_REPORT_ROLES is exactly branch_manager", () => {
    expect([...MANAGER_REPORT_ROLES]).toEqual(["branch_manager"]);
  });

  it("allows exactly branch_manager", () => {
    expect(canAccessManagerReport(["branch_manager"])).toBe(true);
    expect(canAccessManagerReport(["sales", "branch_manager"])).toBe(true);
  });

  it("denies every other role, including HQ writers and the owner", () => {
    for (const role of ["super_admin", "dealer_admin", "auditor", "accountant", "owner", "sales"]) {
      expect(canAccessManagerReport([role])).toBe(false);
    }
    expect(canAccessManagerReport([])).toBe(false);
    expect(canAccessManagerReport(["dealer_house_admin"])).toBe(false);
  });

  it("managerReportBranch returns the manager's own branch and nothing else", () => {
    expect(managerReportBranch({ roles: ["branch_manager"], branch_id: "branch-1" })).toBe(
      "branch-1",
    );
    // Fail closed: no branch assigned → null, never another branch.
    expect(managerReportBranch({ roles: ["branch_manager"], branch_id: null })).toBe(null);
    // Not a branch manager → null even with a branch on the profile.
    expect(managerReportBranch({ roles: ["sales"], branch_id: "branch-1" })).toBe(null);
    expect(managerReportBranch({ roles: ["super_admin"], branch_id: "branch-1" })).toBe(null);
    expect(managerReportBranch({ roles: [], branch_id: "branch-1" })).toBe(null);
  });

  it("canAccessMenu('my-shop-report') allows branch_manager and no others", () => {
    expect(canAccessMenu("my-shop-report", user(["branch_manager"], false))).toBe(true);
    // HQ writers do NOT get a "my shop" entry for a shop that is not theirs.
    expect(canAccessMenu("my-shop-report", user(["super_admin"], true))).toBe(false);
    expect(canAccessMenu("my-shop-report", user(["dealer_admin"], true))).toBe(false);
    expect(canAccessMenu("my-shop-report", user(["owner"], false))).toBe(false);
    expect(canAccessMenu("my-shop-report", user(["auditor"], false))).toBe(false);
    expect(canAccessMenu("my-shop-report", user(["accountant"], false))).toBe(false);
    expect(canAccessMenu("my-shop-report", user(["sales"], false))).toBe(false);
    expect(canAccessMenu("my-shop-report", user([], false))).toBe(false);
    // extra_menus grants never open the manager report.
    expect(
      canAccessMenu("my-shop-report", {
        roles: ["sales"],
        canWriteHq: false,
        menuGrants: ["my-shop-report"],
      }),
    ).toBe(false);
  });

  it("maps /my-shop-report to the my-shop-report menu key", () => {
    expect(menuKeyForPath("/my-shop-report")).toBe("my-shop-report");
  });

  it("routes /my-shop-report to the authenticated manager page", () => {
    const router = createRouter({ routeTree, context: { queryClient: new QueryClient() } });
    const matches = router.matchRoutes("/my-shop-report");
    expect(matches.at(-1)?.routeId).toBe("/_authenticated/my-shop-report");
    expect(matches.at(-1)?.routeId).not.toBe(rootRouteId);
  });
});

describe("aggregateManagerDailySales", () => {
  it("splits total / paid / partner receivable and counts phones", () => {
    const s = aggregateManagerDailySales(managerSalesRows);
    expect(s.total).toBe(46999);
    expect(s.paid).toBe(34800);
    expect(s.receivable).toBe(12199);
    expect(s.count).toBe(2);
    expect(s.phones).toBe(2);
  });

  it("excludes returned sales from every figure", () => {
    expect(aggregateManagerDailySales([returnedSale])).toEqual({
      total: 0,
      paid: 0,
      receivable: 0,
      count: 0,
      phones: 0,
    });
  });

  it("never carries a COGS or profit field — there is no purchase price to compute one from", () => {
    const s = aggregateManagerDailySales(managerSalesRows);
    expect("cogs" in s).toBe(false);
    expect("profit" in s).toBe(false);
    expect(Object.keys(s).sort()).toEqual(["count", "paid", "phones", "receivable", "total"]);
  });

  it("handles sales with no items (accessory / legacy rows)", () => {
    const s = aggregateManagerDailySales([{ total: 500, paid: 500, status: "active" }]);
    expect(s).toEqual({ total: 500, paid: 500, receivable: 0, count: 1, phones: 0 });
  });
});

describe("aggregateManagerMonthSales", () => {
  const monthRows: ManagerMonthSaleRow[] = [
    {
      id: "s1",
      total: 16999,
      paid: 4800,
      status: "active",
      sale_type: "installment",
      created_at: "2026-12-05T10:00:00Z",
      sale_items: [{ price: 16999 }],
    },
    {
      id: "s2",
      total: 30000,
      paid: 30000,
      status: "active",
      sale_type: "cash",
      created_at: "2026-12-05T12:00:00Z",
      sale_items: [{ price: 30000 }],
    },
    {
      id: "s3",
      total: 20000,
      paid: 5000,
      status: "active",
      sale_type: "installment",
      created_at: "2026-12-06T10:00:00Z",
      sale_items: [{ price: 20000 }],
    },
    {
      id: "s4",
      total: 9999,
      paid: 9999,
      status: "returned",
      sale_type: "cash",
      created_at: "2026-12-06T11:00:00Z",
      sale_items: [{ price: 9999 }],
    },
  ];

  it("splits cash / partner / kisti and buckets by Dhaka day", () => {
    // s1 has a finance case → partner, even though sale_type is installment.
    const s = aggregateManagerMonthSales(monthRows, new Set(["s1"]));
    expect(s.total).toBe(66999);
    expect(s.paid).toBe(39800);
    expect(s.receivable).toBe(27199);
    expect(s.count).toBe(3);
    expect(s.phones).toBe(3);
    expect(s.cash).toBe(30000);
    expect(s.partner).toBe(16999);
    expect(s.kisti).toBe(20000);
    expect(s.byDay).toEqual([
      { day: "2026-12-05", total: 46999, count: 2 },
      { day: "2026-12-06", total: 20000, count: 1 },
    ]);
  });

  it("never carries a COGS field", () => {
    const s = aggregateManagerMonthSales(monthRows, new Set(["s1"]));
    expect("cogs" in s).toBe(false);
    expect("profit" in s).toBe(false);
  });
});

describe("manager summary + comparison maths", () => {
  it("formats Bengali digits and taka", () => {
    expect(bnDigits("120000")).toBe("১২০০০০");
    expect(formatReportTaka(120000, "bn")).toBe("৳১,২০,০০০");
    expect(formatReportTaka(120000, "en")).toBe("৳1,20,000");
    expect(formatReportCount(12, "bn")).toBe("১২");
    expect(formatReportCount(12, "en")).toBe("12");
  });

  it("builds the daily 2-line Bangla summary from the real figures", () => {
    const s = buildDailySummary(
      {
        phones: 12,
        invoices: 12,
        salesTotal: 155000,
        cashCollected: 120000,
        duesTotal: 35000,
        customersOwing: 3,
      },
      "bn",
    );
    expect(s.line1).toBe("আজ ১২টা ফোন বিক্রি হয়েছে, ৳১,২০,০০০ পেয়েছি।");
    expect(s.line2).toBe("বাকি আছে ৳৩৫,০০০ — ৩ জন কাস্টমারের কাছে।");
  });

  it("says plainly when nothing sold and nothing is due", () => {
    const s = buildDailySummary(
      {
        phones: 0,
        invoices: 0,
        salesTotal: 0,
        cashCollected: 0,
        duesTotal: 0,
        customersOwing: 0,
      },
      "bn",
    );
    expect(s.line1).toBe("আজ এখনো কোনো ফোন বিক্রি হয়নি।");
    expect(s.line2).toBe("কোনো বাকি নেই — সব টাকা পাওয়া গেছে।");
  });

  it("builds the monthly summary the same way", () => {
    const s = buildMonthlySummary(
      {
        phones: 40,
        salesTotal: 500000,
        cashCollected: 420000,
        duesTotal: 80000,
        customersOwing: 5,
      },
      "bn",
    );
    expect(s.line1).toBe("এই মাসে ৪০টা ফোন বিক্রি হয়েছে, ৳৪,২০,০০০ পেয়েছি।");
    expect(s.line2).toBe("বাকি আছে ৳৮০,০০০ — ৫ জন কাস্টমারের কাছে।");
  });

  it("builds the English summary too", () => {
    const s = buildDailySummary(
      {
        phones: 1,
        invoices: 1,
        salesTotal: 15000,
        cashCollected: 15000,
        duesTotal: 0,
        customersOwing: 0,
      },
      "en",
    );
    expect(s.line1).toBe("Today 1 phone sold, ৳15,000 received.");
    expect(s.line2).toBe("Nothing is due — all money received.");
  });

  it("compares current vs previous, with no percentage on a zero base", () => {
    expect(compareToPrevious(120000, 100000)).toEqual({ diff: 20000, pct: 20, direction: "up" });
    expect(compareToPrevious(80000, 100000)).toEqual({ diff: -20000, pct: -20, direction: "down" });
    expect(compareToPrevious(100000, 100000)).toEqual({ diff: 0, pct: 0, direction: "same" });
    expect(compareToPrevious(50000, 0)).toEqual({ diff: 50000, pct: null, direction: "up" });
  });

  it("renders the Bangla comparison line for day and month", () => {
    expect(compareText(compareToPrevious(120000, 100000), 20000, "day", "bn")).toBe(
      "গতকালের চেয়ে ৳২০,০০০ বেশি",
    );
    expect(compareText(compareToPrevious(80000, 100000), -20000, "day", "bn")).toBe(
      "গতকালের চেয়ে ৳২০,০০০ কম",
    );
    expect(compareText(compareToPrevious(100000, 100000), 0, "day", "bn")).toBe("গতকালের মতোই");
    expect(compareText(compareToPrevious(420000, 400000), 20000, "month", "bn")).toBe(
      "গত মাসের চেয়ে ৳২০,০০০ বেশি",
    );
    expect(compareText(compareToPrevious(120000, 100000), 20000, "day", "en")).toBe(
      "৳20,000 more than yesterday",
    );
  });

  it("renders the comparison line for a year, Bangla and English", () => {
    expect(compareText(compareToPrevious(1200000, 1000000), 200000, "year", "bn")).toBe(
      "গত বছরের চেয়ে ৳২,০০,০০০ বেশি",
    );
    expect(compareText(compareToPrevious(800000, 1000000), -200000, "year", "bn")).toBe(
      "গত বছরের চেয়ে ৳২,০০,০০০ কম",
    );
    expect(compareText(compareToPrevious(1000000, 1000000), 0, "year", "bn")).toBe("গত বছরের মতোই");
    expect(compareText(compareToPrevious(1200000, 1000000), 200000, "year", "en")).toBe(
      "৳2,00,000 more than last year",
    );
    expect(compareText(compareToPrevious(800000, 1000000), -200000, "year", "en")).toBe(
      "৳2,00,000 less than last year",
    );
    expect(compareText(compareToPrevious(1000000, 1000000), 0, "year", "en")).toBe(
      "Same as last year",
    );
  });

  it("comparison maths edge cases: zero base and negative previous", () => {
    // No base to compare against — pct stays null, direction still works.
    expect(compareToPrevious(0, 0)).toEqual({ diff: 0, pct: null, direction: "same" });
    expect(compareToPrevious(-5000, 0)).toEqual({ diff: -5000, pct: null, direction: "down" });
    // A negative previous period (e.g. a loss-making month): the maths
    // is just diff / previous, so pct flips sign — the direction is
    // what the row colours on, pct is never rendered.
    expect(compareToPrevious(10000, -5000)).toEqual({ diff: 15000, pct: -300, direction: "up" });
    expect(compareToPrevious(-10000, -5000)).toEqual({ diff: -5000, pct: 100, direction: "down" });
  });

  it("steps back a day and a month across boundaries", () => {
    expect(previousDay("2026-12-06")).toBe("2026-12-05");
    expect(previousDay("2026-12-01")).toBe("2026-11-30");
    expect(previousDay("2026-01-01")).toBe("2025-12-31");
    expect(previousMonth("2026-12")).toBe("2026-11");
    expect(previousMonth("2026-01")).toBe("2025-12");
  });
});
