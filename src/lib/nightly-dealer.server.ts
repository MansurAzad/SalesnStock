/**
 * Nightly Dealer House section — server fetch (service role).
 *
 * Reads the dealer ledgers directly (retailer ledger/collections,
 * supplier entries, SR commission/targets, policy accruals/claims)
 * with fetchAllPages so a large book never silently truncates, then
 * shapes them as of the report date in nightly-dealer.ts. No RPC and
 * no new table: every figure derives from rows the centres already
 * maintain, with the accounting definitions documented there.
 *
 * Callers isolate failures: if this throws (e.g. migration 0109's
 * write-off tables are not applied yet), the nightly files still
 * generate with a stamped "dealer section unavailable" warning
 * instead of losing the whole night's reports.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPages } from "@/lib/paginated-query";
import { dhakaDate } from "@/lib/date";
import {
  shapeDealerNightlySection,
  type DealerNightlySection,
  type DealerRaw,
} from "@/lib/nightly-dealer";

type Admin = SupabaseClient;

const page = <T>(query: unknown): Promise<T[]> =>
  fetchAllPages(query as never, 1000, { tiebreaker: "id" }) as Promise<T[]>;

export async function fetchDealerNightlySection(
  admin: Admin,
  date: string,
): Promise<DealerNightlySection> {
  const [
    retailers,
    assignments,
    ledger,
    creditSales,
    collections,
    collectionAllocations,
    writeOffs,
    writeOffAllocations,
    suppliers,
    purchases,
    supplierEntries,
    supplierAllocations,
    legacyPayments,
    commissionAccruals,
    commissionPayouts,
    collectionTargets,
    policyAccruals,
    policySettlements,
    policyClaims,
    priceChanges,
    protectionClaims,
    deviceClaims,
    whatsappQueue,
    consignmentLinesRaw,
    consignmentSales,
    consignmentDeposits,
    srLiabilities,
    profiles,
  ] = await Promise.all([
    page<DealerRaw["retailers"][number]>(
      admin.from("retailers").select("id,shop_name").order("shop_name"),
    ),
    page<DealerRaw["assignments"][number]>(
      admin
        .from("retailer_sr_assignments")
        .select("id,retailer_id,sr_user_id,brand,opening_due")
        .order("created_at"),
    ),
    page<DealerRaw["ledger"][number]>(
      admin
        .from("retailer_ledger")
        .select("assignment_id,debit,credit,entry_date")
        .lte("entry_date", date)
        .order("entry_date"),
    ),
    page<DealerRaw["creditSales"][number]>(
      admin
        .from("sales")
        .select("id,assignment_id,retailer_id,total,status,due_date,created_at,returned_at")
        .eq("sale_type", "retailer_credit")
        .order("created_at"),
    ),
    page<DealerRaw["collections"][number]>(
      admin
        .from("retailer_collections")
        .select("id,assignment_id,sr_user_id,amount,status,cheque_status,collected_on")
        .lte("collected_on", date)
        .order("collected_on"),
    ),
    page<DealerRaw["collectionAllocations"][number]>(
      admin
        .from("retailer_collection_allocations")
        .select("collection_id,sale_id,allocation_type,amount")
        .order("collection_id"),
    ),
    page<DealerRaw["writeOffs"][number]>(
      admin
        .from("retailer_write_offs")
        .select("id,assignment_id,status,written_off_on,voided_on")
        .order("written_off_on"),
    ),
    page<DealerRaw["writeOffAllocations"][number]>(
      admin
        .from("retailer_write_off_allocations")
        .select("write_off_id,sale_id,allocation_type,amount")
        .order("write_off_id"),
    ),
    page<DealerRaw["suppliers"][number]>(
      admin.from("suppliers").select("id,name,opening_payable").order("name"),
    ),
    page<DealerRaw["purchases"][number]>(
      admin
        .from("purchases")
        .select("id,supplier_id,total,returned,due_date,created_at")
        .not("supplier_id", "is", null)
        .order("created_at"),
    ),
    page<DealerRaw["supplierEntries"][number]>(
      admin
        .from("supplier_account_entries")
        .select("id,supplier_id,kind,amount,status,entry_date")
        .lte("entry_date", date)
        .order("entry_date"),
    ),
    page<DealerRaw["supplierAllocations"][number]>(
      admin
        .from("supplier_entry_allocations")
        .select("entry_id,purchase_id,allocation_type,amount")
        .order("entry_id"),
    ),
    page<DealerRaw["legacyPayments"][number]>(
      admin
        .from("purchase_payments")
        .select("purchase_id,amount,supplier_entry_id,created_at")
        .order("created_at"),
    ),
    page<DealerRaw["commissionAccruals"][number]>(
      admin
        .from("sr_commission_accruals")
        .select("sr_user_id,amount,status,created_at")
        .order("created_at"),
    ),
    page<DealerRaw["commissionPayouts"][number]>(
      admin
        .from("sr_commission_payouts")
        .select("sr_user_id,amount,status,paid_on")
        .lte("paid_on", date)
        .order("paid_on"),
    ),
    page<DealerRaw["collectionTargets"][number]>(
      admin
        .from("sr_collection_targets")
        .select("sr_user_id,month,target_amount")
        .eq("month", `${date.slice(0, 7)}-01`)
        .order("month"),
    ),
    page<DealerRaw["policyAccruals"][number]>(
      admin
        .from("policy_accruals")
        .select(
          "id,brand,beneficiary,funder,sr_route,amount,status,sale_date,claim_id,cashback_given",
        )
        .lte("sale_date", date)
        .order("sale_date"),
    ),
    page<DealerRaw["policySettlements"][number]>(
      admin
        .from("policy_settlements")
        .select("accrual_id,claim_id,amount,kind,settled_on")
        .lte("settled_on", date)
        .order("settled_on"),
    ),
    page<DealerRaw["policyClaims"][number]>(
      admin
        .from("policy_claims")
        .select("id,brand,total_amount,approved_amount,status,due_date,submitted_on")
        .order("created_at"),
    ),
    page<NonNullable<DealerRaw["priceChanges"]>[number]>(
      admin
        .from("product_prices")
        .select("effective_from")
        .eq("effective_from", date)
        .order("effective_from"),
    ),
    page<NonNullable<DealerRaw["protectionClaims"]>[number]>(
      admin
        .from("price_protection_claims")
        .select("status,claim_amount,policy_accrual_id")
        .order("created_at"),
    ),
    page<NonNullable<DealerRaw["deviceClaims"]>[number]>(
      admin
        .from("device_claims")
        .select("status,received_on,expected_return_date,closed_on")
        .order("received_on"),
    ),
    // 0122 WhatsApp queue counts; failure-isolated below by
    // the safe wrapper, and empty before migration 0122.
    page<NonNullable<DealerRaw["whatsappQueue"]>[number]>(
      admin.from("whatsapp_queue").select("status,created_at").order("created_at"),
    ).catch(() => []),
    // 0127 SR consignment complete account; failure-isolated,
    // empty before migration 0127. Brand-shop files never get
    // the dealer section, so this never reaches them.
    page<Record<string, unknown>>(
      admin
        .from("sr_consignment_lines")
        .select(
          "sr_user_id,qty_issued,qty_sold,qty_returned,qty_shortage,qty_damaged,unit_price,sold_value,status,created_at",
        )
        .order("created_at"),
    ).catch(() => []),
    page<NonNullable<DealerRaw["consignmentSales"]>[number]>(
      admin
        .from("sr_consignment_sales")
        .select("total,discount,received_now,status,created_at")
        .order("created_at"),
    ).catch(() => []),
    page<NonNullable<DealerRaw["consignmentDeposits"]>[number]>(
      admin
        .from("sr_consignment_deposits")
        .select("amount,method,status,deposited_on")
        .order("created_at"),
    ).catch(() => []),
    page<NonNullable<DealerRaw["srLiabilities"]>[number]>(
      admin.from("sr_liabilities").select("qty,amount,status").order("created_at"),
    ).catch(() => []),
    page<{ id: string; full_name: string | null }>(
      admin.from("profiles").select("id,full_name").order("full_name"),
    ),
  ]);

  const names = new Map(profiles.map((p) => [p.id, p.full_name?.trim() || "SR"]));
  return shapeDealerNightlySection({
    date,
    retailers,
    assignments,
    ledger,
    creditSales,
    collections,
    collectionAllocations,
    writeOffs,
    writeOffAllocations,
    suppliers,
    purchases,
    supplierEntries,
    supplierAllocations,
    legacyPayments,
    commissionAccruals,
    commissionPayouts,
    collectionTargets,
    policyAccruals,
    policySettlements,
    policyClaims,
    priceChanges,
    protectionClaims,
    deviceClaims,
    whatsappQueue,
    consignmentLines: consignmentLinesRaw.map((l) => ({
      ...l,
      issued_on: l["created_at"] ? dhakaDate(new Date(String(l["created_at"]))) : "",
    })) as unknown as NonNullable<DealerRaw["consignmentLines"]>,
    consignmentSales,
    consignmentDeposits,
    srLiabilities,
    srName: (id) => names.get(id) ?? "SR",
  });
}

/**
 * Failure-isolated fetch for nightly generation: returns the section
 * or an error message to stamp on the files. Never throws.
 */
export async function fetchDealerNightlySectionSafe(
  admin: Admin,
  date: string,
): Promise<{ section: DealerNightlySection | null; error: string | null }> {
  try {
    return { section: await fetchDealerNightlySection(admin, date), error: null };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[nightly-dealer] section failed", { date, error: message });
    return { section: null, error: message };
  }
}
