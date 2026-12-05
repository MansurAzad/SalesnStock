import { describe, expect, it } from "vitest";
import {
  assembleImeiDetail,
  canOperateImeiBranch,
  canViewImeiBranch,
  warrantyDaysLeft,
  type ImeiDetailRaw,
} from "@/lib/imei-detail";
import { productLabel } from "@/lib/erp";

const ctx = {
  staffName: (id: string | null | undefined) =>
    id === "u1" ? "Rahim" : id === "u2" ? "Karim" : "",
  branchName: (id: string) => (id === "b1" ? "Konabari House" : id === "b2" ? "Mouchak Vivo" : id),
  today: "2026-12-05",
};

function baseRaw(): ImeiDetailRaw {
  return {
    item: {
      id: "item1",
      imei: "356938035643809",
      imei2: null,
      status: "sold",
      branch_id: "b2",
      purchase_price: 10000,
      supplier: "ABC Mobile",
      created_at: "2026-11-01T10:00:00Z",
      products: {
        brand: "Vivo",
        model: "Y05",
        variant: "64GB",
        sale_price: 12000,
        warranty_months: 12,
      },
    },
    purchases: [
      {
        id: "pi1",
        cost: 10000,
        returned: false,
        purchases: {
          id: "p1",
          created_at: "2026-11-01T09:00:00Z",
          supplier_invoice: "SUP-101",
          seq_no: 7,
          suppliers: { name: "ABC Mobile" },
        },
      },
    ],
    sales: [
      {
        id: "si1",
        price: 11500,
        sales: {
          id: "s1",
          invoice_no: "INV-261101-abc",
          created_at: "2026-11-10T08:00:00Z",
          branch_id: "b2",
          sale_type: "cash",
          payment_method: "cash",
          status: "completed",
          total: 11500,
          paid: 11500,
          returned_at: null,
          return_reason: null,
          created_by: "u1",
          customers: { name: "Jamal", phone: "01700000000" },
        },
      },
    ],
    transfers: [
      {
        id: "ti1",
        stock_transfers: {
          id: "tr1",
          transfer_no: "TR-261102-xyz",
          from_branch_id: "b1",
          to_branch_id: "b2",
          status: "received",
          note: null,
          created_at: "2026-11-02T09:00:00Z",
          received_at: "2026-11-03T09:00:00Z",
          created_by: "u1",
          received_by: "u2",
        },
      },
    ],
    warranties: [
      {
        id: "w1",
        sale_id: "s1",
        warranty_months: 12,
        warranty_start: "2026-11-10",
        warranty_end: "2027-11-10",
        created_at: "2026-11-10T08:00:00Z",
      },
    ],
    serviceCases: [
      {
        id: "sc1",
        case_type: "repair",
        status: "ready",
        claim_decision: "not_applicable",
        issue: "Screen flickers",
        invoice_no: "INV-261101-abc",
        created_at: "2026-11-20T10:00:00Z",
        created_by: "u2",
        handed_over_at: null,
        handed_over_to: null,
      },
    ],
    serviceEvents: [
      {
        id: "se1",
        case_id: "sc1",
        event_type: "opened",
        status_from: null,
        status_to: "received",
        claim_decision_from: null,
        claim_decision_to: "not_applicable",
        note: "Screen flickers",
        diagnosis: null,
        resolution: null,
        created_at: "2026-11-20T10:00:00Z",
        created_by: "u2",
      },
      {
        id: "se2",
        case_id: "sc1",
        event_type: "progress",
        status_from: "diagnosing",
        status_to: "ready",
        claim_decision_from: null,
        claim_decision_to: "not_applicable",
        note: null,
        diagnosis: "Loose display connector",
        resolution: "Reseated connector",
        created_at: "2026-11-22T10:00:00Z",
        created_by: "u2",
      },
    ],
  };
}

