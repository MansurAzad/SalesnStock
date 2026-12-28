import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  ageingBucket,
  bankReconExcelRows,
  canManageBankRecon,
  canViewBankReconPage,
  confidenceLabel,
  guessMapping,
  isBankReconReadOnly,
  normalizeRows,
  parseAmount,
  parseDelimited,
  parseStatementDate,
  parseXlsx,
  scoreCandidate,
  sha256Hex,
  type BankReconWorkspace,
} from "@/lib/bank-recon";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, BACKUP_TABLE_SINCE } from "@/lib/admin-backup";
import { buildXlsx } from "@/lib/xlsx";
import mig from "../../drizzle/migrations/0119_bank_recon_360.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import pageRaw from "../routes/_authenticated/bank-recon.tsx?raw";

describe("bank recon roles and menu", () => {
  it("manage = super/dealer admin/accountant; dealer manager + branch manager view; SR/sales nothing", () => {
    expect(canManageBankRecon(["super_admin"])).toBe(true);
    expect(canManageBankRecon(["dealer_admin"])).toBe(true);
    expect(canManageBankRecon(["accountant"])).toBe(true);
    expect(canManageBankRecon(["dealer_manager"])).toBe(false);
    expect(canManageBankRecon(["branch_manager"])).toBe(false);
    expect(canViewBankReconPage(["dealer_manager"])).toBe(true);
    expect(canViewBankReconPage(["branch_manager"])).toBe(true);
    expect(canViewBankReconPage(["owner"])).toBe(true);
    expect(canViewBankReconPage(["sr"])).toBe(false);
    expect(canViewBankReconPage(["sales"])).toBe(false);
    expect(isBankReconReadOnly(["dealer_manager"])).toBe(true);
    expect(isBankReconReadOnly(["accountant"])).toBe(false);
  });

  it("menu access follows the same bound, never extra_menus", () => {
    const user = (roles: string[]) => ({ roles, canWriteHq: false, menuGrants: ["bank-recon"] });
    expect(canAccessMenu("bank-recon", user(["accountant"]))).toBe(true);
    expect(canAccessMenu("bank-recon", user(["dealer_manager"]))).toBe(true);
    expect(canAccessMenu("bank-recon", user(["branch_manager"]))).toBe(true);
    expect(canAccessMenu("bank-recon", user(["sr"]))).toBe(false);
    expect(canAccessMenu("bank-recon", user(["sales"]))).toBe(false);
    expect(menuKeyForPath("/bank-recon")).toBe("bank-recon");
  });
});

describe("statement parsing", () => {
  it("parses CSV with quoted commas and guesses mapping past a preamble", () => {
    const rows = parseDelimited(
      [
        "BRAC Bank statement, Konabari",
        "Date,Description,Reference,Debit,Credit,Balance",
        '01/12/2026,"bKash collection, Afifa",TRX123,,15000,"1,15,000.00"',
        "02/12/2026,Supplier payment,SPV-9,40000,,75000",
      ].join("\n"),
    );
    const map = guessMapping(rows);
    expect(map.headerRow).toBe(1);
    expect(map).toMatchObject({
      date: 0,
      description: 1,
      reference: 2,
      debit: 3,
      credit: 4,
      balance: 5,
    });
    const { lines, errors } = normalizeRows(rows, map);
    expect(errors).toEqual([]);
    expect(lines[0]!).toMatchObject({
      date: "2026-12-01",
      credit: 15000,
      debit: 0,
      balance: 115000,
      reference: "TRX123",
      occurrence: 1,
    });
    expect(lines[1]!).toMatchObject({ date: "2026-12-02", debit: 40000 });
  });

  it("parses pasted TSV, signed amount column, Dr/Cr and parentheses", () => {
    const rows = parseDelimited(
      "Date\tParticulars\tAmount\tBalance\n2026-12-03\tBank charge\t(250.00)\t74750\n2026-12-04\tPolicy receipt\t9000 Cr\t83750",
    );
    const map = guessMapping(rows);
    const { lines } = normalizeRows(rows, map);
    expect(lines[0]!).toMatchObject({ debit: 250, credit: 0 });
    expect(lines[1]).toMatchObject({ credit: 9000, debit: 0 });
    expect(parseAmount("1,234.50 Dr")).toBe(-1234.5);
    expect(parseAmount("-")).toBeNull();
  });

  it("reports bad rows instead of silently dropping them, counts identical lines", () => {
    const rows = parseDelimited(
      [
        "Date,Description,Debit,Credit",
        "05/12/2026,Charge,100,",
        "05/12/2026,Charge,100,",
        "not-a-date,Broken,100,",
        "06/12/2026,Both sides,100,100",
      ].join("\n"),
    );
    const { lines, errors } = normalizeRows(rows, guessMapping(rows));
    expect(lines.map((l) => l.occurrence)).toEqual([1, 2]);
    expect(errors).toHaveLength(2);
  });

  it("parses Bangladesh day-first dates and Excel serials", () => {
    expect(parseStatementDate("05/12/2026")).toBe("2026-12-05");
    expect(parseStatementDate("5-Dec-26")).toBe("2026-12-05");
    expect(parseStatementDate("2026-12-05")).toBe("2026-12-05");
    expect(parseStatementDate("46328")).toBe("2026-11-02");
    expect(parseStatementDate("31/02/2026")).toBeNull();
  });

  it("reads a real .xlsx workbook back (writer round-trip)", async () => {
    const bytes = buildXlsx([
      {
        name: "Statement",
        rows: [
          ["Date", "Description", "Debit", "Credit", "Balance"],
          ["2026-12-01", "Retailer collection MR-1", "", 15000, 115000],
          ["2026-12-02", "Supplier payment", 40000, "", 75000],
        ],
      },
    ]);
    const rows = await parseXlsx(bytes);
    const { lines, errors } = normalizeRows(rows, guessMapping(rows));
    expect(errors).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(lines[0]!.credit).toBe(15000);
    expect(lines[1]!.debit).toBe(40000);
  });

  it("hashes file content for the duplicate guard", async () => {
    const a = await sha256Hex("statement-bytes");
    const b = await sha256Hex("statement-bytes");
    const c = await sha256Hex("other-bytes");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toHaveLength(64);
  });
});

