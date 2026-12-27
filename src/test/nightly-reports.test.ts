import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import {
  buildMonthlyReportPushPayload,
  buildNightlyReportPushPayload,
  combineBranchReports,
  combineMonthlyReports,
  formatMonthBn,
  isLastDayOfMonth,
  monthRange,
  shapeBranchMonthlyReport,
  shapeCashSummary,
  formatDateBn,
  formatTaka,
  nightlyReportFileName,
  nightlyReportStoragePath,
  pendingAutoSaveFiles,
  shapeBranchReport,
  shapeExpenses,
  type BranchNightlyReport,
} from "@/lib/nightly-reports";
import {
  renderBranchImage,
  renderBranchMonthlyPdf,
  renderBranchPdf,
  renderCombinedImage,
  renderCombinedMonthlyPdf,
  renderCombinedPdf,
} from "@/lib/nightly-reports-render.server";
import { autoSaveScope } from "@/lib/nightly-auto-save";
import mig0086Raw from "../../drizzle/migrations/0086_nightly_reports.sql?raw";
import vercelRaw from "../../vercel.json?raw";

const branch = {
  id: "b1",
  name: "TECNO Showroom Konabari",
  brand: "TECNO",
  is_dealer_house: false,
};

function fixtureReport(): BranchNightlyReport {
  return shapeBranchReport({
    branch,
    date: "2026-12-12",
    sales: [
      {
        id: "s1",
        invoice_no: "INV-1",
        created_at: "2026-12-12T05:00:00Z",
        branch_id: "b1",
        sale_type: "cash",
        payment_method: "cash",
        status: "completed",
        subtotal: 16499,
        discount: 500,
        total: 15999,
        paid: 15999,
        customers: { name: "আরিফ হোসেন", phone: "01700000000" },
        sale_items: [
          {
            price: 15999,
            inventory_items: { products: { brand: "TECNO", model: "Spark 20", variant: "8/256" } },
          },
        ],
      },
      {
        id: "s2",
        invoice_no: "INV-2",
        created_at: "2026-12-12T06:00:00Z",
        branch_id: "b1",
        sale_type: "installment",
        payment_method: "cash",
        status: "completed",
        subtotal: 24449,
        discount: 0,
        total: 24449,
        paid: 12000,
        customers: { name: "হালাল উদ্দিন", phone: null },
        sale_items: [
          {
            price: 24449,
            inventory_items: { products: { brand: "TECNO", model: "Camon 30", variant: null } },
          },
        ],
      },
    ],
    stock: [
      {
        product_id: "p1",
        brand: "TECNO",
        model: "Spark 20",
        variant: "8/256",
        qty: 10,
        cost_value: 130000,
        retail_value: 159990,
        damaged_qty: 1,
        in_transit_qty: 2,
      },
    ],
    expenses: [
      {
        id: "e1",
        expense_date: "2026-12-12",
        category: "দোকান ভাড়া",
        amount: 15000,
        method: "cash",
        status: "approved",
        note: "ডিসেম্বর",
        voucher_no: "V-1",
        bill_no: null,
      },
      {
        id: "e2",
        expense_date: "2026-12-12",
        category: "চা-নাস্তা",
        amount: 300,
        method: "cash",
        status: "pending",
        note: null,
        voucher_no: null,
        bill_no: null,
      },
      {
        id: "e3",
        expense_date: "2026-12-12",
        category: "ভুল এন্ট্রি",
        amount: 999,
        method: "cash",
        status: "rejected",
        note: null,
        voucher_no: null,
        bill_no: null,
      },
    ],
    customerDues: [
      {
        customer_id: "c1",
        name: "কিস্তি গ্রাহক",
        phone: "01800000000",
        branch_id: "b1",
        due_count: 3,
        due_amount: 9000,
        overdue_count: 1,
        overdue_amount: 3000,
        oldest_due_date: "2026-11-01",
      },
    ],
    financeCases: [
      {
        id: "f1",
        created_at: "2026-12-10T05:00:00Z",
        branch_id: "b1",
        partner_id: "partner-1",
        customer_name: "হালাল উদ্দিন",
        customer_phone: null,
        amount: 12449,
        status: "pending",
        sales: { invoice_no: "INV-2" },
      },
    ],
    partnerName: () => "PalmPay",
  });
}

