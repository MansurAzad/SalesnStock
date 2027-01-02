import { describe, expect, it } from "vitest";
import {
  dealerNightlyVariantForRoles,
  dealerSectionForVariant,
  dealerSectionTables,
  dealerSectionText,
  dealerSummaryLines,
  isDealerSectionEmpty,
  shapeDealerNightlySection,
  type DealerNightlySection,
  type DealerRaw,
} from "@/lib/nightly-dealer";
import {
  branchReportKinds,
  combineBranchReports,
  kindLabelBn,
  type BranchNightlyReport,
} from "@/lib/nightly-reports";
import { branchDailySummaryText, summaryRows, type BranchDailySummary } from "@/lib/boss-nightly";
import { renderBranchPdf, renderCombinedPdf } from "@/lib/nightly-reports-render.server";
import {
  BRANCH_FILE_KINDS,
  COMBINED_FILE_KINDS,
  runNightlyReportsChunk,
} from "@/lib/nightly-reports.server";
import mig110 from "../../drizzle/migrations/0110_nightly_dealer_house_section.sql?raw";

// Fixture book as of 2026-12-27. Every expected figure below is
// hand-computed from the ledger definitions in nightly-dealer.ts.
const raw: DealerRaw = {
  date: "2026-12-27",
  retailers: [
    { id: "r1", shop_name: "আফিফা টেলিকম" },
    { id: "r2", shop_name: "রহিম স্টোর" },
  ],
  assignments: [
    { id: "a1", retailer_id: "r1", sr_user_id: "sr1", brand: "TECNO", opening_due: 10000 },
    { id: "a2", retailer_id: "r2", sr_user_id: "sr2", brand: "VIVO", opening_due: 0 },
    { id: "a3", retailer_id: "r1", sr_user_id: "sr2", brand: "TECNO", opening_due: 0 },
  ],
  ledger: [
    { assignment_id: "a1", debit: 10000, credit: 0, entry_date: "2026-12-01" },
    { assignment_id: "a1", debit: 50000, credit: 0, entry_date: "2026-12-10" },
    { assignment_id: "a1", debit: 0, credit: 20000, entry_date: "2026-12-20" },
    { assignment_id: "a1", debit: 0, credit: 5000, entry_date: "2026-12-21" },
    { assignment_id: "a1", debit: 0, credit: 7000, entry_date: "2026-12-27" },
    { assignment_id: "a2", debit: 30000, credit: 0, entry_date: "2026-12-20" },
    { assignment_id: "a2", debit: 0, credit: 5000, entry_date: "2026-12-22" },
    { assignment_id: "a3", debit: 0, credit: 3000, entry_date: "2026-12-15" },
    // After the report date: must not move any figure.
    { assignment_id: "a1", debit: 9999, credit: 0, entry_date: "2026-12-28" },
  ],
  creditSales: [
    {
      id: "s1",
      assignment_id: "a1",
      retailer_id: "r1",
      total: 50000,
      status: "completed",
      due_date: "2026-12-15",
      created_at: "2026-12-10T04:00:00Z",
      returned_at: null,
    },
    {
      id: "s2",
      assignment_id: "a2",
      retailer_id: "r2",
      total: 30000,
      status: "completed",
      due_date: "2026-12-26",
      created_at: "2026-12-20T04:00:00Z",
      returned_at: null,
    },
  ],
  collections: [
    {
      id: "c1",
      assignment_id: "a1",
      sr_user_id: "sr1",
      amount: 20000,
      status: "active",
      cheque_status: "not_applicable",
      collected_on: "2026-12-20",
    },
    {
      id: "c2",
      assignment_id: "a2",
      sr_user_id: "sr2",
      amount: 5000,
      status: "active",
      cheque_status: "not_applicable",
      collected_on: "2026-12-22",
    },
    {
      id: "c3",
      assignment_id: "a2",
      sr_user_id: "sr2",
      amount: 5000,
      status: "active",
      cheque_status: "pending",
      collected_on: "2026-12-26",
    },
    {
      id: "c4",
      assignment_id: "a1",
      sr_user_id: "sr1",
      amount: 7000,
      status: "active",
      cheque_status: "not_applicable",
      collected_on: "2026-12-27",
    },
  ],
  collectionAllocations: [
    { collection_id: "c1", sale_id: "s1", allocation_type: "invoice", amount: 15000 },
    { collection_id: "c1", sale_id: null, allocation_type: "opening", amount: 5000 },
    { collection_id: "c2", sale_id: "s2", allocation_type: "invoice", amount: 5000 },
    { collection_id: "c3", sale_id: "s2", allocation_type: "invoice", amount: 5000 },
    { collection_id: "c4", sale_id: null, allocation_type: "advance", amount: 7000 },
  ],
  writeOffs: [
    {
      id: "w1",
      assignment_id: "a1",
      status: "active",
      written_off_on: "2026-12-21",
      voided_on: null,
    },
  ],
  writeOffAllocations: [
    { write_off_id: "w1", sale_id: "s1", allocation_type: "invoice", amount: 5000 },
  ],
  suppliers: [
    { id: "sup1", name: "টেকনো ডিস্ট্রিবিউশন", opening_payable: 20000 },
    { id: "sup2", name: "ভিভো সাপ্লাই", opening_payable: 0 },
  ],
  purchases: [
    {
      id: "p1",
      supplier_id: "sup1",
      total: 100000,
      returned: 0,
      due_date: "2026-12-20",
      created_at: "2026-12-05T04:00:00Z",
    },
    {
      id: "p2",
      supplier_id: "sup2",
      total: 40000,
      returned: 0,
      due_date: "2027-01-10",
      created_at: "2026-12-15T04:00:00Z",
    },
  ],
  supplierEntries: [
    {
      id: "e1",
      supplier_id: "sup1",
      kind: "payment",
      amount: 30000,
      status: "cleared",
      entry_date: "2026-12-22",
    },
    {
      id: "e2",
      supplier_id: "sup2",
      kind: "advance",
      amount: 50000,
      status: "cleared",
      entry_date: "2026-12-16",
    },
  ],
  supplierAllocations: [
    { entry_id: "e1", purchase_id: "p1", allocation_type: "purchase", amount: 25000 },
    { entry_id: "e1", purchase_id: null, allocation_type: "opening", amount: 5000 },
    { entry_id: "e2", purchase_id: "p2", allocation_type: "purchase", amount: 40000 },
  ],
  legacyPayments: [
    {
      purchase_id: "p1",
      amount: 10000,
      supplier_entry_id: null,
      created_at: "2026-12-06T04:00:00Z",
    },
  ],
  commissionAccruals: [
    { sr_user_id: "sr1", amount: 8000, status: "accrued", created_at: "2026-12-20T04:00:00Z" },
    { sr_user_id: "sr1", amount: 999, status: "void", created_at: "2026-12-20T04:00:00Z" },
    { sr_user_id: "sr2", amount: 4000, status: "accrued", created_at: "2026-12-22T04:00:00Z" },
  ],
  commissionPayouts: [
    { sr_user_id: "sr1", amount: 3000, status: "active", paid_on: "2026-12-25" },
    { sr_user_id: "sr2", amount: 1000, status: "void", paid_on: "2026-12-25" },
  ],
  collectionTargets: [
    { sr_user_id: "sr1", month: "2026-12-01", target_amount: 30000 },
    { sr_user_id: "sr2", month: "2026-12-01", target_amount: 10000 },
  ],
  policyAccruals: [
    {
      id: "pa1",
      brand: "TECNO",
      beneficiary: "dealer_house",
      funder: "brand",
      sr_route: "via_dealer_house",
      amount: 20000,
      status: "submitted",
      sale_date: "2026-11-01",
      claim_id: "cl1",
      cashback_given: false,
    },
    {
      id: "pa2",
      brand: "VIVO",
      beneficiary: "sr",
      funder: "brand",
      sr_route: "via_dealer_house",
      amount: 10000,
      status: "pending",
      sale_date: "2026-12-20",
      claim_id: null,
      cashback_given: true,
    },
    {
      id: "pa3",
      brand: "VIVO",
      beneficiary: "sr",
      funder: "brand",
      sr_route: "direct_brand",
      amount: 7777,
      status: "pending",
      sale_date: "2026-12-20",
      claim_id: null,
      cashback_given: false,
    },
    {
      id: "pa4",
      brand: "TECNO",
      beneficiary: "retailer",
      funder: "dealer_house",
      sr_route: "via_dealer_house",
      amount: 6000,
      status: "pending",
      sale_date: "2026-12-01",
      claim_id: null,
      cashback_given: false,
    },
  ],
  policySettlements: [
    {
      accrual_id: "pa1",
      claim_id: "cl1",
      amount: 5000,
      kind: "brand_receipt",
      settled_on: "2026-12-10",
    },
    {
      accrual_id: "pa2",
      claim_id: null,
      amount: 2000,
      kind: "sr_payout",
      settled_on: "2026-12-23",
    },
  ],
  policyClaims: [
    {
      id: "cl1",
      brand: "TECNO",
      total_amount: 20000,
      approved_amount: 18000,
      status: "partial",
      due_date: "2026-12-20",
      submitted_on: "2026-12-05",
    },
    {
      id: "cl2",
      brand: "VIVO",
      total_amount: 10000,
      approved_amount: null,
      status: "submitted",
      due_date: "2027-01-05",
      submitted_on: "2026-12-20",
    },
  ],
  srName: (id) => (id === "sr1" ? "রাকিব" : "সুমন"),
};

