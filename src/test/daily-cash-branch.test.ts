import { readFileSync } from "node:fs";
import { dailyCashRow } from "@/lib/daily-cash-row";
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
    // Owner-approved 2027-01-02: deposit goes through the dated
    // wrapper (0132); opening/closing/counted behaviour untouched.
    expect(dailyCash).toContain('"record_hq_deposit_dated"');
    expect(dailyCash).toContain('supabase.rpc("save_daily_cash_opening"');
    expect(dailyCash).toContain("s.closing_cash");
    expect(dailyCash).toContain("s.counted_cash");
    expect(dailyCash).toContain("s.opening_cash");
  });
});

// Live again 2026-12-14 after the empty-state fix: the card now showed
// "The day book came back empty for this branch" — the RPC result had
// no [0]. Every repo version of the function returns exactly one row
// or raises, so the live DB holds a different overload/shape; 0096
// repairs that and the client reads either shape.
describe("dailyCashRow shape normalization", () => {
  const row = { opening_cash: 100, closing_cash: 100 };
  it("array result (canonical RETURNS TABLE)", () => {
    expect(dailyCashRow([row])).toBe(row);
  });
  it("single-object result (non-setof variant)", () => {
    expect(dailyCashRow(row)).toBe(row);
  });
  it("truly empty stays null so the caller errors with Retry", () => {
    expect(dailyCashRow([])).toBeNull();
    expect(dailyCashRow(null)).toBeNull();
    expect(dailyCashRow(undefined)).toBeNull();
  });
});

describe("0096 migration contract", () => {
  const mig = readFileSync("drizzle/migrations/0096_daily_cash_reconciliation_repair.sql", "utf8");
  const journal = JSON.parse(readFileSync("drizzle/migrations/meta/_journal.json", "utf8")) as {
    entries: { idx: number; tag: string }[];
  };
  it("journal idx 96 after 95", () => {
    const at = journal.entries.findIndex((e) => e.idx === 96);
    expect(journal.entries[at]).toMatchObject({
      idx: 96,
      tag: "0096_daily_cash_reconciliation_repair",
    });
    expect(journal.entries[at - 1]).toMatchObject({ idx: 95 });
  });
  it("drops ALL overloads (incl. uuid,date) and recreates (uuid, date)", () => {
    // Live (uuid, date) has a different return type (42P13 on first
    // apply), so it must be dropped too — CREATE OR REPLACE cannot
    // change a return type.
    expect(mig).toContain("DROP FUNCTION");
    expect(mig).not.toContain("CREATE OR REPLACE FUNCTION public.daily_cash_reconciliation");
    expect(mig).toContain(
      "CREATE FUNCTION public.daily_cash_reconciliation(_branch uuid, _day date)",
    );
    expect(mig).toContain("RETURN QUERY SELECT");
    expect(mig).toContain("0096 guard");
  });
  it("closing identity preserved verbatim", () => {
    expect(mig).toContain("v_close := v_open + v_cash_sales + v_coll_cash + v_other_cash");
    expect(mig).toContain("- v_exp_cash - v_dep_cash;");
  });
});