describe("nightly report shaping", () => {
  it("shapes sales/stock/expense/due with pending+rejected expense rules", () => {
    const r = fixtureReport();
    expect(r.salesTotals).toMatchObject({ count: 2, total: 40448, paid: 27999, due: 12449 });
    expect(r.stockTotals).toMatchObject({ qty: 10, costValue: 130000, retailValue: 159990 });
    expect(r.expenses).toHaveLength(1);
    expect(r.expenseTotal).toBe(15000);
    expect(r.pendingExpenseTotal).toBe(300);
    expect(r.customerDueTotal).toBe(9000);
    expect(r.partnerTotal).toBe(12449);
    expect(r.partnerGroups[0]?.partner).toBe("PalmPay");
    // No IMEI anywhere in the model.
    expect(JSON.stringify(r)).not.toMatch(/imei/i);
  });

  it("shapeExpenses drops rejected and separates pending", () => {
    const out = shapeExpenses([
      {
        id: "1",
        expense_date: "2026-12-12",
        category: "a",
        amount: "100",
        method: "cash",
        status: "approved",
        note: null,
        voucher_no: null,
        bill_no: null,
      },
      {
        id: "2",
        expense_date: "2026-12-12",
        category: "b",
        amount: 50,
        method: "cash",
        status: "pending",
        note: null,
        voucher_no: null,
        bill_no: null,
      },
    ]);
    expect(out.total).toBe(100);
    expect(out.pendingTotal).toBe(50);
  });

  it("combines branches into grand totals", () => {
    const a = fixtureReport();
    const b = { ...fixtureReport(), branchId: "b2", branchName: "Vivo Mouchak" };
    const combined = combineBranchReports("2026-12-12", [a, b]);
    expect(combined.totals.salesTotal).toBe(80896);
    expect(combined.totals.stockQty).toBe(20);
    expect(combined.totals.partnerTotal).toBe(24898);
  });

  it("names files and storage paths deterministically", () => {
    expect(
      nightlyReportFileName({
        branchName: "TECNO Showroom Konabari",
        date: "2026-12-12",
        kind: "image_sales",
      }),
    ).toBe("tecno-showroom-konabari_2026-12-12_sales.png");
    expect(
      nightlyReportFileName({ branchName: null, date: "2026-12-12", kind: "combined_pdf" }),
    ).toBe("all-branches_2026-12-12_pdf.pdf");
    expect(nightlyReportStoragePath({ date: "2026-12-12", branchId: "b1", kind: "pdf" })).toBe(
      "2026-12-12/b1/pdf.pdf",
    );
    expect(
      nightlyReportStoragePath({ date: "2026-12-12", branchId: null, kind: "combined_image_due" }),
    ).toBe("2026-12-12/combined/combined_image_due.png");
  });

  it("formats taka and Bangla dates", () => {
    expect(formatTaka(119398)).toBe("৳1,19,398");
    expect(formatDateBn("2026-12-12")).toBe("12 ডিসেম্বর 2026");
  });

  it("builds the manager push payload with deep link", () => {
    const payload = buildNightlyReportPushPayload({
      branchId: "b1",
      branchName: "TECNO Showroom Konabari",
      date: "2026-12-12",
    });
    expect(payload.type).toBe("nightly-report");
    expect(payload.title).toBe("আজকের রিপোর্ট তৈরি");
    expect(payload.url).toBe("/nightly-reports?date=2026-12-12&save=1");
  });

  it("pending auto-save excludes saved ids; scope is own branch / combined", () => {
    expect(pendingAutoSaveFiles([{ id: "1" }, { id: "2" }], ["1"])).toEqual([{ id: "2" }]);
    expect(autoSaveScope({ roles: ["branch_manager"], branch_id: "b1" })).toEqual({
      branchId: "b1",
    });
    expect(autoSaveScope({ roles: ["dealer_admin"], branch_id: "house" })).toEqual({
      branchId: "house",
    });
    expect(autoSaveScope({ roles: ["super_admin"], branch_id: null })).toEqual({ branchId: null });
    expect(autoSaveScope({ roles: ["sales"], branch_id: "b1" })).toBeNull();
    // 0110: owner is a full audience (combined); dealer_manager
    // auto-saves only when pinned to the dealer house branch.
    expect(autoSaveScope({ roles: ["owner"], branch_id: null })).toEqual({ branchId: null });
    expect(autoSaveScope({ roles: ["dealer_manager"], branch_id: "house" })).toEqual({
      branchId: "house",
    });
    expect(autoSaveScope({ roles: ["dealer_manager"], branch_id: null })).toBeNull();
    expect(autoSaveScope({ roles: ["branch_manager"], branch_id: null })).toBeNull();
  });
});