describe("assembleImeiDetail", () => {
  it("builds a chronological timeline: purchase → transfer → sale → warranty → service", () => {
    const detail = assembleImeiDetail(baseRaw(), ctx);
    const kinds = detail.timeline.map((e) => e.kind);
    expect(kinds).toEqual([
      "received",
      "transfer_sent",
      "transfer_received",
      "sold",
      "warranty_started",
      "service_opened",
      "service_progress",
    ]);
    expect(detail.timeline[0]?.title).toContain("Received into stock");
    expect(detail.timeline[0]?.detail).toContain("ABC Mobile");
    expect(detail.timeline[0]?.detail).toContain("SUP-101");
    expect(detail.timeline[3]?.title).toContain("INV-261101-abc");
    expect(detail.timeline[3]?.detail).toContain("Jamal");
    expect(detail.timeline[3]?.actor).toBe("Rahim");
    expect(detail.timeline[1]?.detail).toContain("Konabari House → Mouchak Vivo");
    expect(detail.timeline[2]?.actor).toBe("Karim");
  });

  it("does not double-count the service 'opened' event row", () => {
    const detail = assembleImeiDetail(baseRaw(), ctx);
    expect(detail.timeline.filter((e) => e.kind === "service_opened")).toHaveLength(1);
    const progress = detail.timeline.find((e) => e.kind === "service_progress");
    expect(progress?.detail).toContain("Loose display connector");
    expect(progress?.detail).toContain("Reseated connector");
  });

  it("adds a return event after the sale when the sale was returned", () => {
    const raw = baseRaw();
    const sale = raw.sales[0]!.sales!;
    raw.sales[0] = {
      ...raw.sales[0]!,
      sales: {
        ...sale,
        status: "returned",
        returned_at: "2026-11-15T10:00:00Z",
        return_reason: "Dead on arrival",
      },
    };
    const detail = assembleImeiDetail(raw, ctx);
    const kinds = detail.timeline.map((e) => e.kind);
    expect(kinds.indexOf("returned")).toBeGreaterThan(kinds.indexOf("sold"));
    const ret = detail.timeline.find((e) => e.kind === "returned");
    expect(ret?.detail).toContain("Dead on arrival");
  });

  it("marks a cancelled transfer as cancelled instead of sent", () => {
    const raw = baseRaw();
    raw.transfers[0] = {
      ...raw.transfers[0]!,
      stock_transfers: {
        ...raw.transfers[0]!.stock_transfers!,
        status: "cancelled",
        received_at: null,
      },
    };
    const detail = assembleImeiDetail(raw, ctx);
    expect(detail.timeline.map((e) => e.kind)).not.toContain("transfer_sent");
    expect(detail.timeline.map((e) => e.kind)).not.toContain("transfer_received");
    expect(detail.timeline.find((e) => e.kind === "transfer_cancelled")?.title).toContain(
      "cancelled",
    );
  });

  it("falls back to the inventory row when there is no purchase record", () => {
    const raw = baseRaw();
    raw.purchases = [];
    const detail = assembleImeiDetail(raw, ctx);
    expect(detail.purchase).toBeNull();
    expect(detail.timeline[0]?.kind).toBe("received");
    expect(detail.timeline[0]?.detail).toContain("ABC Mobile");
  });

  it("keeps the latest warranty and the newest sale first", () => {
    const raw = baseRaw();
    raw.warranties = [
      {
        id: "w2",
        sale_id: "s2",
        warranty_months: 6,
        warranty_start: "2026-12-01",
        warranty_end: "2027-06-01",
        created_at: "2026-12-01T08:00:00Z",
      },
      ...raw.warranties,
    ];
    const detail = assembleImeiDetail(raw, ctx);
    expect(detail.warranty?.id).toBe("w2");
    expect(detail.sales[0]?.sales?.invoice_no).toBe("INV-261101-abc");
  });
});

