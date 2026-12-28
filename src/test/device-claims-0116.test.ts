import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  ageingBucket,
  canManageClaims,
  canSeeClaimCost,
  canViewClaimsPage,
  claimChallanHtml,
  claimExcelRows,
  claimIsOverdue,
  claimReceiptHtml,
  claimWhatsAppText,
  doaWindowWarning,
  isClaimReadOnly,
  isOpenClaim,
  settlementOptions,
  type ClaimRow,
} from "@/lib/device-claims";
import { canAccessMenu, menuKeyForPath } from "@/lib/erp";
import { BACKUP_SCHEMA_VERSION, BACKUP_TABLES, BACKUP_TABLE_SINCE } from "@/lib/admin-backup";
import {
  dealerSectionForVariant,
  dealerSummaryLines,
  shapeDealerNightlySection,
  type DealerRaw,
} from "@/lib/nightly-dealer";
import mig from "../../drizzle/migrations/0116_doa_warranty_claim_360.sql?raw";
import journal from "../../drizzle/migrations/meta/_journal.json";
import accountsRaw from "../routes/_authenticated/accounts.tsx?raw";
import pageRaw from "../routes/_authenticated/claims.tsx?raw";

const row = (over: Partial<ClaimRow> = {}): ClaimRow => ({
  id: "c1",
  claim_no: "CLM-261227-abcd1234",
  claim_type: "doa",
  source_type: "retailer",
  status: "sent_to_brand",
  decision: "pending",
  branch_id: "b1",
  branch_name: "Central Dealer House",
  item_id: "i1",
  imei: "356789012345678",
  imei2: null,
  product_id: "p1",
  brand: "TECNO",
  product_label: "TECNO Spark 20 8/128",
  retailer_id: "r1",
  retailer_name: "Afifa Telecom",
  retailer_phone: "01700000000",
  assignment_id: "a1",
  sr_user_id: "sr1",
  sr_name: "Rakib",
  customer_id: null,
  contact_name: "Afifa Telecom",
  contact_phone: "01700000000",
  sale_id: "s1",
  invoice_no: "INV-1",
  sale_date: "2026-12-20",
  sale_price: 11000,
  supplier_id: "sup1",
  supplier_name: "Brand Supplier",
  purchase_cost: null,
  warranty_months: 12,
  warranty_start: "2026-12-20",
  warranty_end: "2027-12-20",
  warranty_status: "active",
  problem: "Dead on arrival — no power",
  diagnosis: null,
  accessories: { box: true, charger: true },
  photo_urls: [],
  received_on: "2026-12-27",
  expected_return_date: "2027-01-05",
  sent_to: "TECNO service",
  rma_no: "RMA-9",
  sent_on: "2026-12-27",
  decision_on: null,
  decision_amount: null,
  decision_note: null,
  settlement_mode: "none",
  replacement_imei: null,
  policy_accrual_id: null,
  closed_on: null,
  cancel_reason: null,
  age_days: 0,
  overdue: false,
  turnaround_days: null,
  created_at: "2026-12-27T00:00:00Z",
  ...over,
});

describe("0116 migration wiring", () => {
  it("is journal idx 116 after 0115 and bumps backup schema", () => {
    const at = journal.entries.findIndex((e) => e.idx === 116);
    expect(journal.entries[at]).toMatchObject({
      idx: 116,
      tag: "0116_doa_warranty_claim_360",
    });
    expect(journal.entries[at - 1]).toMatchObject({ idx: 115 });
    expect(BACKUP_SCHEMA_VERSION).toBe(122);
    expect(BACKUP_TABLES).toHaveLength(124);
    for (const t of ["device_claims", "device_claim_events"]) {
      expect(BACKUP_TABLES).toContain(t);
      expect(BACKUP_TABLE_SINCE[t]).toBe(116);
      expect(mig).toContain(`'${t}'`);
    }
    expect(mig).toContain("backup tables % <> 103");
  });

  it("Accounts page is byte-identical (ba7e95d4…)", () => {
    const hash = createHash("sha256").update(accountsRaw).digest("hex");
    expect(hash.startsWith("ba7e95d4")).toBe(true);
  });

  it("one open claim per IMEI and claimed stock is not saleable", () => {
    expect(mig).toContain("uq_device_claims_open_item");
    expect(mig).toContain("'in_claim'");
    expect(mig).toContain("guard_claim_stock_status");
    expect(mig).toContain("app.claim_op");
  });

  it("money posts once through existing subledgers, no double-count", () => {
    // Retailer ledger credit capped after returns/write-offs.
    expect(mig).toContain("retailer_sale_written_off");
    expect(mig).toContain("entry_type IN ('return','writeoff')");
    expect(mig).toContain("already returned — no claim ledger credit");
    // Reverse guards while a claim is open.
    expect(mig).toContain("guard_claim_sale_return");
    expect(mig).toContain("guard_claim_retailer_credit");
    expect(mig).toContain("guard_claim_write_off");
    // Supplier credit note + cash refund legs, unique per claim.
    expect(mig).toContain("supplier_apply_entry");
    expect(mig).toContain("DOA / warranty claim refund");
    expect(mig).toContain("uq_device_claims_supplier_entry");
    expect(mig).toContain("uq_device_claims_retailer_ledger");
    expect(mig).toContain("uq_device_claims_refund_txn");
    // Accounting keys only — totals unchanged.
    expect(mig).toContain("acct_subledger_totals_0116_inner");
    expect(mig).toContain("claim_open_count");
  });

  it("lifecycle and history audit are RPC-enforced", () => {
    for (const fn of [
      "lookup_claim_imei",
      "create_device_claim",
      "update_device_claim_progress",
      "finalize_device_claim",
      "get_device_claims",
      "get_device_claim",
      "claim_reports",
    ])
      expect(mig).toContain(`FUNCTION public.${fn}`);
    expect(mig).toContain("device_claim_events");
    expect(mig).toContain("Claim history is immutable");
    expect(mig).toContain("SECURITY DEFINER");
    expect(mig).toContain("doa_by_model");
    expect(mig).toContain("turnaround_by_brand");
  });
});

