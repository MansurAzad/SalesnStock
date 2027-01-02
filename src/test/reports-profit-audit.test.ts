import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  allocateInvoiceDiscount,
  cappedPartnerPending,
  downPaymentGross,
  latestPartnerBySale,
  lineCost,
  lineQty,
  livePartnerSaleIds,
  partnerDueBySale,
  saleKindFor,
} from "@/lib/report-math";
import { aggregateDailySales, aggregatePartnerPending } from "@/lib/boss-daily";
import { shapeSalesRegister, shapePurchaseRegister } from "@/lib/owner-reports";
import { aggregateMonthDues, openingCashForPeriod, topModels } from "@/lib/boss-monthly";
import { netSalesBreakdown } from "@/lib/sales-breakdown";
import { customerOutstanding } from "@/lib/customer-outstanding";
import { computeAccrualPreview, type PolicyMaster } from "@/lib/policy-incentive";
import { summarisePartnerReceivables } from "@/lib/insights-facts";
import {
  assignmentReportRows,
  balanceListSheet,
  statementInRange,
  EMPTY_REPORT_FILTERS,
} from "@/lib/retailer-reports";

const mig = readFileSync(
  join(process.cwd(), "drizzle/migrations/0130_reports_profit_audit_accounting.sql"),
  "utf8",
);
const journal = JSON.parse(
  readFileSync(join(process.cwd(), "drizzle/migrations/meta/_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string }[] };

describe("Xiaomi partner identity (discount once)", () => {
  // subtotal 24,000 gross, discount 1,000 once, total 23,000,
  // paid/down-payment-paid 2,800, partner 20,200.
  const sale = { id: "x1", total: 23000, paid: 2800, status: "completed" };
  it("paid + partner + dp_due = total", () => {
    expect(2800 + 20200 + 0).toBe(sale.total);
    const r = netSalesBreakdown([sale], [{ sale_id: "x1", amount: 20200, status: "pending" }]);
    expect(r.total).toBe(23000);
    expect(r.paidAtSale).toBe(2800);
    expect(r.receivable).toBe(20200);
    expect(r.paid + r.receivable + r.otherDue).toBe(r.total);
  });
  it("pending capped at total-paid, shared across cases", () => {
    const capped = cappedPartnerPending([
      { sale_id: "x1", amount: 15000, status: "pending", sales: sale },
      { sale_id: "x1", amount: 15000, status: "pending", sales: sale },
    ]);
    expect(capped.amount).toBe(20200);
  });
  it("returned sale partner due is 0", () => {
    const capped = cappedPartnerPending([
      {
        sale_id: "x1",
        amount: 20200,
        status: "pending",
        sales: { ...sale, status: "returned" },
      },
    ]);
    expect(capped.amount).toBe(0);
    expect(
      aggregatePartnerPending([
        {
          id: "c1",
          partner_id: "p1",
          amount: 99999,
          status: "pending",
          sale_id: "x1",
          sales: sale,
        } as never,
      ]).total,
    ).toBe(20200);
  });
  it("down-payment gross = paid + discount + dp_due", () => {
    // Base down payment 3,800 = 2,800 paid + 1,000 discount + 0 due;
    // with 500 still due and 2,300 paid it is the same gross.
    expect(downPaymentGross(2800, 1000, 0)).toBe(3800);
    expect(downPaymentGross(2300, 1000, 500)).toBe(3800);
  });
});

describe("20 button phones (quantity line)", () => {
  const line = {
    price: 20000,
    qty: 20,
    unit_cost: 700,
    item_id: null,
    product_id: "bp1",
    products: { brand: "Symphony", model: "B100", variant: null },
  };
  it("units = qty, cost = unit_cost*qty, profit 6,000", () => {
    expect(lineQty(line)).toBe(20);
    expect(lineCost(line)).toBe(14000);
    expect(line.price - lineCost(line)).toBe(6000);
  });
  it("daily aggregate counts 20 phones and 14,000 COGS", () => {
    const s = aggregateDailySales([
      { total: 20000, paid: 20000, status: "completed", sale_items: [line] },
    ]);
    expect(s.phones).toBe(20);
    expect(s.cogs).toBe(14000);
    expect(s.zeroCostUnits).toBe(0);
  });
  it("zero-cost quantity line is flagged by units", () => {
    const s = aggregateDailySales([
      {
        total: 20000,
        paid: 20000,
        status: "completed",
        sale_items: [{ ...line, unit_cost: 0 }],
      },
    ]);
    expect(s.zeroCostUnits).toBe(20);
  });
  it("top models count pieces, not rows", () => {
    const top = topModels([{ label: "Symphony B100", price: 20000, qty: 20 }]);
    expect(top[0]).toMatchObject({ count: 20, amount: 20000 });
  });
  it("register qty/product and purchase qty use the direct product", () => {
    const { rows, totals } = shapeSalesRegister(
      [
        {
          id: "s1",
          invoice_no: "INV-1",
          created_at: "2027-01-02T04:00:00Z",
          branch_id: "b1",
          sale_type: "cash",
          payment_method: "cash",
          status: "completed",
          subtotal: 20000,
          discount: 0,
          total: 20000,
          paid: 20000,
          customers: { name: "Rahim", phone: "018" },
          sale_items: [line],
        },
      ],
      () => "Konabari",
    );
    expect(rows[0]!.qty).toBe(20);
    expect(rows[0]!.products).toContain("Symphony B100");
    expect(totals.qty).toBe(20);
    const purchase = shapePurchaseRegister(
      [
        {
          id: "p1",
          created_at: "2027-01-02T04:00:00Z",
          branch_id: "b1",
          supplier_invoice: "SUP-1",
          total: 14000,
          paid: 14000,
          returned: 0,
          suppliers: { name: "ABC", phone: "017" },
          purchase_items: [
            {
              cost: 700,
              returned: false,
              qty: 20,
              product_id: "bp1",
              products: { brand: "Symphony", model: "B100", variant: null },
            },
          ],
        },
      ],
      () => "Konabari",
    );
    expect(purchase.rows[0]!.qty).toBe(20);
    expect(purchase.totals.qty).toBe(20);
  });
});

describe("due split + write-off", () => {
  it("customer due separate from partner receivable; write-off reduces due", () => {
    const partnerDue = partnerDueBySale([
      {
        sale_id: "s1",
        amount: 20200,
        status: "pending",
        sales: { total: 23000, paid: 2800, status: "completed" },
      },
    ]);
    const { rows, totals } = shapeSalesRegister(
      [
        {
          id: "s1",
          invoice_no: "INV-1",
          created_at: "2027-01-02T04:00:00Z",
          branch_id: "b1",
          sale_type: "installment",
          payment_method: "cash",
          status: "completed",
          subtotal: 24000,
          discount: 1000,
          total: 23000,
          paid: 2800,
          customers: { name: "Rahim", phone: "018" },
          sale_items: [{ price: 23000 }],
        },
        {
          id: "s2",
          invoice_no: "INV-2",
          created_at: "2027-01-02T05:00:00Z",
          branch_id: "b1",
          sale_type: "customer_credit",
          payment_method: "cash",
          status: "completed",
          subtotal: 10000,
          discount: 0,
          total: 10000,
          paid: 4000,
          customers: { name: "Karim", phone: "019" },
          sale_items: [{ price: 10000 }],
        },
      ],
      () => "Konabari",
      new Map([["s2", 1000]]),
      partnerDue,
    );
    expect(rows[0]!.partnerDue).toBe(20200);
    expect(rows[0]!.customerDue).toBe(0);
    expect(rows[1]!.customerDue).toBe(5000); // 10000-4000-1000 write-off
    expect(totals.customerDue).toBe(5000);
    expect(totals.partnerDue).toBe(20200);
    expect(totals.subtotal).toBe(34000);
    expect(totals.discount).toBe(1000);
  });
  it("customer outstanding subtracts write-offs", () => {
    expect(customerOutstanding(10000, 4000, 0, 0, 1000)).toBe(5000);
    expect(customerOutstanding(10000, 4000, 0, 0)).toBe(6000);
  });
});

describe("cash buckets + discount allocation", () => {
  it("customer_credit=due, retailer_credit=retailer, cancelled case not partner", () => {
    const live = livePartnerSaleIds([
      { sale_id: "a", status: "cancelled" },
      { sale_id: "b", status: "pending" },
      { sale_id: "c", status: "reversed" },
    ]);
    expect(live.has("a")).toBe(false);
    expect(saleKindFor("installment", live.has("a"))).toBe("kisti");
    expect(saleKindFor("installment", live.has("b"))).toBe("partner");
    expect(saleKindFor("customer_credit", false)).toBe("due");
    expect(saleKindFor("retailer_credit", false)).toBe("retailer");
    expect(saleKindFor("cash", false)).toBe("cash");
  });
  it("invoice discount allocated once, sums to the discount", () => {
    const shares = allocateInvoiceDiscount([15000, 9000], 1000);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(1000);
    expect(shares[0]).toBeCloseTo(625);
    // Profit: line price already net — discount never subtracted twice.
    const profit = 15000 - 10000 + (9000 - 6000);
    expect(profit).toBe(8000);
  });
  it("partner map: pending/settled only, latest wins", () => {
    const map = latestPartnerBySale([
      { sale_id: "s1", partner_id: "old", status: "pending", created_at: "2027-01-01" },
      { sale_id: "s1", partner_id: "new", status: "settled", created_at: "2027-01-02" },
      { sale_id: "s1", partner_id: "bad", status: "cancelled", created_at: "2027-01-03" },
    ]);
    expect(map.get("s1")!.partner_id).toBe("new");
  });
});

describe("monthly dues", () => {
  it("বাকি + dp-due + kisti; cancelled plan 0; supplier clamp + opening; ledger cash", () => {
    const dues = aggregateMonthDues({
      sales: [
        {
          id: "s1",
          total: 10000,
          paid: 4000,
          status: "completed",
          sale_type: "customer_credit",
          customer_id: "c1",
          created_at: "2027-01-02T04:00:00Z",
        },
        {
          id: "s2",
          total: 23000,
          paid: 2300,
          status: "completed",
          sale_type: "installment",
          customer_id: "c2",
          created_at: "2027-01-02T04:00:00Z",
        },
      ] as never,
      cases: [
        {
          sale_id: "s2",
          amount: 20200,
          status: "pending",
          created_at: "2027-01-02T04:00:00Z",
          settled_at: null,
        },
      ],
      purchases: [
        { total: 10000, paid: 12000, returned: 0, created_at: "2027-01-02T04:00:00Z" },
        { total: 8000, paid: 3000, returned: 0, created_at: "2027-01-02T04:00:00Z" },
      ],
      plans: [
        { id: "pl1", customer_id: "c3", created_at: "2027-01-01T04:00:00Z", status: "active" },
        { id: "pl2", customer_id: "c4", created_at: "2027-01-01T04:00:00Z", status: "cancelled" },
      ],
      installments: [
        { plan_id: "pl1", amount: 2000, paid_amount: 500, cancelled: false },
        { plan_id: "pl2", amount: 9000, paid_amount: 0, cancelled: false },
      ],
      monthEndIso: "2027-01-31T23:59:59Z",
      dpObligations: [
        { sale_id: "s2", customer_id: "c2", amount: 500, paid_now_amount: 2300 },
      ] as never,
      writeoffsBySale: new Map([["s1", 1000]]),
      supplierOpeningPayable: 7000,
      partnerLedgerReceived: 12345,
    });
    // বাকি 5000 (after write-off) + dp 500 + kisti 1500 = 7000.
    expect(dues.customerDues).toBe(7000);
    expect(dues.customersOwing).toBe(3);
    expect(dues.partner.pending).toBe(20200);
    expect(dues.partner.collected).toBe(12345);
    // Overpaid purchase clamped to 0, other 5000 + opening 7000.
    expect(dues.supplier.due).toBe(12000);
  });
  it("opening cash carries closing of last record before period", () => {
    expect(
      openingCashForPeriod({
        record: { day: "2026-12-28", opening_cash: 10000 },
        periodStart: "2027-01-01",
        cashNetSinceRecord: 3500,
      }),
    ).toEqual({ opening: 13500, known: true });
    expect(
      openingCashForPeriod({
        record: { day: "2027-01-01", opening_cash: 9000 },
        periodStart: "2027-01-01",
        cashNetSinceRecord: 999,
      }).opening,
    ).toBe(9000);
  });
});

describe("policy qty", () => {
  const policy = (partial: Partial<PolicyMaster>): PolicyMaster =>
    ({
      id: "p1",
      name: "Policy",
      brand: "Symphony",
      product_id: null,
      model: null,
      branch_id: null,
      starts_on: null,
      ends_on: null,
      policy_type: "per_imei",
      beneficiary: "sr",
      funder: "dealer_house",
      fixed_amount: 50,
      percent: 0,
      slab: null,
      min_qty: 1,
      stacking: true,
      active: true,
      claim_deadline: null,
      sale_types: ["all"],
      note: null,
      expected_days: 30,
      sr_route: "via_dealer_house",
      cancelled_at: null,
      cancellation_reason: null,
      created_at: "2027-01-01T00:00:00Z",
      updated_at: "2027-01-01T00:00:00Z",
      ...partial,
    }) as PolicyMaster;
  it("fixed per piece × qty; min_qty counts pieces", () => {
    const sale = {
      branch_id: "b1",
      sale_type: "cash",
      date: "2027-01-02",
      items: [{ imei: null, brand: "Symphony", model: "B100", price: 20000, qty: 20 }],
    } as never;
    const lines = computeAccrualPreview([policy({ min_qty: 20 })], sale);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.amount).toBe(1000); // 50 × 20 pcs
    expect(computeAccrualPreview([policy({ min_qty: 21 })], sale)).toHaveLength(0);
  });
});

describe("insights partner cap", () => {
  it("caps per sale and zeroes returned", () => {
    const r = summarisePartnerReceivables({
      cases: [
        {
          status: "pending",
          amount: 99999,
          partner_id: "p1",
          branch_id: "b1",
          sale_id: "s1",
          sales: { total: 23000, paid: 2800, status: "completed" },
        },
        {
          status: "pending",
          amount: 5000,
          partner_id: "p1",
          branch_id: "b1",
          sale_id: "s2",
          sales: { total: 10000, paid: 0, status: "returned" },
        },
      ],
      ledger: [],
      partnerNames: new Map([["p1", "Partner"]]),
      branchNames: new Map([["b1", "Konabari"]]),
    });
    expect(r.pending_amount).toBe(20200);
  });
});

describe("retailer reports", () => {
  const retailer = {
    id: "r1",
    shop_name: "Afifa Telecom",
    owner_name: "Afifa",
    area: "Konabari",
    phone: "017",
  } as never;
  const assignment = {
    id: "a1",
    retailer_id: "r1",
    sr_user_id: "sr1",
    brand: "TECNO",
    active: false,
  } as never;
  it("overdue as-of period end; opening-in-period; inactive flagged", () => {
    const rows = assignmentReportRows({
      retailers: [retailer],
      assignments: [assignment],
      ledger: [
        {
          id: "l1",
          assignment_id: "a1",
          entry_type: "opening",
          debit: 10000,
          credit: 0,
          entry_date: "2027-01-05",
          created_at: "2027-01-05T04:00:00Z",
        },
        {
          id: "l2",
          assignment_id: "a1",
          entry_type: "sale",
          debit: 50000,
          credit: 0,
          entry_date: "2027-01-10",
          created_at: "2027-01-10T04:00:00Z",
        },
      ] as never,
      sales: [
        {
          id: "s1",
          assignment_id: "a1",
          retailer_id: "r1",
          total: 50000,
          paid: 0,
          status: "completed",
          due_date: "2027-01-20",
          created_at: "2027-01-10T04:00:00Z",
        },
      ] as never,
      collections: [
        {
          id: "c1",
          assignment_id: "a1",
          amount: 50000,
          status: "active",
          cheque_status: "not_applicable",
          collected_on: "2027-02-05",
        },
      ] as never,
      allocations: [
        { collection_id: "c1", sale_id: "s1", allocation_type: "invoice", amount: 50000 },
      ] as never,
      filters: { ...EMPTY_REPORT_FILTERS, from: "2027-01-01", to: "2027-01-31" },
      today: "2027-02-10",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.opening).toBe(10000);
    expect(rows[0]!.sales).toBe(50000);
    // February collection must not erase January-end overdue.
    expect(rows[0]!.overdue).toBe(50000);
    expect(rows[0]!.active).toBe(false);
  });
  it("statement sorts by entry_date; Excel Other total present", () => {
    const stmt = statementInRange(
      [
        {
          id: "l2",
          assignment_id: "a1",
          entry_type: "sale",
          debit: 5000,
          credit: 0,
          entry_date: "2027-01-10",
          created_at: "2027-01-01T04:00:00Z",
        },
        {
          id: "l1",
          assignment_id: "a1",
          entry_type: "opening",
          debit: 10000,
          credit: 0,
          entry_date: "2027-01-05",
          created_at: "2027-01-20T04:00:00Z",
        },
      ] as never,
      "a1",
      "",
      "",
    );
    expect(stmt.rows.map((r) => r.id)).toEqual(["l1", "l2"]);
    expect(stmt.closingBalance).toBe(15000);
    const sheet = balanceListSheet([
      {
        retailer_id: "r1",
        shop_name: "Afifa",
        owner_name: "",
        area: "",
        phone: "",
        assignments: [],
        opening: 10000,
        sales: 50000,
        collections: 20000,
        other: -3000,
        closing: 37000,
        overdue: 0,
        last_transaction: null,
      },
    ]);
    const totalRow = sheet.rows[sheet.rows.length - 1]!;
    expect(totalRow).toContain(-3000);
  });
});

describe("migration 0130 + Accounts untouched", () => {
  it("journal idx 130 in order", () => {
    const last = journal.entries[journal.entries.length - 1]!;
    expect(last.idx).toBeGreaterThanOrEqual(130);
    expect(
      journal.entries.some(
        (e) => e.idx === 130 && e.tag === "0130_reports_profit_audit_accounting",
      ),
    ).toBe(true);
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i));
  });
  it("restores dropped wrappers and fixes cap/supplier/button", () => {
    for (const fragment of [
      "acct_subledger_totals_0130_inner",
      "down_payment_due_receivable",
      "customer_sale_due",
      "sale_type <> 'customer_credit'",
      "least(sum(f.amount)",
      "greatest(s.total - s.paid, 0)",
      "e.kind <> 'opening'",
      "allocation_type = 'opening'",
      "button_phone_cogs",
      "p.kind = 'phone'",
      "retailer_writeoff_expense",
      "Internal transfer settlement",
      "internal_eliminated",
      "claim_open_count",
      "sales_order_open_count",
      "sr_visits_completed_period",
      "bank_recon_unmatched_lines",
      "acct_balance_sheet_as_of_0130_inner",
    ]) {
      expect(mig).toContain(fragment);
    }
    // Rename-once guards make re-apply idempotent.
    expect(mig).toContain("to_regprocedure(");
  });
  it("accounts.tsx byte-identical to main dfe6358a", () => {
    const bytes = readFileSync(join(process.cwd(), "src/routes/_authenticated/accounts.tsx"));
    const sha = createHash("sha256").update(bytes).digest("hex");
    expect(sha.startsWith("ba7e95d4")).toBe(true);
  });
});
