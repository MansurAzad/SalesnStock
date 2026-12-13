// Dealer House 360 Phase 2+3 DB contract (migration 0093):
// retailer credit sales, collections/cheques, per-assignment
// ledger, SR commission. Static contract tests — the SQL behaviour
// itself was verified against a local Postgres stub apply; these
// tests pin the names/signatures/isolation the UI builds against
// and the backup classification so a future edit cannot silently
// drop a table, widen SR visibility, or reorder the backup.
import { describe, expect, it } from "vitest";

import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, RESET_SCOPE_TABLES } from "@/lib/admin-backup";
import migRaw from "../../drizzle/migrations/0093_retailer_credit_collections.sql?raw";
import journalRaw from "../../drizzle/migrations/meta/_journal.json?raw";

const mig = migRaw;
const lower = mig.toLowerCase();

const NEW_TABLES = [
  "retailer_collections",
  "retailer_collection_allocations",
  "retailer_ledger",
  "sr_commission_accruals",
] as const;

describe("0093 journal + tables", () => {
  it("is registered as idx 93 after 0092", () => {
    const journal = JSON.parse(journalRaw) as {
      entries: { idx: number; tag: string }[];
    };
    const e93 = journal.entries.find((e) => e.idx === 93)!;
    expect(e93.tag).toBe("0093_retailer_credit_collections");
    expect(journal.entries[journal.entries.indexOf(e93) - 1]!.idx).toBe(92);
  });

  it("creates the four tables with their checks", () => {
    for (const t of NEW_TABLES) {
      expect(lower).toContain(`create table if not exists public.${t}`);
    }
    expect(mig).toContain("'MR-'");
    expect(lower).toContain("receipt_no text not null unique");
    expect(lower).toContain(
      "check (method in\n    ('cash','bkash','nagad','bank','cheque','rocket','card','online'))",
    );
    expect(lower).toContain(
      "check (cheque_status in ('pending','cleared','bounced','not_applicable'))",
    );
    expect(lower).toContain("check (allocation_type in ('invoice','opening','advance'))");
    expect(lower).toContain("('opening','sale','collection','return','adjustment','writeoff')");
    expect(lower).toContain("check (status in ('accrued','void'))");
    // one opening entry per assignment, one sale/return entry per sale
    expect(lower).toContain("uq_retailer_ledger_opening");
    expect(lower).toContain("uq_retailer_ledger_sale_entry");
  });

  it("adds retailer columns to sales and widens sale_type", () => {
    for (const col of [
      "retailer_id",
      "assignment_id",
      "sr_user_id",
      "due_date",
      "credit_approved_by",
      "credit_override_reason",
    ]) {
      expect(lower).toContain(`add column if not exists ${col}`);
    }
    expect(lower).toContain("check (sale_type in ('cash', 'installment', 'retailer_credit'))");
    // old constraint dropped by definition, not by assumed name
    expect(lower).toContain("pg_get_constraintdef(oid) like '%sale_type%'");
  });

  it("seeds opening ledger entries for existing assignments", () => {
    expect(lower).toContain("insert into public.retailer_ledger");
    expect(lower).toContain("where a.opening_due > 0");
  });
});

