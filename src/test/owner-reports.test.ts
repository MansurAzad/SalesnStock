import { describe, expect, it } from "vitest";
import {
  buildExportSheets,
  productSummary,
  shapeCustomerDues,
  shapePartnerReceivables,
  shapePurchaseRegister,
  shapeSalesRegister,
  shapeStockDetails,
  type OwnerReports,
} from "@/lib/owner-reports";
import { buildXlsx, crc32, sheetName } from "@/lib/xlsx";

const branchName = (id: string) => (id === "b1" ? "TECNO Showroom" : "Dealer House");

describe("owner register shaping", () => {
  it("sales register: all types, returned marked and excluded from totals, no IMEI", () => {
    const { rows, totals } = shapeSalesRegister(
      [
        {
          id: "s1",
          invoice_no: "INV-1",
          created_at: "2026-12-11T04:00:00Z",
          branch_id: "b1",
          sale_type: "cash",
          payment_method: "cash",
          status: "completed",
          subtotal: 20000,
          discount: 500,
          total: 19500,
          paid: 19500,
          customers: { name: "Rahim", phone: "018" },
          sale_items: [
            {
              price: 19500,
              inventory_items: { products: { brand: "TECNO", model: "Spark", variant: "8/256" } },
            },
          ],
        },
        {
          id: "s2",
          invoice_no: "INV-2",
          created_at: "2026-12-11T05:00:00Z",
          branch_id: "b1",
          sale_type: "installment",
          payment_method: "cash",
          status: "completed",
          subtotal: 22000,
          discount: 0,
          total: 22000,
          paid: 6000,
          customers: { name: "Karim", phone: "019" },
          sale_items: [
            {
              price: 22000,
              inventory_items: { products: { brand: "TECNO", model: "Camon", variant: null } },
            },
          ],
        },
        {
          id: "s3",
          invoice_no: "INV-3",
          created_at: "2026-12-11T06:00:00Z",
          branch_id: "b1",
          sale_type: "cash",
          payment_method: "bkash",
          status: "returned",
          subtotal: 10000,
          discount: 0,
          total: 10000,
          paid: 10000,
          customers: null,
          sale_items: [],
        },
      ],
      branchName,
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]!.date).toBe("2026-12-11"); // Dhaka date
    expect(rows[0]!.products).toBe("TECNO Spark 8/256");
    expect(rows[1]!.due).toBe(16000);
    expect(totals).toEqual({
      count: 2,
      qty: 2,
      subtotal: 42000,
      discount: 500,
      total: 41500,
      paid: 25500,
      due: 16000,
      customerDue: 16000,
      partnerDue: 0,
      retailerDue: 0,
      returned: 1,
    });
    expect(JSON.stringify(rows)).not.toMatch(/imei/i);
  });

  it("purchase register: due nets returns and payments", () => {
    const { rows, totals } = shapePurchaseRegister(
      [
        {
          id: "p1",
          created_at: "2026-12-10T04:00:00Z",
          branch_id: "b2",
          supplier_invoice: "SUP-9",
          total: 100000,
          paid: 60000,
          returned: 15000,
          suppliers: { name: "ABC Traders", phone: "017" },
          purchase_items: [
            {
              cost: 15000,
              returned: true,
              inventory_items: { products: { brand: "Vivo", model: "Y28", variant: null } },
            },
            {
              cost: 17000,
              returned: false,
              inventory_items: { products: { brand: "Vivo", model: "Y28", variant: null } },
            },
            {
              cost: 17000,
              returned: false,
              inventory_items: { products: { brand: "Vivo", model: "Y28", variant: null } },
            },
          ],
        },
      ],
      branchName,
    );
    expect(rows[0]!.qty).toBe(2);
    expect(rows[0]!.returnedQty).toBe(1);
    expect(rows[0]!.products).toBe("Vivo Y28 ×2");
    expect(rows[0]!.due).toBe(25000);
    expect(totals).toEqual({ count: 1, qty: 2, total: 85000, paid: 60000, due: 25000 });
  });

  it("stock details: merges branches by product, unit values derived", () => {
    const { rows, totals } = shapeStockDetails([
      {
        product_id: "x",
        brand: "Samsung",
        model: "A55",
        variant: "8/256",
        qty: 3,
        cost_value: 90000,
        retail_value: 105000,
        damaged_qty: 1,
        in_transit_qty: 2,
      },
      {
        product_id: "x",
        brand: "Samsung",
        model: "A55",
        variant: "8/256",
        qty: 2,
        cost_value: 62000,
        retail_value: 70000,
      },
      {
        product_id: "y",
        brand: "Honor",
        model: "200",
        variant: null,
        qty: 0,
        cost_value: 0,
        retail_value: 0,
      },
    ]);
    expect(rows).toHaveLength(2);
    const a55 = rows.find((r) => r.productId === "x")!;
    expect(a55.qty).toBe(5);
    expect(a55.costValue).toBe(152000);
    expect(a55.unitCost).toBe(30400);
    expect(a55.damagedQty).toBe(1);
    expect(totals.qty).toBe(5);
    expect(totals.costValue).toBe(152000);
  });

  it("customer dues: merged per customer, zero dues dropped, sorted by due", () => {
    const { rows, total, overdueTotal } = shapeCustomerDues(
      [
        {
          customer_id: "c1",
          name: "A",
          phone: "01",
          branch_id: "b1",
          due_count: 2,
          due_amount: 5000,
          overdue_count: 1,
          overdue_amount: 2000,
          oldest_due_date: "2026-11-01",
        },
        {
          customer_id: "c1",
          name: "A",
          phone: "01",
          branch_id: "b2",
          due_count: 1,
          due_amount: 3000,
          overdue_count: 0,
          overdue_amount: 0,
          oldest_due_date: "2026-10-01",
        },
        {
          customer_id: "c2",
          name: "B",
          phone: null,
          branch_id: "b1",
          due_count: 0,
          due_amount: 0,
          overdue_count: 0,
          overdue_amount: 0,
          oldest_due_date: null,
        },
      ],
      branchName,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.due).toBe(8000);
    expect(rows[0]!.oldestDueDate).toBe("2026-10-01");
    expect(total).toBe(8000);
    expect(overdueTotal).toBe(2000);
  });

  it("partner receivables: grouped by company with subtotals", () => {
    const { groups, total } = shapePartnerReceivables(
      [
        {
          id: "f1",
          created_at: "2026-12-09T04:00:00Z",
          branch_id: "b1",
          partner_id: "pp",
          customer_name: "Halal",
          customer_phone: "013",
          amount: 15999,
          status: "pending",
          sales: { invoice_no: "INV-8" },
        },
        {
          id: "f2",
          created_at: "2026-12-08T04:00:00Z",
          branch_id: "b1",
          partner_id: "pp",
          customer_name: "Arif",
          customer_phone: null,
          amount: 16499,
          status: "pending",
          sales: null,
        },
        {
          id: "f3",
          created_at: "2026-12-08T04:00:00Z",
          branch_id: "b1",
          partner_id: "ol",
          customer_name: "Azad",
          customer_phone: null,
          amount: 12449,
          status: "pending",
          sales: null,
        },
      ],
      (id) => (id === "pp" ? "PalmPay" : "Olala Pay"),
      branchName,
    );
    expect(groups.map((g) => g.partner)).toEqual(["PalmPay", "Olala Pay"]);
    expect(groups[0]!.subtotal).toBe(32498);
    expect(groups[0]!.rows[0]!.customer).toBe("Arif"); // date order inside group
    expect(total).toBe(44947);
  });

  it("product summary counts repeats and tolerates missing product", () => {
    expect(
      productSummary([
        { products: { brand: "itel", model: "A70", variant: null } },
        { products: { brand: "itel", model: "A70", variant: null } },
        { products: null },
      ]),
    ).toBe("itel A70 ×2; —");
  });
});

