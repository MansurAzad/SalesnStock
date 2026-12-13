import { describe, expect, it } from "vitest";

import type { RetailerSrAssignment } from "@/lib/retailers";
import {
  agingReport,
  assignmentBalance,
  canTransactAssignment,
  collectionsInMonth,
  commissionTotalsPerSr,
  creditSalePreview,
  daysBetween,
  dueReminders,
  fifoAllocationPreview,
  openingUnpaidPerAssignment,
  saleBalance,
  salePaidTotal,
  searchStock,
  statementRows,
  stockForBrand,
  unpaidInvoices,
  validateCollectionInput,
  validateCreditSaleInput,
  validateReason,
  whatsappLink,
  type DealerStockItem,
  type RetailerCollection,
  type RetailerCollectionAllocation,
  type RetailerCreditSale,
  type RetailerLedgerEntry,
  type SrCommissionAccrual,
} from "@/lib/retailer-credit";

const TODAY = "2026-12-13";

const sale = (patch: Partial<RetailerCreditSale> & { id: string }): RetailerCreditSale => ({
  invoice_no: `INV-${patch.id}`,
  branch_id: "dealer-house",
  retailer_id: "retailer-1",
  assignment_id: "assign-1",
  sr_user_id: "sr-a",
  sale_type: "retailer_credit",
  subtotal: 10000,
  discount: 0,
  total: 10000,
  paid: 0,
  payment_method: "cash",
  status: "active",
  due_date: "2026-12-20",
  created_at: "2026-12-01T00:00:00Z",
  returned_at: null,
  ...patch,
});

const allocation = (
  patch: Partial<RetailerCollectionAllocation> & { collection_id: string },
): RetailerCollectionAllocation => ({
  sale_id: null,
  allocation_type: "invoice",
  amount: 0,
  ...patch,
});

const collection = (patch: Partial<RetailerCollection> & { id: string }): RetailerCollection => ({
  receipt_no: `RC-${patch.id}`,
  assignment_id: "assign-1",
  retailer_id: "retailer-1",
  sr_user_id: "sr-a",
  branch_id: "dealer-house",
  amount: 1000,
  method: "cash",
  reference: null,
  cheque_no: null,
  cheque_date: null,
  cheque_status: null,
  status: "active",
  collected_by: "sr-a",
  collected_on: "2026-12-10",
  note: null,
  transaction_id: null,
  created_at: "2026-12-10T00:00:00Z",
  ...patch,
});

const ledgerEntry = (
  patch: Partial<RetailerLedgerEntry> & { id: string },
): RetailerLedgerEntry => ({
  assignment_id: "assign-1",
  retailer_id: "retailer-1",
  sr_user_id: "sr-a",
  entry_type: "sale",
  debit: 0,
  credit: 0,
  balance_after: null,
  sale_id: null,
  collection_id: null,
  entry_date: "2026-12-01",
  note: null,
  created_at: "2026-12-01T00:00:00Z",
  ...patch,
});

const assignment = (
  patch: Partial<RetailerSrAssignment> & { id: string },
): RetailerSrAssignment => ({
  retailer_id: "retailer-1",
  sr_user_id: "sr-a",
  brand: "Samsung",
  opening_due: 0,
  active: true,
  assigned_by: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  ...patch,
});

describe("assignment balance + statement", () => {
  const ledger = [
    ledgerEntry({
      id: "l2",
      entry_type: "collection",
      credit: 4000,
      entry_date: "2026-12-05",
      created_at: "2026-12-05T00:00:00Z",
    }),
    ledgerEntry({ id: "l1", entry_type: "opening", debit: 5000, entry_date: "2026-12-01" }),
    ledgerEntry({
      id: "l3",
      debit: 10000,
      entry_date: "2026-12-03",
      created_at: "2026-12-03T00:00:00Z",
    }),
    ledgerEntry({ id: "other", assignment_id: "assign-2", debit: 777 }),
  ];

  it("sums debit minus credit for one assignment only", () => {
    expect(assignmentBalance(ledger, "assign-1")).toBe(11000);
    expect(assignmentBalance(ledger, "assign-2")).toBe(777);
    expect(assignmentBalance([], "assign-1")).toBe(0);
  });

  it("prefers the latest balance_after when present", () => {
    const withAfter = [
      ...ledger,
      ledgerEntry({
        id: "l4",
        credit: 1000,
        balance_after: 10000,
        entry_date: "2026-12-06",
        created_at: "2026-12-06T00:00:00Z",
      }),
    ];
    expect(assignmentBalance(withAfter, "assign-1")).toBe(10000);
  });

  it("builds statement rows in date order with a running balance", () => {
    const rows = statementRows(ledger, "assign-1");
    expect(rows.map((r) => r.id)).toEqual(["l1", "l3", "l2"]);
    expect(rows.map((r) => r.running_balance)).toEqual([5000, 15000, 11000]);
  });
});

