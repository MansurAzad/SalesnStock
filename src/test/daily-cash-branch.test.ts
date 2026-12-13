import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Regression (live, 2026-12-14): Accounts with a single branch selected
// (Xiaomi Showroom Konabari) showed "Choose a branch to see its day
// book." and no opening/closing/counted/deposit. The card only mounts
// for a single branch, so the message was wrong: the reconciliation
// query had no data and no error (paused/empty), and the empty state
// misread that as "no branch chosen".
const dailyCash = readFileSync("src/components/DailyCash.tsx", "utf8");
const accounts = readFileSync("src/routes/_authenticated/accounts.tsx", "utf8");

describe("DailyCash branch state", () => {
  it("Accounts mounts DailyCash only for one selected branch", () => {
    expect(accounts).toContain('{branch && branch !== "all" && (');
    expect(accounts).toContain("<DailyCash");
    expect(accounts).toContain("branch={branch}");
  });

  it("the choose-a-branch message only shows with no single branch", () => {
    expect(dailyCash).toContain('!s && !error && (!branch || branch === "all")');
    expect(dailyCash).not.toContain("!s && !error && !isFetching");
  });

  it("a selected branch shows loading, not choose-a-branch, while paused/fetching", () => {
    expect(dailyCash).toContain('fetchStatus === "paused"');
    expect(dailyCash).toContain('networkMode: "always"');
  });

  it("an empty RPC result is an error with Retry, never silent null", () => {
    expect(dailyCash).toContain("The day book came back empty for this branch");
    expect(dailyCash).not.toContain("return data?.[0] ?? null");
    expect(dailyCash).toContain("refetch");
  });

  it("deposit / opening / closing / counted behaviour is untouched", () => {
    expect(dailyCash).toContain('supabase.rpc("record_hq_deposit"');
    expect(dailyCash).toContain('supabase.rpc("save_daily_cash_opening"');
    expect(dailyCash).toContain("s.closing_cash");
    expect(dailyCash).toContain("s.counted_cash");
    expect(dailyCash).toContain("s.opening_cash");
  });
});