describe("claim permissions", () => {
  it("manage is Super/Dealer Admin/Dealer Manager only", () => {
    for (const r of ["super_admin", "dealer_admin", "dealer_manager"])
      expect(canManageClaims([r])).toBe(true);
    for (const r of ["sr", "branch_manager", "accountant", "auditor", "owner", "sales"])
      expect(canManageClaims([r])).toBe(false);
    expect(mig).toContain("'dealer_manager'");
    expect(mig).toContain("Only Super Admin / Dealer Admin / Dealer Manager can close");
  });

  it("cost is masked for SR and branch manager", () => {
    for (const r of [
      "super_admin",
      "dealer_admin",
      "dealer_manager",
      "accountant",
      "auditor",
      "owner",
    ])
      expect(canSeeClaimCost([r])).toBe(true);
    for (const r of ["sr", "branch_manager", "sales"]) expect(canSeeClaimCost([r])).toBe(false);
    expect(mig).toContain("CASE WHEN _can_cost THEN c.purchase_cost");
    expect(mig).toContain("device_claims_select_cost_audience");
  });

  it("SR isolation and branch scoping are in the SQL visibility rule", () => {
    expect(mig).toContain("claim_visible");
    expect(mig).toContain("_sr = _uid");
    expect(mig).toContain("public.user_branch(_uid) = _branch");
    expect(mig).toContain("An SR can only open claims for their retailers");
  });

  it("accountant/owner/auditor are read-only; sales has no page", () => {
    expect(isClaimReadOnly(["accountant"])).toBe(true);
    expect(isClaimReadOnly(["owner"])).toBe(true);
    expect(isClaimReadOnly(["auditor"])).toBe(true);
    expect(isClaimReadOnly(["sr"])).toBe(false);
    expect(canViewClaimsPage(["sales"])).toBe(false);
    expect(canViewClaimsPage(["sr"])).toBe(true);
  });

  it("menu gates by role and path maps to claims", () => {
    const mk = (roles: string[]) => ({ roles, canWriteHq: false, menuGrants: [] as string[] });
    expect(canAccessMenu("claims", mk(["sr"]))).toBe(true);
    expect(canAccessMenu("claims", mk(["branch_manager"]))).toBe(true);
    expect(canAccessMenu("claims", mk(["accountant"]))).toBe(true);
    expect(canAccessMenu("claims", mk(["owner"]))).toBe(true);
    expect(canAccessMenu("claims", mk(["sales"]))).toBe(false);
    // Not grantable through extra_menus.
    expect(
      canAccessMenu("claims", { roles: ["sales"], canWriteHq: false, menuGrants: ["claims"] }),
    ).toBe(false);
    expect(menuKeyForPath("/claims")).toBe("claims");
  });
});