describe("invoice balances", () => {
  const allocations = [
    allocation({ collection_id: "c1", sale_id: "s1", amount: 3000 }),
    allocation({ collection_id: "c2", sale_id: "s1", amount: 1000 }),
    allocation({ collection_id: "c2", sale_id: "s2", amount: 500 }),
    allocation({ collection_id: "c2", allocation_type: "advance", amount: 200 }),
  ];

  it("balance = total - sales.paid (applied collections already raise paid)", () => {
    // Paid-at-sale 2000 + applied collections 4000 are all inside
    // sales.paid server-side; allocations must not be subtracted again.
    const s1 = sale({ id: "s1", total: 10000, paid: 6000 });
    expect(saleBalance(s1, allocations)).toBe(4000);
    expect(salePaidTotal(s1)).toBe(6000);
  });

  it("pending-cheque allocations reserve balance until the cheque clears", () => {
    const s1 = sale({ id: "s1", total: 10000, paid: 6000 });
    const pending = [allocation({ collection_id: "cheque-1", sale_id: "s1", amount: 2500 })];
    const collections = [
      collection({ id: "cheque-1", method: "cheque", cheque_status: "pending" }),
    ];
    expect(saleBalance(s1, pending, collections)).toBe(1500);
    // Once cleared, apply_collection raises sales.paid instead.
    const cleared = sale({ id: "s1", total: 10000, paid: 8500 });
    expect(
      saleBalance(cleared, pending, [
        collection({ id: "cheque-1", method: "cheque", cheque_status: "cleared" }),
      ]),
    ).toBe(1500);
  });

  it("returned sales owe nothing and over-allocation clamps at zero", () => {
    expect(saleBalance(sale({ id: "s1", status: "returned" }), allocations)).toBe(0);
    expect(saleBalance(sale({ id: "s2", total: 400, paid: 500 }), allocations)).toBe(0);
  });

  it("unpaid invoices come oldest due date first", () => {
    const sales = [
      sale({ id: "late", due_date: "2026-12-25" }),
      sale({ id: "early", due_date: "2026-12-01" }),
      sale({ id: "paid", total: 100, paid: 100 }),
    ];
    const unpaid = unpaidInvoices(sales, [], TODAY);
    expect(unpaid.map((u) => u.sale.id)).toEqual(["early", "late"]);
    expect(unpaid[0]?.daysOverdue).toBe(12);
  });
});

describe("opening due + ageing", () => {
  const assignments = [
    assignment({ id: "assign-1", opening_due: 5000 }),
    assignment({ id: "assign-2", opening_due: 2000, sr_user_id: "sr-b" }),
  ];
  const collections = [
    collection({ id: "c1" }),
    collection({ id: "c2", assignment_id: "assign-2" }),
  ];
  const allocations = [
    allocation({ collection_id: "c1", allocation_type: "opening", amount: 1500 }),
    allocation({ collection_id: "c2", allocation_type: "opening", amount: 2500 }),
  ];

  it("opening unpaid is opening_due minus opening allocations, clamped", () => {
    const opening = openingUnpaidPerAssignment(assignments, collections, allocations);
    expect(opening.get("assign-1")).toBe(3500);
    expect(opening.get("assign-2")).toBe(0);
    // A bounced cheque collection is void: its opening allocation frees up.
    const voided = openingUnpaidPerAssignment(
      assignments,
      [collection({ id: "c1", status: "void", cheque_status: "bounced" }), collections[1]!],
      allocations,
    );
    expect(voided.get("assign-1")).toBe(5000);
  });

  it("buckets unpaid invoices by days overdue, opening in current", () => {
    const sales = [
      sale({ id: "current", total: 1000, due_date: "2026-12-20" }),
      sale({ id: "d5", total: 2000, due_date: "2026-12-08" }),
      sale({ id: "d10", total: 3000, due_date: "2026-12-03" }),
      sale({ id: "d20", total: 4000, due_date: "2026-11-23" }),
      sale({ id: "d40", total: 5000, due_date: "2026-11-03" }),
    ];
    const report = agingReport({ sales, allocations, assignments, collections, today: TODAY });
    expect(report.totals).toEqual({
      current: 4500, // 1000 invoice + 3500 opening
      d1_7: 2000,
      d8_15: 3000,
      d16_30: 4000,
      d30plus: 5000,
      total: 18500,
    });
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]?.assignment_id).toBe("assign-1");
  });

  it("due reminders list only overdue, most overdue first", () => {
    const sales = [
      sale({ id: "a", due_date: "2026-12-10" }),
      sale({ id: "b", due_date: "2026-11-01" }),
      sale({ id: "c", due_date: "2026-12-31" }),
    ];
    expect(dueReminders(sales, [], TODAY).map((r) => r.sale.id)).toEqual(["b", "a"]);
  });
});