describe("owner reports Excel export", () => {
  const data: OwnerReports = {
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
    purchases: [],
    purchaseTotals: { count: 0, qty: 0, total: 0, paid: 0, due: 0 },
    stock: [],
    stockTotals: {
      products: 0,
      qty: 0,
      costValue: 0,
      retailValue: 0,
      damagedQty: 0,
      inTransitQty: 0,
    },
    customerDues: [],
    customerDueTotal: 0,
    customerDuesTruncated: false,
    customerCreditDueTotal: 0,
    customerOverdueTotal: 0,
    partnerGroups: [],
    partnerTotal: 0,
  };

  it("builds five sheets in report order with branch/date title", () => {
    const sheets = buildExportSheets(data, {
      branchLabel: "TECNO Showroom Konabari",
      from: "2026-12-11",
      to: "2026-12-11",
      today: "2026-12-11",
    });
    expect(sheets.map((s) => s.name)).toEqual([
      "Summary",
      "Customer Due",
      "Stock Details",
      "Sales Register",
      "Purchase Register",
    ]);
    expect(String(sheets[0]!.rows[0]![0])).toContain("TECNO Showroom Konabari");
  });

  it("xlsx bytes are a stored ZIP with workbook parts", () => {
    const bytes = buildXlsx([
      {
        name: "Sales Register",
        headerRow: 1,
        rows: [
          ["Invoice", "Total"],
          ["INV-1", 19500],
          ["=cmd", "x"],
        ],
      },
    ]);
    expect(bytes[0]).toBe(0x50); // P
    expect(bytes[1]).toBe(0x4b); // K
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain("xl/workbook.xml");
    expect(text).toContain("Sales Register");
    expect(text).toContain("<v>19500</v>");
    expect(text).toContain("&apos;=cmd"); // formula injection neutralised
  });

  it("crc32 and sheet names behave", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(sheetName("A/B:C*D?E[F]G\\H")).toBe("A B C D E F G H");
    expect(sheetName("x".repeat(40))).toHaveLength(31);
  });
});