describe("live bug: detail page showed product — / sale price ৳0 for an item added without a purchase", () => {
  /**
   * The live item (IMEI 862795088544749, 2026-12-05): in stock at Xiaomi
   * Showroom Konabari, cost ৳29,560.94, supplier FIROZA ENTERPRISE,
   * received 2026-12-05, no purchase record — while Inventory showed
   * "Xiaomi Mi N15 (8+256)" / ৳30,000 for the same IMEI. PostgREST nests
   * the products embed under the plural table name, so the raw row carries
   * `products`, never a singular `product` key.
   */
  function liveRaw(): ImeiDetailRaw {
    return {
      item: {
        id: "item-live",
        imei: "862795088544749",
        imei2: null,
        status: "in_stock",
        branch_id: "b-xiaomi",
        purchase_price: 29560.94,
        supplier: "FIROZA ENTERPRISE",
        created_at: "2026-12-05T09:29:55Z",
        products: {
          brand: "Xiaomi",
          model: "Mi N15",
          variant: "(8+256)",
          sale_price: 30000,
          warranty_months: 12,
        },
      },
      purchases: [],
      sales: [],
      transfers: [],
      warranties: [],
      serviceCases: [],
      serviceEvents: [],
    };
  }

  it("resolves product name and sale price for an in-stock item with no purchase", () => {
    const raw = liveRaw();
    // The regression: the raw Supabase row has no singular `product` key.
    expect((raw.item as unknown as Record<string, unknown>)["product"]).toBeUndefined();
    expect(raw.item.products).not.toBeNull();

    const detail = assembleImeiDetail(raw, ctx);
    expect(detail.purchase).toBeNull();
    expect(productLabel(detail.item.products)).toBe("Xiaomi Mi N15 (8+256)");
    expect(detail.item.products?.sale_price).toBe(30000);
    // Same values the Inventory row shows for this IMEI.
    expect(detail.item.purchase_price).toBe(29560.94);
    expect(detail.timeline[0]?.kind).toBe("received");
    expect(detail.timeline[0]?.detail).toContain("FIROZA ENTERPRISE");
  });

  it("resolves the nested purchase supplier, sale customer and transfer through the plural keys", () => {
    const detail = assembleImeiDetail(baseRaw(), ctx);
    expect(productLabel(detail.item.products)).toBe("Vivo Y05 64GB");
    expect(detail.item.products?.sale_price).toBe(12000);
    expect(detail.purchase?.purchases?.suppliers?.name).toBe("ABC Mobile");
    expect(detail.purchase?.purchases?.supplier_invoice).toBe("SUP-101");
    expect(detail.sales[0]?.sales?.customers?.name).toBe("Jamal");
    expect(detail.sales[0]?.sales?.invoice_no).toBe("INV-261101-abc");
    expect(detail.transfers[0]?.stock_transfers?.transfer_no).toBe("TR-261102-xyz");
    expect(detail.timeline[0]?.detail).toContain("ABC Mobile");
    expect(detail.timeline[0]?.detail).toContain("SUP-101");
  });
});

describe("warrantyDaysLeft", () => {
  it("counts whole days until the end date", () => {
    expect(warrantyDaysLeft("2027-11-10", "2026-12-05")).toBe(340);
    expect(warrantyDaysLeft("2026-12-05", "2026-12-05")).toBe(0);
    expect(warrantyDaysLeft("2026-12-01", "2026-12-05")).toBe(-4);
  });

  it("returns null with no end date or a broken date", () => {
    expect(warrantyDaysLeft(null, "2026-12-05")).toBeNull();
    expect(warrantyDaysLeft("not-a-date", "2026-12-05")).toBeNull();
  });
});

describe("branch scoping (mirrors can_access_branch / can_operate_branch)", () => {
  const branches = [
    { id: "b1", is_dealer_house: true },
    { id: "b2", is_dealer_house: false },
  ];

  it("lets HQ see any branch's IMEI", () => {
    const me = { canWriteHq: true, isHq: true, roles: ["super_admin"], branch_id: null };
    expect(canViewImeiBranch(me, "b2", branches)).toBe(true);
  });

  it("lets a branch manager see only their own branch's IMEI", () => {
    const me = { canWriteHq: false, isHq: false, roles: ["branch_manager"], branch_id: "b2" };
    expect(canViewImeiBranch(me, "b2", branches)).toBe(true);
    expect(canViewImeiBranch(me, "b1", branches)).toBe(false);
  });

  it("lets a dealer-house manager see every branch's IMEI", () => {
    const me = { canWriteHq: false, isHq: false, roles: ["branch_manager"], branch_id: "b1" };
    expect(canViewImeiBranch(me, "b2", branches)).toBe(true);
  });

  it("denies a signed-out user", () => {
    expect(canViewImeiBranch(null, "b2", branches)).toBe(false);
    expect(canViewImeiBranch(undefined, "b2", branches)).toBe(false);
  });

  it("allows actions only for HQ or the item's own branch staff", () => {
    const manager = { canWriteHq: false, isHq: false, roles: ["branch_manager"], branch_id: "b2" };
    expect(canOperateImeiBranch(manager, "b2")).toBe(true);
    expect(canOperateImeiBranch(manager, "b1")).toBe(false);
    const auditor = { canWriteHq: false, isHq: true, roles: ["auditor"], branch_id: null };
    expect(canViewImeiBranch(auditor, "b2", branches)).toBe(true);
    expect(canOperateImeiBranch(auditor, "b2")).toBe(false);
  });
});