const section = shapeDealerNightlySection(raw);

describe("dealer nightly section shaping (0110)", () => {
  it("retailer due reconciles with the ledger as of the report date", () => {
    // a1: 10000+50000-20000-5000-7000 = 28000; a2: 25000; a3: -3000.
    expect(section.retailer.dueTotal).toBe(53000);
    expect(section.retailer.advanceTotal).toBe(3000);
    expect(section.retailer.netReceivable).toBe(50000);
    expect(section.retailer.retailersWithDue).toBe(2);
    expect(section.retailer.collectedToday).toBe(7000);
  });

  it("retailer overdue/ageing/top by SR and brand", () => {
    // s1: 50000-15000-5000(write-off) = 30000, 12 days overdue.
    // s2: 30000-5000-5000(pending cheque) = 20000, 1 day overdue.
    // Opening unpaid a1: 10000-5000 = 5000 current.
    expect(section.retailer.ageing).toEqual({
      current: 5000,
      d1_7: 20000,
      d8_15: 30000,
      d16_30: 0,
      d30plus: 0,
      total: 55000,
    });
    expect(section.retailer.overdueTotal).toBe(50000);
    expect(section.retailer.topOverdueRetailers).toEqual([
      { shopName: "আফিফা টেলিকম", overdue: 30000 },
      { shopName: "রহিম স্টোর", overdue: 20000 },
    ]);
    expect(section.retailer.overdueBySr).toEqual([
      { srName: "রাকিব", overdue: 30000 },
      { srName: "সুমন", overdue: 20000 },
    ]);
    expect(section.retailer.overdueByBrand).toEqual([
      { brand: "TECNO", overdue: 30000 },
      { brand: "VIVO", overdue: 20000 },
    ]);
  });

  it("supplier payable/advance/overdue follow the accounting balance", () => {
    // sup1: (20000 opening - 5000 opening allocation)
    //   + (100000-10000 legacy-25000 allocated) - 0 unallocated
    //   = 80000. Opening allocation must subtract (audit fix).
    // sup2: 0 + 0 - 10000 unallocated advance = -10000.
    expect(section.supplier.payableTotal).toBe(80000);
    expect(section.supplier.advanceTotal).toBe(10000);
    expect(section.supplier.overdueTotal).toBe(65000);
    expect(section.supplier.ageing.current).toBe(15000);
    expect(section.supplier.topPayable).toEqual([
      { name: "টেকনো ডিস্ট্রিবিউশন", payable: 80000, overdue: 65000 },
    ]);
  });

  it("SR commission accrued/paid/payable + target/collection", () => {
    expect(section.sr.accruedTotal).toBe(12000);
    expect(section.sr.paidTotal).toBe(3000);
    expect(section.sr.payableTotal).toBe(9000);
    expect(section.sr.targetTotal).toBe(40000);
    expect(section.sr.collectedMonthTotal).toBe(32000);
    expect(section.sr.rows[0]).toMatchObject({
      srName: "রাকিব",
      payable: 5000,
      collectedMonth: 27000,
      targetPct: 90,
    });
  });

  it("policy receivable by brand/ageing, claim overdue and expected", () => {
    expect(section.policy?.receivableTotal).toBe(25000);
    expect(section.policy?.ageing).toEqual({ d0_30: 10000, d31_60: 15000, d61_90: 0, d90plus: 0 });
    expect(section.policy?.byBrand).toEqual([
      { brand: "TECNO", receivable: 15000, accruals: 1 },
      { brand: "VIVO", receivable: 10000, accruals: 1 },
    ]);
    expect(section.policy?.cashbackOutstanding).toBe(10000);
    expect(section.policy?.unclaimedReceivable).toBe(10000);
    expect(section.policy?.srPayable).toBe(8000);
    expect(section.policy?.retailerPayable).toBe(6000);
    expect(section.policy?.overdueClaims).toBe(1);
    expect(section.policy?.overdueClaimAmount).toBe(13000);
    expect(section.policy?.expectedClaimAmount).toBe(10000);
    expect(section.policy?.nextExpectedDueDate).toBe("2027-01-05");
  });

  it("safe variant strips policy everywhere; full keeps it", () => {
    const safe = dealerSectionForVariant(section, "safe");
    expect(safe.policy).toBeNull();
    const safeText = JSON.stringify(dealerSectionTables(safe, "safe"));
    expect(safeText).not.toContain("পলিসি");
    expect(
      dealerSummaryLines(safe, "safe")
        .map((l) => l.label)
        .join(),
    ).not.toContain("পলিসি");
    expect(dealerSectionText(section, "full")).toContain("ব্র্যান্ড পলিসি পাওনা");
    expect(dealerSectionText(safe, "safe")).not.toContain("পলিসি");
  });

  it("empty book renders a clean empty state", () => {
    const empty = shapeDealerNightlySection({
      ...raw,
      retailers: [],
      assignments: [],
      ledger: [],
      creditSales: [],
      collections: [],
      collectionAllocations: [],
      writeOffs: [],
      writeOffAllocations: [],
      suppliers: [],
      purchases: [],
      supplierEntries: [],
      supplierAllocations: [],
      legacyPayments: [],
      commissionAccruals: [],
      commissionPayouts: [],
      collectionTargets: [],
      policyAccruals: [],
      policySettlements: [],
      policyClaims: [],
    });
    expect(isDealerSectionEmpty(empty)).toBe(true);
    expect(dealerSummaryLines(empty, "full")).toEqual([
      { label: "ডিলার হাউস", value: "কোনো বকেয়া / দেনা নেই" },
    ]);
    expect(dealerSectionTables(empty, "safe")[0]?.rows).toEqual([]);
  });

  it("role matrix follows existing permissions", () => {
    expect(dealerNightlyVariantForRoles(["owner"], "combined")).toBe("full");
    expect(dealerNightlyVariantForRoles(["dealer_admin"], "boss")).toBe("full");
    expect(dealerNightlyVariantForRoles(["dealer_manager"], "combined")).toBeNull();
    expect(dealerNightlyVariantForRoles(["dealer_manager"], "dealer_house_branch")).toBe("safe");
    expect(dealerNightlyVariantForRoles(["branch_manager"], "dealer_house_branch")).toBe("safe");
    expect(dealerNightlyVariantForRoles(["branch_manager"], "brand_shop_branch")).toBeNull();
    expect(dealerNightlyVariantForRoles(["sales"], "dealer_house_branch")).toBeNull();
  });
});

