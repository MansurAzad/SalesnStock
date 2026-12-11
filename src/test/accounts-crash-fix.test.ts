import { describe, expect, it } from "vitest";
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  claimChunkReload,
  isChunkLoadError,
  type ReloadGuardStorage,
} from "@/lib/chunk-error";
import { toManualIncomeIdSet } from "@/lib/full-crud-phase1";

// Regression: Accounts crashed with the root error boundary on full
// reload (but not on in-app navigation) for HQ users. The
// manual-income-transactions query returned a Set; the persisted React
// Query cache stores JSON, so the Set degraded to {} in IndexedDB and
// the restored value crashed render on `.has(...)`. The query now
// returns string[] and `select` rebuilds the Set via toManualIncomeIdSet.

describe("toManualIncomeIdSet", () => {
  it("rebuilds a working Set from the persisted string array", () => {
    const restored: unknown = JSON.parse(JSON.stringify(["tx-1", "tx-2"]));
    const set = toManualIncomeIdSet(restored);
    expect(set.has("tx-1")).toBe(true);
    expect(set.has("tx-3")).toBe(false);
  });

  it("tolerates the poisoned pre-fix cache shape (Set degraded to {})", () => {
    const poisoned: unknown = JSON.parse(JSON.stringify(new Set(["tx-1"])));
    expect(poisoned).toEqual({});
    const set = toManualIncomeIdSet(poisoned);
    expect(set.size).toBe(0);
    expect(set.has("tx-1")).toBe(false);
  });

  it("tolerates null/undefined/garbage and drops non-string entries", () => {
    expect(toManualIncomeIdSet(null).size).toBe(0);
    expect(toManualIncomeIdSet(undefined).size).toBe(0);
    expect(toManualIncomeIdSet("tx-1").size).toBe(0);
    expect([...toManualIncomeIdSet(["tx-1", 42, null])]).toEqual(["tx-1"]);
  });
});

describe("isChunkLoadError", () => {
  it("matches stale-chunk failures across browsers", () => {
    expect(
      isChunkLoadError(
        new TypeError(
          "Failed to fetch dynamically imported module: https://salesnstock.vercel.app/assets/accounts-abc.js",
        ),
      ),
    ).toBe(true);
    expect(isChunkLoadError(new Error("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("error loading dynamically imported module"))).toBe(true);
    const chunkError = new Error("Loading chunk 42 failed.");
    chunkError.name = "ChunkLoadError";
    expect(isChunkLoadError(chunkError)).toBe(true);
    expect(isChunkLoadError(new Error("Unable to preload CSS for /assets/accounts.css"))).toBe(
      true,
    );
  });

  it("does not match ordinary render/data errors", () => {
    expect(isChunkLoadError(new TypeError("manualIncomeIds.has is not a function"))).toBe(false);
    expect(isChunkLoadError(new Error("Network request failed"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError({ message: "Failed to fetch dynamically imported module" })).toBe(
      false,
    );
  });
});

function memoryStorage(): ReloadGuardStorage & { value: string | null } {
  return {
    value: null,
    getItem() {
      return this.value;
    },
    setItem(_key: string, value: string) {
      this.value = value;
    },
  };
}

describe("claimChunkReload", () => {
  it("allows the first reload and blocks repeats inside the cooldown", () => {
    const storage = memoryStorage();
    const t0 = 1_000_000;
    expect(claimChunkReload(storage, t0)).toBe(true);
    expect(claimChunkReload(storage, t0 + 1_000)).toBe(false);
    expect(claimChunkReload(storage, t0 + CHUNK_RELOAD_COOLDOWN_MS - 1)).toBe(false);
  });

  it("allows another reload after the cooldown (a later deploy)", () => {
    const storage = memoryStorage();
    const t0 = 1_000_000;
    expect(claimChunkReload(storage, t0)).toBe(true);
    expect(claimChunkReload(storage, t0 + CHUNK_RELOAD_COOLDOWN_MS)).toBe(true);
  });

  it("fails closed when storage throws (private mode)", () => {
    const broken: ReloadGuardStorage = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("denied");
      },
    };
    expect(claimChunkReload(broken, 1_000_000)).toBe(false);
  });
});
