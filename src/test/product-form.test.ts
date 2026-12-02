import { describe, expect, it } from "vitest";
import { findBranchForBrand, PRODUCT_VARIANTS, variantOptions } from "@/lib/productForm";

const branches = [
  { id: "hq", brand: null },
  { id: "oppo", brand: "OPPO" },
  { id: "vivo", brand: "Vivo" },
  { id: "xiaomi", brand: "Xiaomi" },
];

describe("findBranchForBrand", () => {
  it("matches a brand case-insensitively", () =>
    expect(findBranchForBrand(branches, "vivo")?.id).toBe("vivo"));
  it("matches the seeded uppercase brand", () =>
    expect(findBranchForBrand(branches, "oppo")?.id).toBe("oppo"));
  it("returns null when no branch carries the brand", () =>
    expect(findBranchForBrand(branches, "Samsung")).toBeNull());
  it("returns null for a blank brand", () => expect(findBranchForBrand(branches, "  ")).toBeNull());
  it("returns null when two branches share a brand", () =>
    expect(findBranchForBrand([...branches, { id: "vivo-2", brand: "Vivo" }], "Vivo")).toBeNull());
  it("ignores the NULL-brand dealer house", () =>
    expect(findBranchForBrand(branches, "null")).toBeNull());
});

describe("variantOptions", () => {
  it("starts with the standard variants", () =>
    expect(variantOptions([]).slice(0, 4)).toEqual(["4/64", "6/128", "8/128", "8/256"]));
  it("appends variants already in use, without duplicates", () =>
    expect(variantOptions(["8/128", "64", null, "  ", "8/256"])).toContain("64"));
  it("does not duplicate a known standard variant", () => {
    const opts = variantOptions(["8/128"]);
    expect(opts.filter((v) => v === "8/128")).toHaveLength(1);
  });
  it("exposes every standard variant", () =>
    expect(variantOptions([])).toEqual([...PRODUCT_VARIANTS]));
});