describe("scoring mirror", () => {
  const base = {
    accountKind: "bank" as const,
    matchWindowDays: 7,
    accountBranchId: "b1",
    line: {
      date: "2026-12-10",
      description: "BEFTN retailer collection MR-261210-abcd Afifa",
      reference: "MR-261210-abcd",
      remaining: 15000,
    },
  };
  it("exact amount + same day + reference + method scores very high", () => {
    const score = scoreCandidate({
      ...base,
      candidate: {
        remaining: 15000,
        date: "2026-12-10",
        method: "bank",
        reference: "MR-261210-abcd",
        label: "Retailer collection MR-261210-abcd — Afifa Telecom",
        branchId: "b1",
      },
    });
    expect(score).toBeGreaterThanOrEqual(90);
    expect(confidenceLabel(score)).toBe("Very high");
  });
  it("wrong-provider MFS method is penalised", () => {
    const score = scoreCandidate({
      accountKind: "mfs",
      provider: "bkash",
      matchWindowDays: 7,
      line: { date: "2026-12-10", description: "Cash in", remaining: 5000 },
      candidate: {
        remaining: 5000,
        date: "2026-12-10",
        method: "nagad",
        label: "Customer collection",
      },
    });
    expect(score).toBeLessThan(75);
  });
  it("ageing buckets match the server", () => {
    expect(ageingBucket(3)).toBe("0-7 days");
    expect(ageingBucket(20)).toBe("8-30 days");
    expect(ageingBucket(45)).toBe("31-60 days");
    expect(ageingBucket(90)).toBe("60+ days");
  });
});

describe("excel report rows", () => {
  it("carries summary, lines and outstanding items", () => {
    const ws = {
      account: { name: "Konabari bKash" },
      from: "2026-12-01",
      to: "2026-12-31",
      summary: {
        opening_balance: 100000,
        statement_credits: 15000,
        statement_debits: 40250,
        statement_balance: 74750,
        book_in: 15000,
        book_out: 40000,
        bank_entries_net: -250,
        book_balance: 74750,
        difference: 0,
        matched_amount: 55250,
        unmatched_statement_net: 0,
        outstanding_book_net: 0,
        line_counts: { matched: 3 },
      },
      lines: [
        {
          txn_date: "2026-12-01",
          description: "Collection",
          reference: "TRX1",
          debit: 0,
          credit: 15000,
          balance: 115000,
          status: "matched",
          matched_amount: 15000,
          remaining: 0,
        },
      ],
      outstanding_book: [],
    } as unknown as BankReconWorkspace;
    const rows = bankReconExcelRows(ws);
    expect(rows[0]![0]).toContain("Konabari bKash");
    expect(rows.some((r) => r[0] === "Difference (statement - book)" && r[1] === 0)).toBe(true);
    expect(rows.some((r) => r[1] === "Collection")).toBe(true);
  });
});

