import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  canManagePrices,
  canSeeDealerPrice,
  canViewPriceList,
  effectivePrice,
  findImportDuplicates,
  isBelowMinimum,
  marginPreview,
  normalizePriceRow,
  parsePriceImportText,
  priceListExcelRows,
  priceListWhatsAppText,
  type PriceRow,
} from "@/lib/price-list";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, BACKUP_TABLE_SINCE } from "@/lib/admin-backup";
import {
  dealerSectionForVariant,
  dealerSummaryLines,
  shapeDealerNightlySection,
  type DealerRaw,
} from "@/lib/nightly-dealer";
import mig from "../../drizzle/migrations/0114_price_list_360.sql?raw";
import mig115 from "../../drizzle/migrations/0115_price_seq_ordering.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import posRaw from "../routes/_authenticated/pos.tsx?raw";
import retailerRaw from "../components/RetailerCreditSection.tsx?raw";
import pageRaw from "../routes/_authenticated/price-list.tsx?raw";

const row = (over: Partial<PriceRow> = {}): PriceRow => ({
  product_id: "p1",
  brand: "TECNO",
  model: "Spark 20",
  variant: "8/128",
  kind: "phone",
  sku: null,
  price_id: "pr1",
  dealer_price: 10000,
  retailer_price: 11000,
  retail_price: 12500,
  min_price: 10500,
  effective_from: "2026-12-27",
  source: "manual",
  margin_dealer_retailer: 1000,
  margin_retailer_retail: 1500,
  has_price: true,
  ...over,
});

describe("0114 migration wiring", () => {
  it("is journal idx 114 after 0113 and bumps backup schema", () => {
    const at = journal.entries.findIndex((e) => e.idx === 114);
    expect(journal.entries[at]).toMatchObject({ idx: 114, tag: "0114_price_list_360" });
    expect(journal.entries[at - 1]).toMatchObject({ idx: 113 });
    expect(journal.entries[at + 1]).toMatchObject({
      idx: 115,
      tag: "0115_price_seq_ordering",
    });
    expect(BACKUP_SCHEMA_VERSION).toBe(123);
    expect(BACKUP_TABLES).toHaveLength(132);
    for (const t of ["product_prices", "price_protection_claims", "price_protection_lines"]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(114);
      expect(mig).toContain(`'${t}'`);
    }
  });

  it("0115 seq ordering fixes same-transaction price rows", () => {
    expect(mig115).toContain("product_prices_seq");
    expect(mig115).toContain("pp.seq DESC");
    expect(mig115).toContain("(x.effective_from, x.seq) < (pp.effective_from, pp.seq)");
    expect(mig115).not.toContain("x.created_at DESC");
  });

  it("Accounts page is byte-identical (ba7e95d4…)", () => {
    const hash = createHash("sha256").update(accountsRaw).digest("hex");
    expect(hash.startsWith("ba7e95d4")).toBe(true);
  });

  it("price history is append-only and seeded idempotently", () => {
    expect(mig).toContain("Price history is immutable");
    expect(mig).toContain("trg_product_prices_immutable");
    expect(mig).toContain("'seed'");
    expect(mig).toContain("Retailer price starts equal to retail price");
    expect(mig).toContain("WHERE NOT EXISTS");
  });
});

