import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  isButtonPhone,
  isQuantityProduct,
  looksLikeButtonPhone,
  markingTotals,
  quantityProductLabel,
} from "@/lib/button-phone";
import migRaw from "../../drizzle/migrations/0128_button_phone_quantity.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import sectionRaw from "../components/ButtonPhoneSection.tsx?raw";
import cardsRaw from "../components/ButtonPhoneSaleCards.tsx?raw";
import consignmentRaw from "../routes/_authenticated/sr-consignment.tsx?raw";

describe("button phone helpers", () => {
  it("quantity phone is a button phone, IMEI phone is not", () => {
    expect(isButtonPhone({ kind: "phone", tracking_mode: "quantity" })).toBe(true);
    expect(isButtonPhone({ kind: "phone", tracking_mode: "imei" })).toBe(false);
    expect(isButtonPhone({ kind: "accessory", tracking_mode: "imei" })).toBe(false);
    expect(isQuantityProduct({ kind: "accessory" })).toBe(true);
    expect(isQuantityProduct({ kind: "phone", tracking_mode: "quantity" })).toBe(true);
    expect(isQuantityProduct({ kind: "phone", tracking_mode: "imei" })).toBe(false);
  });

  it("label says IMEI ছাড়া only for button phones", () => {
    expect(
      quantityProductLabel({
        brand: "itel",
        model: "V110",
        kind: "phone",
        tracking_mode: "quantity",
      }),
    ).toContain("Button phone (IMEI ছাড়া)");
    expect(
      quantityProductLabel({
        brand: "TECNO",
        model: "Spark",
        kind: "phone",
        tracking_mode: "imei",
      }),
    ).toBe("TECNO Spark");
  });

  it("candidate filter finds feature phones, never auto-marks", () => {
    expect(looksLikeButtonPhone({ brand: "itel", model: "V110", sale_price: 855 })).toBe(true);
    expect(looksLikeButtonPhone({ brand: "Walton", model: "NextG A1100", sale_price: 1030 })).toBe(
      true,
    );
    expect(looksLikeButtonPhone({ brand: "TECNO", model: "Spark 20", sale_price: 15000 })).toBe(
      false,
    );
    expect(migRaw).not.toMatch(/tracking_mode = 'quantity'[^;]*brand/i);
  });

  it("marking totals keep quantity and value together", () => {
    const t = markingTotals([
      {
        product_id: "1",
        brand: "itel",
        model: "V110",
        variant: null,
        kind: "phone",
        tracking_mode: "imei",
        sale_price: 855,
        imei_in_stock_qty: 9,
        imei_in_stock_value: 6300,
        quantity_stock_qty: 0,
        quantity_damaged_qty: 0,
        sr_custody_qty: 0,
      },
      {
        product_id: "2",
        brand: "Walton",
        model: "A1100",
        variant: null,
        kind: "phone",
        tracking_mode: "imei",
        sale_price: 1030,
        imei_in_stock_qty: 5,
        imei_in_stock_value: 4000,
        quantity_stock_qty: 2,
        quantity_damaged_qty: 0,
        sr_custody_qty: 3,
      },
    ]);
    expect(t).toEqual({
      models: 2,
      imeiQty: 14,
      imeiValue: 10300,
      quantityQty: 2,
      custodyQty: 3,
    });
  });
});

describe("migration 0128", () => {
  it("is journal idx 128 after 0127", () => {
    const entries = journal.entries as { idx: number; tag: string }[];
    const at = entries.findIndex((e) => e.idx === 128);
    expect(entries[at]).toMatchObject({ idx: 128, tag: "0128_button_phone_quantity" });
    expect(entries[at - 1]).toMatchObject({ idx: 127 });
  });

  it("adds tracking_mode defaulting to imei (existing phones unchanged)", () => {
    expect(migRaw).toContain("ADD COLUMN IF NOT EXISTS tracking_mode text NOT NULL DEFAULT 'imei'");
    expect(migRaw).toContain("CHECK (tracking_mode IN ('imei','quantity'))");
    expect(migRaw).toContain("GRANT SELECT (tracking_mode) ON public.products TO authenticated");
  });

  it("conversion preserves qty/value and archives IMEI rows", () => {
    expect(migRaw).toContain("'converted_to_quantity'");
    expect(migRaw).toContain(
      "accessory_apply_delta(\n          p.id, rec.branch_id, rec.qty, 0, rec.avg_cost)",
    );
    expect(migRaw).toContain("Confirm the conversion report before marking models");
    expect(migRaw).toContain("still has quantity stock or SR custody");
  });

  it("quantity paths exist with oversell guard and no IMEI requirement", () => {
    for (const fn of [
      "create_quantity_purchase",
      "create_quantity_sale",
      "create_retailer_quantity_sale",
      "set_product_tracking_mode",
      "button_phone_marking_report",
    ]) {
      expect(migRaw).toContain(`FUNCTION public.${fn}`);
    }
    // Oversell: every quantity deduction goes through the
    // never-negative accessory_apply_delta guard.
    expect(migRaw.match(/accessory_apply_delta\(/g)?.length).toBeGreaterThanOrEqual(4);
    expect(migRaw).not.toContain("Every purchased phone needs an IMEI");
  });

  it("retailer quantity sale keeps due, credit limit and commission pending", () => {
    expect(migRaw).toContain("retailer_total_balance_calc");
    expect(migRaw).toContain("Credit limit exceeded or overdue invoice exists");
    expect(migRaw).toContain("INSERT INTO public.retailer_ledger");
    expect(migRaw).toContain("sr_commission_accruals");
    expect(migRaw).toContain("pending until Dealer House pays");
    expect(migRaw).toContain("record_retailer_collection");
  });

  it("consignment accepts button_phone quantity lines", () => {
    expect(migRaw).toContain("CHECK (kind IN ('phone','accessory','button_phone'))");
    expect(migRaw).toContain("THEN ''button_phone'' ELSE ''accessory'' END");
    expect(consignmentRaw).toContain("tracking_mode.eq.quantity");
    expect(consignmentRaw).toContain('c.kind !== "phone"');
  });

  it("UI has marking, POS +/-, retailer and purchase quantity cards", () => {
    expect(sectionRaw).toContain("set_product_tracking_mode");
    expect(sectionRaw).toContain("button_phone_marking_report");
    expect(cardsRaw).toContain("create_quantity_sale");
    expect(cardsRaw).toContain("create_retailer_quantity_sale");
    expect(cardsRaw).toContain("create_quantity_purchase");
    expect(cardsRaw).toContain("QtyStepper");
  });

  it("Accounts page is byte-identical", () => {
    const hash = createHash("sha256").update(accountsRaw).digest("hex");
    expect(hash.startsWith("ba7e95d4")).toBe(true);
  });
});