describe("dealer section channels", () => {
  const branchReport = (dealer: DealerNightlySection | null): BranchNightlyReport => ({
    branchId: "house",
    branchName: "Central Dealer House",
    brand: null,
    isDealerHouse: true,
    date: "2026-12-27",
    sales: [],
    salesTotals: {
      count: 0,
      qty: 0,
      subtotal: 0,
      discount: 0,
      total: 0,
      paid: 0,
      due: 0,
      customerDue: 0,
      partnerDue: 0,
      retailerDue: 0,
      returned: 0,
    },
    stock: [],
    stockTotals: {
      products: 0,
      qty: 0,
      costValue: 0,
      retailValue: 0,
      damagedQty: 0,
      inTransitQty: 0,
    },
    expenses: [],
    expenseTotal: 0,
    pendingExpenseTotal: 0,
    customerDues: [],
    customerDueTotal: 0,
    customerCreditDueTotal: 0,
    customerOverdueTotal: 0,
    partnerGroups: [],
    partnerTotal: 0,
    dealer,
  });

  it("branch kinds: dealer image only for the dealer house", () => {
    expect(branchReportKinds(true)).toContain("image_dealer");
    expect(branchReportKinds(false)).not.toContain("image_dealer");
    expect(kindLabelBn("image_dealer")).toContain("ডিলার হাউস");
    expect(kindLabelBn("combined_image_dealer")).toContain("ডিলার হাউস");
  });

  it("combined carries the full section; branch PDF renders safe", async () => {
    const safe = dealerSectionForVariant(section, "safe");
    const combined = combineBranchReports("2026-12-27", [branchReport(safe)], [], {
      section,
      error: null,
    });
    expect(combined.dealer?.policy?.receivableTotal).toBe(25000);
    const branchPdf = await renderBranchPdf(branchReport(safe));
    expect(Buffer.from(branchPdf.slice(0, 5)).toString()).toBe("%PDF-");
    const combinedPdf = await renderCombinedPdf(combined);
    expect(Buffer.from(combinedPdf.slice(0, 5)).toString()).toBe("%PDF-");
    expect(combinedPdf.length).toBeGreaterThan(branchPdf.length);
  }, 30_000);

  it("boss summary rows/text include dealer only when attached", () => {
    const base: BranchDailySummary = {
      branchId: "house",
      branchName: "Central Dealer House",
      brand: null,
      isDealerHouse: true,
      date: "2026-12-27",
      salesCount: 1,
      totalSales: 1000,
      cashCollected: 1000,
      partnerReceivable: 0,
      expenses: 0,
      profit: 100,
      inStockCount: 10,
      inStockValue: 5000,
    };
    expect(
      summaryRows(base)
        .map((r) => r.label)
        .join(),
    ).not.toContain("রিটেইলার");
    const withDealer = { ...base, dealer: section };
    expect(summaryRows(withDealer).map((r) => r.label)).toContain("রিটেইলার বকেয়া");
    expect(branchDailySummaryText(withDealer)).toContain("ব্র্যান্ড পলিসি পাওনা");
    const failed = { ...base, dealer: null, dealerError: "boom" };
    expect(branchDailySummaryText(failed)).toContain("হিসাব আনা যায়নি");
  });

  it("migration 0110 allows kinds and scopes read access by role", () => {
    expect(mig110).toContain("'image_dealer'");
    expect(mig110).toContain("'combined_image_dealer'");
    expect(mig110).toContain("can_read_nightly_report(branch_id, kind)");
    expect(mig110).toContain("'dealer_manager'");
    expect(mig110).toContain("b.is_dealer_house");
    expect(mig110).toContain("'owner'");
    expect(mig110).toContain("DROP FUNCTION IF EXISTS public.can_read_nightly_report(uuid)");
  });
});