describe("claim lifecycle helpers", () => {
  it("open statuses and overdue rule", () => {
    expect(isOpenClaim("received")).toBe(true);
    expect(isOpenClaim("decision_made")).toBe(true);
    expect(isOpenClaim("returned")).toBe(false);
    expect(
      claimIsOverdue(
        { status: "received", received_on: "2026-12-01", expected_return_date: null },
        "2026-12-27",
      ),
    ).toBe(true);
    expect(
      claimIsOverdue(
        { status: "received", received_on: "2026-12-20", expected_return_date: "2027-01-05" },
        "2026-12-27",
      ),
    ).toBe(false);
    expect(
      claimIsOverdue(
        { status: "returned", received_on: "2026-12-01", expected_return_date: null },
        "2026-12-27",
      ),
    ).toBe(false);
  });

  it("ageing buckets", () => {
    expect(ageingBucket(0)).toBe("d0_7");
    expect(ageingBucket(14)).toBe("d8_14");
    expect(ageingBucket(30)).toBe("d15_30");
    expect(ageingBucket(31)).toBe("d30_plus");
  });

  it("settlement options never offer ledger+cash together", () => {
    expect(settlementOptions("refund", "retailer").map((o) => o.key)).toEqual([
      "cash_refund",
      "ledger_credit",
    ]);
    expect(settlementOptions("credit_note", "retailer").map((o) => o.key)).toEqual([
      "ledger_credit",
      "supplier_credit_note",
    ]);
    expect(settlementOptions("credit_note", "branch_stock").map((o) => o.key)).toEqual([
      "supplier_credit_note",
    ]);
    expect(settlementOptions("credit_note", "customer")).toEqual([]);
    expect(settlementOptions("repair", "retailer")).toEqual([]);
  });

  it("DOA window warns but never blocks", () => {
    expect(doaWindowWarning("doa", "2026-11-01", "2026-12-27")).toContain("30-day");
    expect(doaWindowWarning("doa", "2026-12-20", "2026-12-27")).toBeNull();
    expect(doaWindowWarning("warranty", "2026-11-01", "2026-12-27")).toBeNull();
  });
});

describe("print / WhatsApp / Excel from server rows only", () => {
  it("receipt and challan carry claim, IMEI, accessories, RMA", () => {
    const receipt = claimReceiptHtml(row());
    expect(receipt).toContain("CLM-261227-abcd1234");
    expect(receipt).toContain("356789012345678");
    expect(receipt).toContain("Box, Charger");
    const challan = claimChallanHtml(row());
    expect(challan).toContain("RMA-9");
    expect(challan).toContain("TECNO service");
    // No cost anywhere in print.
    expect(receipt).not.toContain("Purchase cost");
    expect(challan).not.toContain("Purchase cost");
  });

  it("WhatsApp text has status and claim number, no cost", () => {
    const text = claimWhatsAppText(row());
    expect(text).toContain("CLM-261227-abcd1234");
    expect(text).toContain("356789012345678");
    expect(text).not.toContain("11000");
  });

  it("Excel includes cost column only for cost audience", () => {
    const masked = claimExcelRows([row()], false);
    expect(masked[0]).not.toContain("Purchase cost");
    const full = claimExcelRows([row({ purchase_cost: 10000 })], true);
    expect(full[0]).toContain("Purchase cost");
    expect(full[1]).toContain(10000);
  });

  it("page wires intake, lifecycle, print, WhatsApp, Excel, reports", () => {
    for (const s of [
      "lookupClaimImei",
      "createDeviceClaim",
      "updateClaimProgress",
      "finalizeDeviceClaim",
      "claimReceiptHtml",
      "claimChallanHtml",
      "claimWhatsAppText",
      "downloadXlsx",
      "getClaimReports",
      "ACCESSORY_ITEMS",
    ])
      expect(pageRaw).toContain(s);
  });
});

describe("nightly open-claim count", () => {
  const raw = (over: Partial<DealerRaw> = {}): DealerRaw =>
    ({
      date: "2026-12-27",
      retailers: [],
      assignments: [],
      ledger: [],
      creditSales: [],
      collections: [],
      collectionAllocations: [],
      writeOffs: [],
      writeOffAllocations: [],
      suppliers: [],
      purchases: [],
      supplierEntries: [],
      supplierAllocations: [],
      legacyPayments: [],
      commissionAccruals: [],
      commissionPayouts: [],
      collectionTargets: [],
      policyAccruals: [],
      policySettlements: [],
      policyClaims: [],
      deviceClaims: [
        {
          status: "received",
          received_on: "2026-12-01",
          expected_return_date: null,
          closed_on: null,
        },
        {
          status: "sent_to_brand",
          received_on: "2026-12-27",
          expected_return_date: "2027-01-05",
          closed_on: null,
        },
        {
          status: "returned",
          received_on: "2026-12-20",
          expected_return_date: null,
          closed_on: "2026-12-27",
        },
      ],
      srName: () => "SR",
      ...over,
    }) as DealerRaw;

  it("counts open/overdue/received/closed in both variants", () => {
    const section = shapeDealerNightlySection(raw());
    expect(section.claims).toEqual({
      open: 2,
      overdue: 1,
      receivedToday: 1,
      closedToday: 1,
    });
    const safe = dealerSectionForVariant(section, "safe");
    expect(safe.claims.open).toBe(2);
    expect(safe.policy).toBeNull();
    const lines = dealerSummaryLines(safe, "safe");
    expect(lines.some((l) => l.label.includes("ক্লেইম"))).toBe(true);
  });
});
