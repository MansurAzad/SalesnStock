import { describe, expect, it } from "vitest";

import migRaw from "../../drizzle/migrations/0126_policy_helper_execute_grants.sql?raw";
import srFieldRaw from "../../drizzle/migrations/0118_sr_field_360.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";

/**
 * Regression: Super Admin could not delete call recordings because
 * the storage.objects DELETE also evaluates the 0118 "sr visit
 * photos delete own" policy, which calls sf_is_super() — a function
 * 0118 revoked from authenticated. Every storage delete died with
 * 42501 before the recording row was reached. 0126 grants EXECUTE
 * on every RLS policy helper to authenticated (never anon).
 */
const HELPERS = [
  "public.sf_is_super(uuid)",
  "public.sf_visible(uuid, uuid)",
  "public.so_visible(uuid, uuid)",
  "public.claim_visible(uuid, uuid, uuid)",
  "public.claim_can_see_cost(uuid)",
  "public.price_can_see_dealer(uuid)",
  "public.br_account_visible(uuid, uuid)",
  "public.vat_can_view(uuid)",
  "public.wa_can_manage(uuid)",
  "public.wa_can_use(uuid)",
  "public.wa_row_visible(uuid, uuid, uuid, uuid, uuid, text)",
];

describe("0126 policy helper execute grants", () => {
  it("0118 really did revoke sf_is_super from authenticated (the bug)", () => {
    expect(srFieldRaw).toContain(
      "REVOKE ALL ON FUNCTION public.sf_is_super(uuid)\n  FROM PUBLIC, anon, authenticated;",
    );
    expect(srFieldRaw).toContain("sr visit photos delete own");
  });

  it("grants every policy helper to authenticated and revokes anon", () => {
    for (const sig of HELPERS) {
      expect(migRaw).toContain(`'${sig}'`);
    }
    expect(migRaw).toContain("GRANT EXECUTE ON FUNCTION %s TO authenticated");
    expect(migRaw).toContain("REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon");
    expect(migRaw).not.toContain("TO anon");
    expect(migRaw).not.toContain("TO PUBLIC");
  });

  it("is guarded and idempotent, with a privilege guard at the end", () => {
    expect(migRaw).toContain("to_regprocedure(v_sig) IS NOT NULL");
    expect(migRaw).toContain("has_function_privilege('authenticated', v_sig, 'EXECUTE')");
    expect(migRaw).toContain("has_function_privilege('anon', v_sig, 'EXECUTE')");
  });

  it("does not widen any policy or touch recording access rules", () => {
    expect(migRaw).not.toContain("CREATE POLICY");
    expect(migRaw).not.toContain("DROP POLICY");
    expect(migRaw).not.toContain("DELETE FROM public.call_recordings");
    expect(migRaw).not.toContain("ALTER TABLE");
    expect(migRaw).not.toContain("UPDATE storage.");
  });

  it("is registered in the migration journal as 0126", () => {
    const entries = (journal as { entries: { idx: number; tag: string }[] }).entries;
    const at = entries.findIndex((e) => e.idx === 126);
    expect(entries[at]).toMatchObject({
      idx: 126,
      tag: "0126_policy_helper_execute_grants",
    });
  });
});