describe("collections + commission totals", () => {
  it("monthly collections exclude pending/bounced cheques and void rows", () => {
    const rows = [
      collection({ id: "1", amount: 1000, collected_on: "2026-12-02" }),
      collection({
        id: "2",
        amount: 2000,
        collected_on: "2026-12-20",
        method: "cheque",
        cheque_status: "bounced",
      }),
      collection({ id: "3", amount: 3000, collected_on: "2026-11-30" }),
      collection({ id: "4", amount: 4000, collected_on: "2026-12-05", status: "void" }),
      collection({
        id: "5",
        amount: 500,
        collected_on: "2026-12-06",
        method: "cheque",
        cheque_status: "pending",
      }),
    ];
    expect(collectionsInMonth(rows, "2026-12")).toBe(1000);
  });

  it("commission totals split accrued/paid per SR and drop reversed", () => {
    const accrual = (
      patch: Partial<SrCommissionAccrual> & { id: string },
    ): SrCommissionAccrual => ({
      sr_user_id: "sr-a",
      assignment_id: "assign-1",
      retailer_id: "retailer-1",
      sale_id: null,
      collection_id: null,
      base_amount: 10000,
      commission_pct: 1,
      amount: 100,
      status: "accrued",
      created_at: "2026-12-01T00:00:00Z",
      ...patch,
    });
    const rows = commissionTotalsPerSr([
      accrual({ id: "1", amount: 100 }),
      accrual({ id: "2", amount: 50, status: "paid" }),
      accrual({ id: "3", amount: 999, status: "reversed" }),
      accrual({ id: "4", sr_user_id: "sr-b", amount: 70 }),
    ]);
    expect(rows).toEqual([
      { sr_user_id: "sr-a", accrued: 100, paid: 50, total: 150, count: 2 },
      { sr_user_id: "sr-b", accrued: 70, paid: 0, total: 70, count: 1 },
    ]);
  });
});

describe("FIFO allocation preview", () => {
  const unpaid = unpaidInvoices(
    [
      sale({ id: "old", total: 3000, due_date: "2026-12-01" }),
      sale({ id: "new", total: 4000, due_date: "2026-12-20" }),
    ],
    [],
    TODAY,
  );

  it("opening first, then oldest invoice, remainder advance", () => {
    expect(fifoAllocationPreview(10000, unpaid, 2000)).toEqual([
      { allocation_type: "opening", sale_id: null, amount: 2000 },
      { allocation_type: "invoice", sale_id: "old", amount: 3000 },
      { allocation_type: "invoice", sale_id: "new", amount: 4000 },
      { allocation_type: "advance", sale_id: null, amount: 1000 },
    ]);
  });

  it("partial amount stops mid-invoice", () => {
    expect(fifoAllocationPreview(2500, unpaid, 2000)).toEqual([
      { allocation_type: "opening", sale_id: null, amount: 2000 },
      { allocation_type: "invoice", sale_id: "old", amount: 500 },
    ]);
    expect(fifoAllocationPreview(0, unpaid, 2000)).toEqual([]);
  });
});

