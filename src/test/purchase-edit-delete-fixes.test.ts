// 0099 regression tests — purchased product / purchase edit-update-delete
// failures reported 2026-12-24.
//
// 1. Stock-360 item edit omitted _purchase_price when cost was hidden or
//    empty; the flat RPC wrapper (0095) had no defaults, so PostgREST
//    matched no overload (PGRST202) and every such edit failed. The
//    dialog must always send the key (null = keep stored cost) and the
//    migration must give the wrapper NULL defaults.
// 2. Supplier-account payments (0094) offered Edit/Delete on the
//    purchase page but the server always refused them.
// 3. Product edit blocked on an empty cost field (cost RPC not loaded /
//    role may not see cost) instead of preserving the stored price.
// 4. Purchase Delete was shown to dealer_admin / branch_manager while
//    the server (0087) refuses everyone except Super Admin.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isDeletablePurchasePayment, isEditablePurchasePayment } from "@/lib/full-crud-phase2";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("supplier-account payments offer no purchase-page edit/delete (0099)", () => {
  const linked = {
    id: "p1",
    amount: 20000,
    method: "cash",
    created_at: "",
    supplier_entry_id: "entry-1",
  };
  const plain = { ...linked, supplier_entry_id: null };

  it("linked payments are neither editable nor deletable here", () => {
    expect(isEditablePurchasePayment(linked)).toBe(false);
    expect(isDeletablePurchasePayment(linked)).toBe(false);
  });

  it("ordinary payments still offer edit and delete", () => {
    expect(isEditablePurchasePayment(plain)).toBe(true);
    expect(isDeletablePurchasePayment(plain)).toBe(true);
  });
});

describe("Stock-360 edit always sends _purchase_price (0099)", () => {
  it("dialog payload includes the key with null fallback", () => {
    const src = read("../components/Stock360Section.tsx");
    expect(src).toContain('_purchase_price: props.showCost && f.cost !== "" ? n(f.cost) : null');
    expect(src).not.toContain("...(props.showCost");
  });

  it("migration gives the flat wrapper NULL defaults", () => {
    const sql = read("../../drizzle/migrations/0099_purchase_edit_delete_fixes.sql");
    expect(sql).toContain("_purchase_price numeric DEFAULT NULL");
    expect(sql).toContain("_reason text DEFAULT NULL");
  });
});

describe("product edit preserves stored cost when the field is empty (0099)", () => {
  it("empty cost becomes null and is omitted from the update", () => {
    const src = read("../routes/_authenticated/inventory.tsx");
    expect(src).toContain('fields.purchase_price.trim() === "" ? null');
    expect(src).toContain("...(purchase_price !== null ? { purchase_price } : {})");
  });
});

describe("purchase delete button matches the Super Admin server gate (0099)", () => {
  it("purchases page gates Delete on isSuperAdminUser", () => {
    const src = read("../routes/_authenticated/purchases.tsx");
    const deleteButton = src.slice(src.indexOf('mode="edit"'));
    expect(deleteButton).toContain(
      '{isSuperAdminUser && <PurchaseDetailButton purchaseId={p.id} mode="delete" />}',
    );
    expect(deleteButton).not.toContain("canDeleteBranchRecord(me, p.branch_id)");
  });
});

describe("migration 0099 clear refusals for supplier-linked rows", () => {
  const sql = read("../../drizzle/migrations/0099_purchase_edit_delete_fixes.sql");

  it("names Supplier Accounts as the place to change linked payments", () => {
    expect(sql).toContain("edit it from Supplier Accounts");
    expect(sql).toContain("delete it from Supplier Accounts");
    expect(sql).toContain("reverse them from Supplier Accounts first");
  });

  it("is idempotent: renames are guarded and wrappers replace cleanly", () => {
    expect(sql).toContain("update_purchase_payment_0099_inner");
    expect(sql).toContain("IF NOT EXISTS");
    // Return types match the renamed originals (no 42P13).
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.delete_purchase_payment\([\s\S]*?RETURNS void/,
    );
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.update_purchase_payment\([\s\S]*?RETURNS uuid/,
    );
  });
});