describe("chunk catch-up with pre-0110 files", () => {
  it("generates only the missing dealer image, no duplicate push path", async () => {
    const branches = [
      { id: "house", name: "Central Dealer House", brand: null, is_dealer_house: true },
      { id: "shop", name: "TECNO", brand: "Tecno", is_dealer_house: false },
    ];
    const existing = [
      ...BRANCH_FILE_KINDS.map((kind) => ({ branch_id: "house", kind })),
      ...BRANCH_FILE_KINDS.map((kind) => ({ branch_id: "shop", kind })),
      ...COMBINED_FILE_KINDS.filter((k) => k !== "combined_image_dealer").map((kind) => ({
        branch_id: null,
        kind,
      })),
    ];
    const uploads: string[] = [];
    const chain = (data: unknown) => {
      const c: Record<string, unknown> = {};
      for (const m of [
        "select",
        "eq",
        "is",
        "gte",
        "lte",
        "order",
        "limit",
        "in",
        "range",
        "not",
        "insert",
        "update",
      ])
        c[m] = () => c;
      c["maybeSingle"] = async () => ({ data: null, error: null });
      c["then"] = (res: (v: unknown) => void) => res({ data, error: null });
      return c;
    };
    const admin = {
      from: (table: string) =>
        chain(table === "branches" ? branches : table === "nightly_reports" ? existing : []),
      rpc: async () => ({ data: [], error: null }),
      storage: {
        from: () => ({
          upload: async (path: string) => {
            uploads.push(path);
            return { error: null };
          },
        }),
      },
    } as never;
    const r = await runNightlyReportsChunk(admin, "2026-12-27");
    expect(r.errors).toEqual([]);
    expect(r.complete).toBe(false); // combined dealer image next pass
    expect(uploads).toEqual(["2026-12-27/house/image_dealer.png"]);
  }, 30_000);
});