describe("nightly report rendering (Bangla PDF + PNG smoke)", () => {
  it("renders a branch PDF with embedded Bangla font", async () => {
    const bytes = await renderBranchPdf(fixtureReport());
    expect(bytes.length).toBeGreaterThan(5000);
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
  }, 30000);

  it("renders combined PDF with a page per branch section", async () => {
    const a = fixtureReport();
    const b = { ...fixtureReport(), branchId: "b2", branchName: "Vivo Mouchak" };
    const bytes = await renderCombinedPdf(combineBranchReports("2026-12-12", [a, b]));
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(3);
  }, 30000);

  it("renders 1080px-wide non-blank PNGs for every category", async () => {
    const report = fixtureReport();
    for (const category of ["sales", "stock", "expense", "due"] as const) {
      const png = await renderBranchImage(report, category);
      expect(png.length).toBeGreaterThan(5000);
      // PNG signature + IHDR width/height.
      expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      const width = new DataView(png.buffer, png.byteOffset).getUint32(16);
      const height = new DataView(png.buffer, png.byteOffset).getUint32(20);
      expect(width).toBe(1080);
      expect(height).toBeGreaterThan(400);
    }
    const combined = await renderCombinedImage(
      combineBranchReports("2026-12-12", [report]),
      "summary",
    );
    expect(combined.length).toBeGreaterThan(5000);
  }, 60000);
});

describe("migration 0086 + cron pins", () => {
  const mig = mig0086Raw.toLowerCase();
  it("creates the table, partial uniques, scoped RLS, no client writes", () => {
    expect(mig).toContain("create table if not exists public.nightly_reports");
    expect(mig).toContain("nightly_reports_branch_unique");
    expect(mig).toContain("nightly_reports_combined_unique");
    expect(mig).toContain("can_read_nightly_report");
    expect(mig).toContain("'branch_manager'");
    expect(mig).toContain("'dealer_admin'");
    expect(mig).toContain("revoke insert, update, delete on public.nightly_reports");
    expect(mig).toContain("'nightly-reports'");
    expect(mig).toContain("nightly_stock_on_hand");
    expect(mig).toContain("nightly_customer_dues");
  });

  it("vercel cron runs 23:00 Dhaka (17:00 UTC)", () => {
    const vercel = JSON.parse(vercelRaw) as { crons: { path: string; schedule: string }[] };
    expect(vercel.crons).toContainEqual({
      path: "/api/nightly-reports/run",
      schedule: "0 17 * * *",
    });
  });
});

