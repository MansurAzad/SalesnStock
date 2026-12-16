import { describe, expect, it } from "vitest";
import {
  brandAfterBranchChange,
  findBranchForBrand,
  PRODUCT_VARIANTS,
  toEnglishDigits,
  variantOptions,
} from "@/lib/productForm";

describe("brandAfterBranchChange", () => {
  it("follows the picked branch's brand", () => {
    expect(brandAfterBranchChange("", "Vivo")).toBe("Vivo");
    expect(brandAfterBranchChange("Samsung", "OPPO")).toBe("OPPO");
  });

  it("leaves the typed brand alone when the branch has no brand", () => {
    expect(brandAfterBranchChange("Samsung", null)).toBe("Samsung");
    expect(brandAfterBranchChange("Samsung", "")).toBe("Samsung");
    expect(brandAfterBranchChange("", null)).toBe("");
  });
});

describe("toEnglishDigits", () => {
  it("converts Bengali digits to English digits", () => {
    expect(toEnglishDigits("১৫০০০")).toBe("15000");
    expect(toEnglishDigits("১২")).toBe("12");
    expect(toEnglishDigits("৩")).toBe("3");
  });

  it("leaves English digits and other text unchanged", () => {
    expect(toEnglishDigits("15000")).toBe("15000");
    expect(toEnglishDigits("")).toBe("");
    expect(toEnglishDigits("8/128")).toBe("8/128");
  });

  it("converts mixed Bengali and English digits", () => {
    expect(toEnglishDigits("১2৩")).toBe("123");
  });
});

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

import { resolveProductTargetBranch } from "@/lib/productForm";
describe("resolveProductTargetBranch", () => {
  const bs = [{ id: "a" }, { id: "b" }];
  it("specific page branch wins", () => expect(resolveProductTargetBranch("a", "b", bs)).toBe("a"));
  it("All branches uses the form pick", () =>
    expect(resolveProductTargetBranch("all", "b", bs)).toBe("b"));
  it("no pick under All branches stays empty", () =>
    expect(resolveProductTargetBranch("all", "", bs)).toBe(""));
  it("unknown ids are rejected", () =>
    expect(resolveProductTargetBranch("all", "zzz", bs)).toBe(""));
});