describe("0093 RPC contract", () => {
  const rpcs: [string, string][] = [
    ["create_retailer_credit_sale", "_assignment uuid, _items jsonb, _paid numeric, _method text,"],
    [
      "record_retailer_collection",
      "_assignment uuid, _amount numeric, _method text, _reference text,",
    ],
    ["set_retailer_cheque_status", "_collection uuid, _status text, _reason text)"],
    [
      "update_retailer_collection",
      "_collection uuid, _amount numeric, _method text, _reference text,",
    ],
    ["delete_retailer_collection", "_collection uuid, _reason text)"],
    ["update_retailer_credit_sale", "_sale uuid, _discount numeric, _due_date date, _reason text)"],
    ["delete_retailer_credit_sale", "_sale uuid, _reason text)"],
    ["return_retailer_credit_sale", "_sale uuid, _reason text, _refund_method text)"],
    ["retailer_assignment_balance", "_assignment uuid)"],
    ["retailer_total_balance", "_retailer uuid)"],
    ["assign_retailer_sr", "_retailer uuid, _sr uuid, _brand text, _opening_due numeric)"],
  ];

  it("defines every RPC with the contracted signature, granted to authenticated", () => {
    for (const [name, sig] of rpcs) {
      expect(mig, name).toContain(`FUNCTION public.${name}`);
      expect(mig.replace(/\s+/g, " "), name).toContain(sig);
      expect(lower, name).toContain(`grant execute on function public.${name}(`);
    }
  });

  it("keeps internal helpers unexecutable by clients", () => {
    for (const helper of [
      "recompute_retailer_ledger(uuid)",
      "retailer_apply_collection(uuid)",
      "retailer_reverse_collection(uuid)",
      "retailer_build_allocations(uuid, numeric, jsonb, uuid)",
      "retailer_assignment_balance_calc(uuid)",
      "retailer_total_balance_calc(uuid)",
    ]) {
      expect(lower, helper).toContain(`revoke all on function public.${helper}`);
      expect(lower, helper).not.toContain(`grant execute on function public.${helper}`);
    }
  });

  it("enforces actor rules: assigned SR or approver; SA-only edit/delete", () => {
    expect(mig).toContain("is_dealer_approver(auth.uid())");
    expect(mig.match(/has_role\(auth\.uid\(\), 'super_admin'\)/g)?.length).toBeGreaterThanOrEqual(
      5,
    );
    expect(mig).toContain("Only Super Admin can edit a retailer collection");
    expect(mig).toContain("Only Super Admin can delete a retailer credit sale");
    expect(mig).toContain("Opening due can only be changed by Super Admin once transactions exist");
  });

  it("credit check: limit 0 = no credit, overdue needs approver + reason", () => {
    expect(mig).toContain("r.credit_limit <= 0");
    expect(mig).toContain("retailer_total_balance_calc(r.id) + v_credit");
    expect(mig).toContain("s.due_date < v_today");
    expect(mig).toContain("An override reason is required for this credit sale");
    expect(mig).toContain("credit_approved_by");
  });

  it("cheque collections stay pending with no money effects until cleared", () => {
    expect(mig).toContain("v_cheque_status := CASE WHEN _method = 'cheque'");
    // record/update only apply effects for non-cheque methods
    expect(
      mig.match(/IF _method <> 'cheque' THEN\s+PERFORM public\.retailer_apply_collection/g)?.length,
    ).toBe(2);
    expect(mig).toContain("cheque_status = 'bounced', status = 'void'");
    // pending reservations count against invoice availability
    expect(mig).toContain("c.cheque_status = 'pending'");
  });

  it("FIFO allocation settles opening before invoices, remainder advance", () => {
    const fifo = mig.slice(
      mig.indexOf("retailer_build_allocations"),
      mig.indexOf("retailer_insert_allocations"),
    );
    expect(fifo.indexOf("'opening'")).toBeLessThan(fifo.indexOf("'invoice'"));
    expect(fifo).toContain("'advance'");
    expect(fifo).toContain("ORDER BY s.due_date NULLS LAST");
  });

  it("money effects: cash-book categories, commission on collection", () => {
    expect(mig).toContain("'Retailer collection'");
    expect(mig).toContain("'Retailer sale refund'");
    expect(mig).toContain("round(c.amount * v_pct / 100, 2)");
    expect(mig).toContain("inventory_movement_context(");
    expect(mig).toContain("'retailer_sale'");
    expect(mig).toContain("audit_crud_edit('update_retailer_collection'");
    expect(mig).toContain("audit_crud_edit('delete_retailer_credit_sale'");
  });

  it("generic CRUD cannot corrupt retailer rows (guard triggers)", () => {
    expect(mig).toContain("trg_guard_retailer_credit_sale");
    expect(mig).toContain("trg_guard_retailer_transaction");
    expect(mig).toContain("erp.retailer_credit_op");
  });
});