describe("monthly reports", () => {
  it("detects month-end and month ranges (incl. leap February)", () => {
    expect(isLastDayOfMonth("2026-12-31")).toBe(true);
    expect(isLastDayOfMonth("2026-12-30")).toBe(false);
    expect(isLastDayOfMonth("2028-02-29")).toBe(true);
    expect(isLastDayOfMonth("2026-02-28")).toBe(true);
    expect(isLastDayOfMonth("2026-02-29")).toBe(false);
    expect(monthRange("2026-12")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(monthRange("2028-02")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(formatMonthBn("2026-12")).toBe("ডিসেম্বর 2026");
  });

  it("shapes cash summary with HQ deposits separated", () => {
    const cash = shapeCashSummary(1000, [
      { kind: "income", amount: 50000, method: "cash", category: "Sale" },
      { kind: "income", amount: 20000, method: "bkash", category: "Sale" },
      { kind: "expense", amount: 15000, method: "cash", category: "Rent" },
      { kind: "expense", amount: 30000, method: "cash", category: "HQ deposit" },
    ]);
    expect(cash).toMatchObject({
      moneyIn: 70000,
      moneyOut: 45000,
      expenses: 15000,
      hqDeposits: 30000,
      closingCash: 1000 + 50000 - 45000,
    });
  });

  it("shapes a branch monthly report and combined totals", () => {
    const daily = fixtureReport();
    const monthly = shapeBranchMonthlyReport({
      branch,
      month: "2026-12",
      sales: [],
      purchases: [
        {
          id: "p1",
          created_at: "2026-12-05T05:00:00Z",
          branch_id: "b1",
          supplier_invoice: "SUP-1",
          total: 130000,
          paid: 100000,
          returned: 0,
          suppliers: { name: "TECNO Dealer", phone: null },
          purchase_items: [
            {
              cost: 13000,
              returned: false,
              inventory_items: { products: { brand: "TECNO", model: "Spark 20", variant: null } },
            },
          ],
        },
      ],
      expenses: [],
      transactions: [{ kind: "expense", amount: 30000, method: "cash", category: "HQ deposit" }],
      openingCash: 5000,
      stock: [],
      customerDues: [],
      financeCases: [],
      partnerName: () => "PalmPay",
    });
    expect(monthly.from).toBe("2026-12-01");
    expect(monthly.to).toBe("2026-12-31");
    expect(monthly.purchaseTotals).toMatchObject({ count: 1, total: 130000, due: 30000 });
    expect(monthly.cash.hqDeposits).toBe(30000);
    expect(daily.branchName).toBe(monthly.branchName);
    const combined = combineMonthlyReports("2026-12", [monthly, monthly]);
    expect(combined.totals.purchaseTotal).toBe(260000);
    expect(combined.totals.hqDeposits).toBe(60000);
  });

  it("builds monthly push payloads for manager and super admin", () => {
    const mgr = buildMonthlyReportPushPayload({
      branchId: "b1",
      branchName: "TECNO Showroom Konabari",
      month: "2026-12",
    });
    expect(mgr.title).toBe("মাসিক রিপোর্ট তৈরি");
    expect(mgr.url).toBe("/nightly-reports?tab=monthly&month=2026-12&save=1");
    const admin = buildMonthlyReportPushPayload({
      branchId: null,
      branchName: null,
      month: "2026-12",
    });
    expect(admin.body).toContain("সব শাখার");
  });

  it("renders monthly PDFs (branch + combined)", async () => {
    const monthly = shapeBranchMonthlyReport({
      branch,
      month: "2026-12",
      sales: [],
      purchases: [],
      expenses: [],
      transactions: [],
      openingCash: 0,
      stock: [
        {
          product_id: "p1",
          brand: "TECNO",
          model: "Spark 20",
          variant: "8/256",
          qty: 10,
          cost_value: 130000,
          retail_value: 159990,
        },
      ],
      customerDues: [],
      financeCases: [],
      partnerName: () => "PalmPay",
    });
    const branchPdf = await renderBranchMonthlyPdf(monthly);
    expect(Buffer.from(branchPdf.slice(0, 5)).toString()).toBe("%PDF-");
    const combinedPdf = await renderCombinedMonthlyPdf(
      combineMonthlyReports("2026-12", [monthly, { ...monthly, branchId: "b2" }]),
    );
    const doc = await PDFDocument.load(combinedPdf);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(3);
  }, 30000);
});
