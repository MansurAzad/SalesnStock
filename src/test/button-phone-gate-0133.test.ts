import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canSeeButtonPhonePosCard, canSeeButtonPhoneSection } from "@/lib/button-phone";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const mig = read("drizzle/migrations/0133_button_phone_dealer_sr_only.sql");
const journal = JSON.parse(read("drizzle/migrations/meta/_journal.json")) as {
  entries: { idx: number; tag: string }[];
};

const branches = [
  { id: "dealer", is_dealer_house: true },
  { id: "tecno", is_dealer_house: false },
  { id: "xiaomi", is_dealer_house: false },
];

describe("button phone section visibility (Dealer House + SR only)", () => {
  it("brand showroom manager/sales cannot see the section", () => {
    expect(canSeeButtonPhoneSection(["branch_manager"], "tecno", branches)).toBe(false);
    expect(canSeeButtonPhoneSection(["sales"], "xiaomi", branches)).toBe(false);
    expect(canSeeButtonPhoneSection(["accountant"], "tecno", branches)).toBe(false);
    expect(canSeeButtonPhoneSection([], null, branches)).toBe(false);
  });

  it("Dealer House staff, SR and admin oversight can see it", () => {
    expect(canSeeButtonPhoneSection(["branch_manager"], "dealer", branches)).toBe(true);
    expect(canSeeButtonPhoneSection(["sales"], "dealer", branches)).toBe(true);
    expect(canSeeButtonPhoneSection(["sr"], "tecno", branches)).toBe(true);
    expect(canSeeButtonPhoneSection(["super_admin"], null, branches)).toBe(true);
    expect(canSeeButtonPhoneSection(["dealer_admin"], null, branches)).toBe(true);
    expect(canSeeButtonPhoneSection(["dealer_manager"], null, branches)).toBe(true);
  });

  it("POS fast-sale card: showroom context hidden, Dealer House / SR shown", () => {
    expect(canSeeButtonPhonePosCard(["branch_manager"], "tecno", branches)).toBe(false);
    expect(canSeeButtonPhonePosCard(["super_admin"], "tecno", branches)).toBe(false);
    expect(canSeeButtonPhonePosCard(["branch_manager"], "dealer", branches)).toBe(true);
    expect(canSeeButtonPhonePosCard(["super_admin"], "dealer", branches)).toBe(true);
    expect(canSeeButtonPhonePosCard(["sr"], "tecno", branches)).toBe(true);
    expect(canSeeButtonPhonePosCard(["sr"], "", branches)).toBe(true);
  });

  it("POS, Inventory and Purchases gate the section; purchase branches Dealer House only", () => {
    expect(read("src/routes/_authenticated/pos.tsx")).toContain("canSeeButtonPhonePosCard");
    expect(read("src/routes/_authenticated/inventory.tsx")).toContain("canSeeButtonPhoneSection");
    expect(read("src/routes/_authenticated/purchases.tsx")).toContain("canSeeButtonPhoneSection");
    expect(read("src/components/ButtonPhoneSaleCards.tsx")).toContain(
      ".filter((b) => b.is_dealer_house)",
    );
  });
});

describe("migration 0133 server guard", () => {
  it("journal idx 133 in order", () => {
    expect(
      journal.entries.some((e) => e.idx === 133 && e.tag === "0133_button_phone_dealer_sr_only"),
    ).toBe(true);
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i));
  });

  it("button-phone lines blocked outside Dealer House / SR, accessories untouched", () => {
    expect(mig).toContain("button_phone_branch_allowed");
    expect(mig).toContain("is_dealer_house");
    expect(mig).toContain("has_role(auth.uid(), 'sr'::public.app_role)");
    expect(mig).toContain("Button phone fast sale is only for Central Dealer House and SRs");
    expect(mig).toContain("Button phone purchase is only for Central Dealer House and SRs");
    // Guard applies to phone lines only, never accessory lines.
    expect(mig.match(/IF p\.kind = 'phone'/g)?.length).toBe(2);
    expect(mig).toContain("FROM PUBLIC, anon");
  });

  it("Accounts page byte-identical in this package", () => {
    const sha = createHash("sha256")
      .update(read("src/routes/_authenticated/accounts.tsx"))
      .digest("hex");
    expect(sha.startsWith("ba7e95d4")).toBe(true);
  });
});