describe("preview + validation", () => {
  it("credit sale preview applies discount % then paid", () => {
    expect(creditSalePreview([10000, 20000], 2, 5000)).toEqual({
      subtotal: 30000,
      discount: 600,
      total: 29400,
      due: 24400,
    });
  });

  it("validates credit sale input", () => {
    expect(
      validateCreditSaleInput({
        assignmentId: "a1",
        items: [{ item_id: "i1", price: 10000 }],
        paid: 1000,
        method: "bkash",
        discountPct: 0,
      }),
    ).toEqual([]);
    const errors = validateCreditSaleInput({
      assignmentId: "",
      items: [
        { item_id: "i1", price: 0 },
        { item_id: "i1", price: 500 },
      ],
      paid: -1,
      method: "card",
      discountPct: 0,
    });
    expect(errors).toContain("Select a retailer assignment");
    expect(errors).toContain("Every selected phone needs a price above zero");
    expect(errors).toContain("The same phone is selected twice");
    expect(errors).toContain("Paid amount cannot be negative");
    expect(errors).toContain("Select a payment method");
    expect(
      validateCreditSaleInput({
        assignmentId: "a1",
        items: [{ item_id: "i1", price: 1000 }],
        paid: 2000,
        method: "cash",
        discountPct: 0,
      }),
    ).toContain("Paid amount cannot be more than the total");
  });

  it("validates collection input incl. cheque + allocations", () => {
    const base = {
      assignmentId: "a1",
      amount: 5000,
      method: "cash",
      collectedOn: TODAY,
    };
    expect(validateCollectionInput(base)).toEqual([]);
    expect(validateCollectionInput({ ...base, amount: 0 })).toContain(
      "Collection amount must be above zero",
    );
    expect(validateCollectionInput({ ...base, method: "cheque" })).toEqual(
      expect.arrayContaining(["Cheque number is required", "Cheque date is required"]),
    );
    expect(
      validateCollectionInput({
        ...base,
        allocations: [{ allocation_type: "invoice", sale_id: "s1", amount: 6000 }],
        unpaidBalances: new Map([["s1", 4000]]),
      }),
    ).toEqual(
      expect.arrayContaining([
        "Allocations cannot be more than the collection amount",
        "An allocation is more than that invoice balance",
      ]),
    );
    expect(
      validateCollectionInput({
        ...base,
        allocations: [{ allocation_type: "opening", sale_id: null, amount: 3000 }],
        openingUnpaid: 2000,
      }),
    ).toContain("Opening allocation is more than the opening due");
  });

  it("reason is required for edit/delete/return", () => {
    expect(validateReason("  ")).toEqual(["A reason is required"]);
    expect(validateReason("wrong entry")).toEqual([]);
  });
});

describe("stock picker + misc helpers", () => {
  const stock: DealerStockItem[] = [
    {
      id: "1",
      imei: "111",
      imei2: null,
      branch_id: "dh",
      product_id: "p1",
      brand: "Samsung",
      model: "A15",
      variant: "8/256",
      sale_price: 20000,
    },
    {
      id: "2",
      imei: "222",
      imei2: "223",
      branch_id: "dh",
      product_id: "p2",
      brand: "Vivo",
      model: "Y28",
      variant: null,
      sale_price: 15000,
    },
  ];

  it("filters stock to the assignment brand, case-insensitively", () => {
    expect(stockForBrand(stock, "samsung").map((s) => s.id)).toEqual(["1"]);
    expect(searchStock(stock, "223").map((s) => s.id)).toEqual(["2"]);
    expect(searchStock(stock, "a15").map((s) => s.id)).toEqual(["1"]);
  });

  it("transact gate: approver anywhere, SR only own, reader never", () => {
    const own = assignment({ id: "a1", sr_user_id: "sr-a" });
    const other = assignment({ id: "a2", sr_user_id: "sr-b" });
    expect(canTransactAssignment(other, { id: "boss", roles: ["dealer_admin"] }, true)).toBe(true);
    expect(canTransactAssignment(own, { id: "sr-a", roles: ["sr"] }, false)).toBe(true);
    expect(canTransactAssignment(other, { id: "sr-a", roles: ["sr"] }, false)).toBe(false);
    expect(canTransactAssignment(own, { id: "acc", roles: ["accountant"] }, false)).toBe(false);
    expect(
      canTransactAssignment(
        { ...own, active: false },
        { id: "boss", roles: ["super_admin"] },
        true,
      ),
    ).toBe(false);
  });

  it("whatsapp link normalises Bangladeshi numbers", () => {
    expect(whatsappLink("01712-345678", "hi there")).toBe(
      "https://wa.me/8801712345678?text=hi%20there",
    );
    expect(whatsappLink("+880 1712 345678", "x")).toContain("wa.me/8801712345678");
    expect(whatsappLink(null, "x")).toBeNull();
    expect(whatsappLink("123", "x")).toBeNull();
  });

  it("daysBetween counts whole days and tolerates bad input", () => {
    expect(daysBetween("2026-12-01", TODAY)).toBe(12);
    expect(daysBetween("2026-12-20", TODAY)).toBe(-7);
    expect(daysBetween(null, TODAY)).toBe(0);
    expect(daysBetween("junk", TODAY)).toBe(0);
  });
});