describe("dealer price masking", () => {
  it("only the dealer audience sees dealer price", () => {
    for (const r of [
      "super_admin",
      "dealer_admin",
      "dealer_manager",
      "accountant",
      "auditor",
      "owner",
    ])
      expect(canSeeDealerPrice([r])).toBe(true);
    for (const r of ["sr", "sales", "branch_manager"]) expect(canSeeDealerPrice([r])).toBe(false);
    expect(mig).toContain("'dealer_manager','accountant','auditor','owner'");
    expect(mig).toContain("CASE WHEN v_dealer");
    expect(mig).toContain("product_prices_select_dealer_audience");
  });

  it("manage is Super/Dealer Admin only; Dealer Manager views", () => {
    expect(canManagePrices(["super_admin"])).toBe(true);
    expect(canManagePrices(["dealer_admin"])).toBe(true);
    expect(canManagePrices(["dealer_manager"])).toBe(false);
    expect(canManagePrices(["sr"])).toBe(false);
    expect(canViewPriceList(["sr"])).toBe(true);
    expect(canViewPriceList([])).toBe(false);
    expect(mig).toContain("Only Super Admin or Dealer House Admin can change prices");
  });

  it("menu is open to staff, path maps to price-list", () => {
    const sr = { roles: ["sr"], canWriteHq: false, menuGrants: [] as string[] };
    expect(canAccessMenu("price-list", sr as never)).toBe(true);
    expect(menuKeyForPath("/price-list")).toBe("price-list");
  });

  it("masked rows export/print/WhatsApp without dealer price", () => {
    const masked = normalizePriceRow({
      product_id: "p1",
      brand: "TECNO",
      model: "Spark 20",
      variant: null,
      kind: "phone",
      sku: null,
      price_id: "pr1",
      dealer_price: null,
      retailer_price: "11000",
      retail_price: "12500",
      min_price: null,
      effective_from: "2026-12-27",
      source: "seed",
      margin_dealer_retailer: null,
      margin_retailer_retail: 1500,
      has_price: true,
    });
    expect(masked.dealer_price).toBeNull();
    const excel = priceListExcelRows([masked], false);
    expect(excel[0]).not.toContain("Dealer price");
    expect(JSON.stringify(excel)).not.toContain("10000");
    const wa = priceListWhatsAppText([masked], { on: "2026-12-27", canSeeDealer: false });
    expect(wa).toContain("Retailer ৳11,000");
    expect(wa).not.toContain("Dealer");
    const waDealer = priceListWhatsAppText([row()], { on: "2026-12-27", canSeeDealer: true });
    expect(waDealer).toContain("Dealer ৳10,000");
  });
});

describe("effective price + margins + minimum", () => {
  it("future-dated price does not apply early; latest wins", () => {
    const rows = [
      { id: "a", effective_from: "2026-12-01", created_at: "2026-12-01T00:00:00Z" },
      { id: "b", effective_from: "2027-01-01", created_at: "2026-12-20T00:00:00Z" },
      { id: "c", effective_from: "2026-12-15", created_at: "2026-12-15T00:00:00Z" },
    ];
    expect(effectivePrice(rows, "2026-12-27")?.id).toBe("c");
    expect(effectivePrice(rows, "2027-01-02")?.id).toBe("b");
    expect(effectivePrice(rows, "2026-11-30")).toBeNull();
    expect(mig).toContain("effective_from <= coalesce(_on, public.price_today())");
  });

  it("margin preview dealer→retailer→retail", () => {
    const m = marginPreview(row());
    expect(m.dealerToRetailer).toBe(1000);
    expect(m.retailerToRetail).toBe(1500);
    expect(m.dealerToRetailerPct).toBe(10);
    expect(marginPreview(row({ dealer_price: null })).dealerToRetailer).toBeNull();
  });

  it("below minimum detection", () => {
    expect(isBelowMinimum(10499, 10500)).toBe(true);
    expect(isBelowMinimum(10500, 10500)).toBe(false);
    expect(isBelowMinimum(1, null)).toBe(false);
    expect(mig).toContain("Below minimum selling price");
    expect(mig).toContain("price_audit_overrides");
  });
});