describe("0093 RLS isolation", () => {
  it("new tables: house readers or own SR only, no direct writes", () => {
    for (const policy of [
      '"read retailer collections"',
      '"read retailer allocations"',
      '"read retailer ledger"',
      '"read sr commission"',
    ]) {
      expect(mig).toContain(`CREATE POLICY ${policy}`);
    }
    expect(
      mig.match(/can_read_retailers\(auth\.uid\(\)\)\s*\n?\s*OR sr_user_id = auth\.uid\(\)/g)
        ?.length,
    ).toBe(3);
    expect(lower).toContain("enable row level security");
    expect(lower).toContain("grant select on public.retailer_collections");
    expect(lower).toContain("to service_role");
  });

  it("SR reads own retailer sales and dealer-house brand stock only", () => {
    expect(mig).toContain('CREATE POLICY "read sales" ON public.sales');
    expect(mig).toContain("OR sr_user_id = auth.uid())");
    expect(mig).toContain('CREATE POLICY "read sale items"');
    expect(mig).toContain('"sr read dealer house brand stock"');
    expect(mig).toContain("status = 'in_stock'");
    expect(mig).toContain("b.is_dealer_house");
    expect(mig).toContain("lower(trim(a.brand))");
  });

  it("retailer-wide balance is house-reader only (no cross-SR leak)", () => {
    const fn = mig.slice(
      mig.indexOf("FUNCTION public.retailer_total_balance("),
      mig.indexOf("retailer_opening_unpaid"),
    );
    expect(fn).toContain("can_read_retailers(auth.uid())");
    expect(fn).not.toContain("sr_assigned_to_retailer");
  });

  it("adds the four tables to realtime idempotently", () => {
    expect(mig).toContain("supabase_realtime");
    for (const t of NEW_TABLES) expect(mig).toContain(`'${t}'`);
    expect(mig).toContain("pg_publication_tables");
  });
});

describe("0093 backup classification", () => {
  it("schema version >=93 and retailer four after supplier tables", () => {
    expect(BACKUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(93);
    expect(BACKUP_TABLES.length).toBeGreaterThanOrEqual(59);
    expect(new Set(BACKUP_TABLES).size).toBe(BACKUP_TABLES.length);
    const tx = BACKUP_TABLES.indexOf("transactions");
    const rc = BACKUP_TABLES.indexOf("retailer_collections");
    expect(rc).toBeGreaterThan(tx);
    expect(BACKUP_TABLES.slice(rc, rc + 3)).toEqual([...NEW_TABLES.slice(0, 3)]);
    expect(BACKUP_TABLES.indexOf("sr_commission_payouts")).toBeLessThan(
      BACKUP_TABLES.indexOf("sr_commission_accruals"),
    );
    // FK order: collections after sales + assignments too
    expect(BACKUP_TABLES.indexOf("retailer_collections")).toBeGreaterThan(
      BACKUP_TABLES.indexOf("sales"),
    );
    expect(BACKUP_TABLES.indexOf("retailer_collections")).toBeGreaterThan(
      BACKUP_TABLES.indexOf("retailer_sr_assignments"),
    );
  });

  it("SQL allowlist matches BACKUP_TABLES exactly", () => {
    const m = mig.match(
      /CREATE OR REPLACE FUNCTION public\.backup_v2_tables\(\)[\s\S]*?ARRAY\[([^\]]+)\]/,
    );
    expect(m).not.toBeNull();
    const sqlTables = [...m![1]!.matchAll(/'([a-z_0-9]+)'/g)].map((x) => x[1]);
    expect(sqlTables).toHaveLength(59);
    for (const t of NEW_TABLES) expect(sqlTables).toContain(t);
  });

  it("reset scopes clear the new tables (TS and SQL)", () => {
    for (const scope of ["operational", "master", "factory"] as const) {
      for (const t of NEW_TABLES) {
        expect(RESET_SCOPE_TABLES[scope], `${scope}:${t}`).toContain(t);
      }
    }
    // SQL reset lists: each of the three scopes names the four
    // tables (the backup allowlist contains the same sequence once)
    const reset = mig.slice(mig.indexOf("reset_admin_data_v2"));
    expect(
      reset.match(
        /'retailer_collections', 'retailer_collection_allocations', 'retailer_ledger', 'sr_commission_accruals'/g,
      )?.length,
    ).toBe(3);
  });

  it("guard block fails loudly if anything is missing", () => {
    expect(mig).toContain("0093 NOT APPLIED: unclassified public tables");
    expect(mig).toContain("0093 NOT APPLIED: missing RPCs");
    expect(mig).toContain("backup allowlist 59 tables");
  });
});
