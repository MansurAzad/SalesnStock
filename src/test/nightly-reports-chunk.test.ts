import { describe, expect, it } from "vitest";
import {
  BRANCH_FILE_KINDS,
  COMBINED_FILE_KINDS,
  runNightlyReportsChunk,
} from "@/lib/nightly-reports.server";

// Minimal chainable Supabase stub: branches + existing report rows,
// everything else empty; rpc can be made to fail per branch.
function stubAdmin(opts: {
  existing?: { branch_id: string | null; kind: string }[];
  failRpc?: boolean;
}) {
  const branches = [
    { id: "b1", name: "TECNO", brand: "Tecno", is_dealer_house: false },
    { id: "b2", name: "VIVO", brand: "Vivo", is_dealer_house: false },
  ];
  const chain = (data: unknown) => {
    const c: Record<string, unknown> = {};
    for (const m of ["select", "eq", "is", "gte", "lte", "order", "limit", "in", "range"])
      c[m] = () => c;
    c["maybeSingle"] = async () => ({ data: null, error: null });
    c["then"] = (res: (v: unknown) => void) => res({ data, error: null });
    return c;
  };
  return {
    from: (table: string) =>
      chain(
        table === "branches" ? branches : table === "nightly_reports" ? (opts.existing ?? []) : [],
      ),
    rpc: async () =>
      opts.failRpc ? { data: null, error: { message: "rpc boom" } } : { data: [], error: null },
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
  } as never;
}

describe("runNightlyReportsChunk", () => {
  it("complete when every branch + combined kinds already exist", async () => {
    const existing = [
      ...["b1", "b2"].flatMap((branch_id) =>
        BRANCH_FILE_KINDS.map((kind) => ({ branch_id, kind })),
      ),
      ...COMBINED_FILE_KINDS.map((kind) => ({ branch_id: null, kind })),
    ];
    const r = await runNightlyReportsChunk(stubAdmin({ existing }), "2026-12-12");
    expect(r.complete).toBe(true);
    expect(r.doneBranches).toBe(2);
  });

  it("failing branch surfaces real reason, stays incomplete for retry", async () => {
    const r = await runNightlyReportsChunk(stubAdmin({ failRpc: true }), "2026-12-11", 1);
    expect(r.complete).toBe(false);
    expect(r.errors[0]).toContain("TECNO");
    expect(r.errors[0]).toContain("rpc boom");
  });
});