describe("migration 0119 contract", () => {
  it("links existing branch + brand bank accounts, MFS wallets standalone", () => {
    expect(mig).toContain("bank_account_id uuid REFERENCES public.bank_accounts(id)");
    expect(mig).toContain(
      "brand_bank_account_id uuid\n    REFERENCES public.brand_bank_accounts(id)",
    );
    expect(mig).toContain("uq_br_account_bank_link");
    expect(mig).toContain("uq_br_account_brand_link");
    expect(mig).toContain("'bkash', 'nagad', 'rocket', 'other'");
  });

  it("duplicate guard: file hash unique + line fingerprint unique", () => {
    expect(mig).toContain("uq_br_import_file_hash");
    expect(mig).toContain("uq_br_line_fingerprint");
    expect(mig).toContain("duplicate_file");
    expect(mig).toContain("ON CONFLICT (account_id, fingerprint) DO NOTHING");
  });

  it("candidates cover collections, supplier, policy, transfers, expenses, deposits", () => {
    for (const k of [
      "retailer_collection",
      "customer_collection",
      "supplier_payment",
      "policy_receipt",
      "policy_payout",
      "transfer_in",
      "transfer_out",
      "expense",
      "transaction",
    ]) {
      expect(mig).toContain(`'${k}'`);
    }
    // Mirror cash-book rows of a candidate never double-appear.
    expect(mig).toContain("NOT EXISTS (\n         SELECT 1 FROM public.retailer_collections x");
  });

  it("auto-match is unambiguous exact-amount above threshold only", () => {
    expect(mig).toContain("v_top.score < a.auto_threshold");
    expect(mig).toContain("v_second >= v_top.score");
    expect(mig).toContain("Two equally good exact candidates: a human decides");
  });

  it("split match checks both remainders and direction", () => {
    expect(mig).toContain("more than the line remainder");
    expect(mig).toContain("more than the book entry remainder");
    expect(mig).toContain("Direction mismatch");
  });

  it("charge/interest is a journal, never a Daily Cash row", () => {
    expect(mig).toContain("INSERT INTO public.journal_entries");
    expect(mig).toContain("THEN '1020' ELSE '1010'");
    expect(mig).not.toContain("INSERT INTO public.transactions");
    // (daily_cash_records appears only in backup/reset allowlists)
    expect(mig).not.toContain("INSERT INTO public.daily_cash");
  });

  it("permissions: manage super/dealer/accountant, branch manager own branch, SR/sales none", () => {
    expect(mig).toContain("('super_admin', 'dealer_admin', 'accountant')");
    expect(mig).toContain("role::text = 'branch_manager'");
    expect(mig).toContain("br_account_visible");
    // No sr/sales anywhere in the permission helpers.
    const helpers = mig.slice(mig.indexOf("br_can_manage"), mig.indexOf("br_audit"));
    expect(helpers).not.toContain("'sr'");
    expect(helpers).not.toContain("'sales'");
  });

  it("direct writes revoked; report has statement vs book + ageing + outstanding", () => {
    expect(mig).toContain("REVOKE ALL ON public.bank_statement_accounts,");
    expect(mig).toContain("'statement_balance', v_stmt_close");
    expect(mig).toContain("'book_balance', v_book_close");
    expect(mig).toContain("'outstanding_book'");
    expect(mig).toContain("'60+ days'");
  });

  it("accounting only gains information keys; backup 118 tables / schema 119", () => {
    expect(mig).toContain("acct_subledger_totals_0119_inner");
    expect(mig).toContain("bank_recon_unmatched_lines");
    expect(mig).toContain("backup tables % <> 118");
    expect(BACKUP_SCHEMA_VERSION).toBe(124);
    expect(BACKUP_TABLES).toHaveLength(138);
    for (const t of [
      "bank_statement_accounts",
      "bank_statement_imports",
      "bank_statement_lines",
      "bank_recon_matches",
    ]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(119);
    }
  });

  it("journal registers 0119 after 0118 and Accounts page is byte-identical", () => {
    const at = journal.entries.findIndex((e) => e.idx === 119);
    expect(journal.entries[at]).toMatchObject({ idx: 119, tag: "0119_bank_recon_360" });
    expect(journal.entries[at - 1]!.idx).toBe(118);
    const hash = createHash("sha256").update(accountsRaw).digest("hex");
    expect(hash).toBe("ba7e95d4f28ecf414f9201825ba5d3f59fd89fc52f5eb5b5e63c7cbfa5b2fb76");
  });

  it("page offers import preview, auto-match, suggestions, entry, Excel/print", () => {
    for (const s of [
      "Import statement",
      "Auto-match now",
      "Suggestions",
      "Create charge/interest entry",
      "Outstanding book items",
      "downloadXlsx",
      "printReport",
      "parseXlsx",
    ]) {
      expect(pageRaw).toContain(s);
    }
  });
});