describe("bulk import parsing", () => {
  it("parses Excel paste with header", () => {
    const { rows, errors } = parsePriceImportText(
      "brand\tmodel\tvariant\tdealer_price\tretailer_price\tretail_price\tmin_price\nTECNO\tSpark 20\t8/128\t10,000\t11000\t12500\t10500",
    );
    expect(errors).toEqual([]);
    expect(rows[0]).toMatchObject({ brand: "TECNO", dealer_price: 10000, min_price: 10500 });
  });

  it("parses CSV without header in fixed order, mrp alias", () => {
    const { rows } = parsePriceImportText("Walton,N28,,9000,9800,11000,");
    expect(rows[0]).toMatchObject({ brand: "Walton", retail_price: 11000, min_price: null });
    const aliased = parsePriceImportText("brand,model,mrp\nWalton,N28,11000");
    expect(aliased.rows[0]!.retail_price).toBe(11000);
  });

  it("finds duplicates; server rejects duplicates and bad rows atomically", () => {
    const { rows } = parsePriceImportText(
      "TECNO,Spark 20,8/128,1,2,3,\nTECNO,Spark 20,8/128,1,2,3,",
    );
    expect(findImportDuplicates(rows)).toHaveLength(1);
    expect(mig).toContain("Duplicate row for this product in the file");
    expect(mig).toContain("Import stopped:");
    expect(mig).toContain("Product not found — add the product first");
  });
});

describe("price protection", () => {
  it("claim = drop × stock, unique per price change, no negative claim", () => {
    expect(mig).toContain("price_change_id uuid NOT NULL UNIQUE");
    expect(mig).toContain("No dealer price drop on this change");
    expect(mig).toContain("v_dealer_drop * (v_imei + v_acc)");
    expect(mig).toContain("status = 'in_stock'");
    expect(mig).toContain("qty_on_hand");
  });

  it("approval books a price_drop policy accrual (existing lifecycle)", () => {
    expect(mig).toContain("'price_drop'");
    expect(mig).toContain("'dealer_house', 'brand'");
    expect(mig).toContain("INSERT INTO public.policy_accruals");
    expect(mig).toContain("active");
    expect(pageRaw).toContain("income counts only when the bank money arrives");
  });
});

describe("sale integration", () => {
  it("retailer sale defaults retailer price, override needs reason", () => {
    expect(retailerRaw).toContain("retailerPriceFor");
    expect(retailerRaw).toContain("Price changed from the retailer price list");
    expect(mig).toContain("create_retailer_credit_sale_0114_inner");
    expect(mig).toContain("'retailer'");
  });

  it("POS defaults retail price, warns below minimum, offline carries snapshot basis", () => {
    expect(posRaw).toContain("retail_price");
    expect(posRaw).toContain("Below minimum selling price — give an override reason");
    expect(posRaw).toContain("min_price: c.min_price");
    expect(mig).toContain("create_sale_0114_inner");
  });

  it("snapshot triggers stamp sale/purchase/transfer lines", () => {
    for (const t of ["sale_items", "purchase_items", "transfer_items"]) {
      expect(mig).toContain(`ALTER TABLE public.${t}`);
      expect(mig).toContain("price_snapshot jsonb");
    }
    expect(mig).toContain("trg_transfer_items_price_snapshot");
  });
});

describe("nightly price section", () => {
  const raw = (): DealerRaw =>
    ({
      date: "2026-12-27",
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
      priceChanges: [{ effective_from: "2026-12-27" }, { effective_from: "2026-12-26" }],
      protectionClaims: [
        { status: "draft", claim_amount: 5000, policy_accrual_id: null },
        { status: "approved", claim_amount: 7000, policy_accrual_id: "a1" },
      ],
      srName: () => "SR",
    }) as DealerRaw;

  it("full variant shows price lines; safe variant strips them", () => {
    const section = shapeDealerNightlySection(raw());
    expect(section.price).toMatchObject({
      changesToday: 1,
      protectionPending: 1,
      protectionPendingAmount: 5000,
      protectionReceivable: 7000,
    });
    const safe = dealerSectionForVariant(section, "safe");
    expect(safe.price).toBeNull();
    const lines = dealerSummaryLines(section, "full").map((l) => l.label);
    expect(lines).toContain("আজ দাম পরিবর্তন");
    expect(dealerSummaryLines(safe, "safe").map((l) => l.label)).not.toContain("আজ দাম পরিবর্তন");
  });
});
