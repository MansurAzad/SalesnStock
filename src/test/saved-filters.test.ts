import { beforeEach, describe, expect, it } from "vitest";
import {
  applySavedFilter,
  deleteSavedFilter,
  exampleUnpaidPurchasesThisMonth,
  getSavedFilter,
  listSavedFilters,
  saveFilter,
} from "@/lib/saved-filters";

beforeEach(() => {
  localStorage.clear();
});

describe("saved filters", () => {
  it("saves, lists, applies and deletes a filter set (round-trip)", () => {
    const filters = { status: "unpaid", supplier: "ABC Telecom" };
    const saved = saveFilter("purchases", "Unpaid ABC", filters);

    expect(saved.id).toBeTruthy();
    expect(saved.name).toBe("Unpaid ABC");
    expect(saved.pageId).toBe("purchases");
    expect(saved.filters).toEqual(filters);

    const listed = listSavedFilters("purchases");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(saved.id);

    expect(applySavedFilter("purchases", saved.id)).toEqual(filters);

    deleteSavedFilter("purchases", saved.id);
    expect(listSavedFilters("purchases")).toEqual([]);
    expect(applySavedFilter("purchases", saved.id)).toBeNull();
  });

  it("keeps each page's saved filters separate", () => {
    saveFilter("purchases", "Unpaid", { status: "unpaid" });
    saveFilter("sales", "This week", { range: "week" });
    expect(listSavedFilters("purchases")).toHaveLength(1);
    expect(listSavedFilters("sales")).toHaveLength(1);
    expect(listSavedFilters("inventory")).toEqual([]);
  });

  it("trims the name and rejects an empty name", () => {
    const saved = saveFilter("sales", "  Padded name  ", { q: "x" });
    expect(saved.name).toBe("Padded name");
    expect(() => saveFilter("sales", "   ", { q: "x" })).toThrow("Filter name is required");
  });

  it("returns null for unknown ids and tolerates deleting unknown ids", () => {
    expect(getSavedFilter("sales", "nope")).toBeNull();
    expect(applySavedFilter("sales", "nope")).toBeNull();
    expect(() => deleteSavedFilter("sales", "nope")).not.toThrow();
  });

  it("tolerates corrupt storage instead of throwing", () => {
    localStorage.setItem("salesnstock.saved-filters.v1:sales", "{not json");
    expect(listSavedFilters("sales")).toEqual([]);
    expect(applySavedFilter("sales", "x")).toBeNull();
    // Saving still works after corruption.
    const saved = saveFilter("sales", "Fresh", { q: "y" });
    expect(applySavedFilter("sales", saved.id)).toEqual({ q: "y" });
  });

  it("exampleUnpaidPurchasesThisMonth covers the current month as unpaid", () => {
    const preset = exampleUnpaidPurchasesThisMonth();
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const first = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    expect(preset).toEqual({ status: "unpaid", dateFrom: first, dateTo: today });
  });
});
