/** Helpers for the product add form (inventory). Pure functions, unit-tested. */

/**
 * Standard phone RAM/storage variants, most common first. These match the
 * format already used by the seeded products (e.g. "8/128", "8/256").
 */
export const PRODUCT_VARIANTS = [
  "4/64",
  "6/128",
  "8/128",
  "8/256",
  "4/128",
  "12/256",
  "3/32",
  "4/32",
  "6/64",
  "8/64",
  "12/128",
  "12/512",
  "16/256",
  "16/512",
] as const;

/**
 * Variant dropdown options: the standard variants first, then any other
 * variant already used by existing products (so a custom variant that is
 * already in use stays pickable).
 */
export function variantOptions(known: (string | null | undefined)[]): string[] {
  const seen = new Set<string>(PRODUCT_VARIANTS);
  const out: string[] = [...PRODUCT_VARIANTS];
  for (const v of known) {
    const trimmed = v?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * The branch whose brand matches the typed brand, when exactly one branch
 * carries that brand. Returns null when there is no match, or when several
 * branches share the brand (ambiguous — the user must pick).
 */
/**
 * When the picked branch changes, Brand follows the branch's brand so the
 * user never retypes it. A branch without a brand (the dealer house) leaves
 * the typed brand alone.
 */
export function brandAfterBranchChange(prevBrand: string, branchBrand: string | null): string {
  return branchBrand?.trim() ? branchBrand : prevBrand;
}

/** Bengali digits (০-৯) typed into a numeric field parse as NaN with Number(),
 * so convert them to 0-9 before parsing. The typed value stays as the user
 * wrote it; only the parse is normalised. */
export function toEnglishDigits(value: string): string {
  return value.replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d)));
}

export function findBranchForBrand(
  branches: { id: string; brand?: string | null }[],
  brand: string,
): { id: string; brand?: string | null } | null {
  const needle = brand.trim().toLowerCase();
  if (!needle) return null;
  const matches = branches.filter((b) => b.brand && b.brand.trim().toLowerCase() === needle);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/**
 * Branch a new product is created for. A specific page branch always wins;
 * when the page shows All branches (or none yet) the branch picked inside
 * the add-product form is used, so All-branches view never silently blocks
 * adding. Returns "" when neither is a real branch.
 */
export function resolveProductTargetBranch(
  pageBranchId: string,
  pickedBranchId: string,
  branches: { id: string }[],
): string {
  const real = (id: string) => !!id && id !== "all" && branches.some((b) => b.id === id);
  if (real(pageBranchId)) return pageBranchId;
  return real(pickedBranchId) ? pickedBranchId : "";
}
