/**
 * Nightly 11pm branch reports — server generation.
 *
 * Called from POST/GET /api/nightly-reports/run (Vercel Cron
 * "0 17 * * *" = 23:00 Dhaka, or a Super Admin manual run). With
 * the service role it:
 *  1. loads every active branch,
 *  2. per branch fetches the day's sales + expenses and the current
 *     stock / customer dues / partner receivables (stock + dues via
 *     the service-role-only nightly_* RPC wrappers from migration
 *     0086 — the user-facing RPCs guard on auth.uid() and cannot
 *     run as service role; definitions are identical),
 *  3. renders 1 PDF + 4 PNGs per branch and the combined PDF + 5
 *     PNGs, uploads them to the private nightly-reports bucket at
 *     deterministic paths (same-date regeneration overwrites), and
 *     upserts nightly_reports rows,
 *  4. pushes "আজকের রিপোর্ট তৈরি" to each branch's managers
 *     (branch_manager / dealer_admin whose profiles.branch_id is
 *     that branch) reusing the chat push infrastructure.
 *
 * A branch that fails does not stop the others; the result reports
 * per-branch success/failure so the cron response is honest.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import { fetchAllPages } from "@/lib/paginated-query";
import type {
  RawCustomerDueRow,
  RawFinanceCaseRow,
  RawPurchaseRow,
  RawSaleRow,
  RawStockRow,
} from "@/lib/owner-reports";
import { dealerSectionForVariant, type DealerNightlySection } from "@/lib/nightly-dealer";
import { fetchDealerNightlySectionSafe } from "@/lib/nightly-dealer.server";
import {
  branchReportKinds,
  buildMonthlyReportPushPayload,
  buildNightlyReportPushPayload,
  combineBranchReports,
  combineMonthlyReports,
  isLastDayOfMonth,
  monthRange,
  kindForCategory,
  NIGHTLY_REPORTS_BUCKET,
  nightlyReportContentType,
  nightlyReportStoragePath,
  REPORT_CATEGORIES,
  shapeBranchMonthlyReport,
  shapeBranchReport,
  type BranchMonthlyReport,
  type BranchNightlyReport,
  type CombinedNightlyReport,
  type NightlyReportKind,
  type RawExpenseRow,
} from "@/lib/nightly-reports";
// Rendering (pdf-lib/fontkit/sharp/base64 fonts) is loaded lazily
// inside generation only, so the SSR entry for normal pages never
// pulls the heavy report deps into its module graph.
const loadRender = () => import("@/lib/nightly-reports-render.server");
import {
  sendToSubscriptions,
  vapidFromEnv,
  type StoredSubscription,
} from "@/lib/push-server.server";

type Admin = SupabaseClient;

export type NightlyRunBranchResult = {
  branchId: string;
  branchName: string;
  files: number;
  pushSent: number;
  pushFailed: number;
  error?: string;
};

export type NightlyRunResult = {
  date: string;
  branches: NightlyRunBranchResult[];
  combinedFiles: number;
  combinedError?: string;
  pushConfigured: boolean;
  /** Present when the run also generated monthly reports. */
  monthly?: MonthlyRunResult;
};

export type MonthlyRunResult = {
  month: string;
  branches: NightlyRunBranchResult[];
  combinedFiles: number;
  combinedError?: string;
  superAdminPushSent: number;
};

type DealerFetch = { section: DealerNightlySection | null; error: string | null };

async function fetchWriteoffs(admin: Admin, branchId: string) {
  const { data } = await (
    admin as unknown as {
      rpc: (
        n: string,
        a: Record<string, unknown>,
      ) => Promise<{
        data: { sale_id: string; written_off: number | string }[] | null;
      }>;
    }
  ).rpc("customer_credit_writeoffs", { _branch: branchId });
  return new Map((data ?? []).map((r) => [r.sale_id, Number(r.written_off ?? 0)]));
}

async function fetchBranchReport(
  admin: Admin,
  branch: { id: string; name: string; brand: string | null; is_dealer_house: boolean | null },
  date: string,
  partnerName: (id: string) => string,
  dealer?: DealerFetch,
): Promise<BranchNightlyReport> {
  const startIso = dhakaDayStartIso(date);
  const endIso = dhakaDayEndIso(date);
  const [sales, expenses, cases, stock, dues, managerDues, writeoffsBySale] = await Promise.all([
    fetchAllPages(
      admin
        .from("sales")
        .select(
          "id,invoice_no,created_at,branch_id,sale_type,payment_method,status,subtotal,discount,total,paid,customers(name,phone),retailers(shop_name,owner_name,phone),sale_items(price,qty,product_id,products(brand,model,variant),inventory_items(products(brand,model,variant)))",
        )
        .eq("branch_id", branch.id)
        .gte("created_at", startIso)
        .lte("created_at", endIso)
        .order("created_at", { ascending: true }),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      admin
        .from("expenses")
        .select("id,expense_date,category,amount,method,status,note,voucher_no,bill_no")
        .eq("branch_id", branch.id)
        .eq("expense_date", date)
        .order("amount", { ascending: false }),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      admin
        .from("finance_cases")
        .select(
          "id,created_at,branch_id,partner_id,sale_id,customer_name,customer_phone,amount,status,sales(invoice_no,total,paid,status)",
        )
        .eq("branch_id", branch.id)
        .eq("status", "pending")
        .order("created_at", { ascending: true }),
      1000,
      { tiebreaker: "id" },
    ),
    admin.rpc("nightly_stock_on_hand", { _branch: branch.id }),
    // Combined (owner) dues include বাকি; manager branch files use
    // the legacy dues below and never show customer credit.
    admin.rpc("nightly_customer_dues_v2" as never, { _branch: branch.id } as never),
    admin.rpc("nightly_customer_dues", { _branch: branch.id }),
    fetchWriteoffs(admin, branch.id),
  ]);
  if (stock.error) throw new Error(`stock: ${stock.error.message}`);
  if (dues.error) throw new Error(`dues: ${dues.error.message}`);
  if (managerDues.error) throw new Error(`manager dues: ${managerDues.error.message}`);
  const report = shapeBranchReport({
    branch,
    date,
    sales: sales as unknown as RawSaleRow[],
    stock: (stock.data ?? []) as unknown as RawStockRow[],
    expenses: expenses as unknown as RawExpenseRow[],
    customerDues: (dues.data ?? []) as unknown as RawCustomerDueRow[],
    managerCustomerDues: (managerDues.data ?? []) as unknown as RawCustomerDueRow[],
    financeCases: cases as unknown as RawFinanceCaseRow[],
    writeoffsBySale,
    partnerName,
  });
  // 0110: dealer section rides ONLY on the dealer house branch
  // report, SAFE variant (no policy) — brand shops get nothing, so a
  // brand-shop manager can never see dealer totals.
  if (branch.is_dealer_house && dealer) {
    report.dealer = dealer.section ? dealerSectionForVariant(dealer.section, "safe") : null;
    report.dealerError = dealer.error;
  }
  return report;
}

async function storeFile(
  admin: Admin,
  input: {
    date: string;
    branchId: string | null;
    kind: NightlyReportKind;
    bytes: Uint8Array;
    periodType?: "daily" | "monthly";
  },
): Promise<void> {
  const path = nightlyReportStoragePath(input);
  const { error: uploadError } = await admin.storage
    .from(NIGHTLY_REPORTS_BUCKET)
    .upload(path, input.bytes, {
      contentType: nightlyReportContentType(input.kind),
      upsert: true,
    });
  if (uploadError) throw new Error(`upload ${input.kind}: ${uploadError.message}`);
  // Manual upsert: 0086's unique indexes are PARTIAL (WHERE branch_id
  // IS [NOT] NULL) and PostgREST onConflict cannot name a partial
  // index predicate, so .upsert() failed EVERY metadata write with
  // "no unique or exclusion constraint matching" (live 2026-12-13:
  // files uploaded, zero rows, generation reported failed).
  const row = {
    period_type: input.periodType ?? "daily",
    report_date: input.date,
    branch_id: input.branchId,
    kind: input.kind,
    storage_path: path,
    size_bytes: input.bytes.length,
    created_at: new Date().toISOString(),
  };
  let q = admin
    .from("nightly_reports")
    .select("id")
    .eq("period_type", row.period_type)
    .eq("report_date", row.report_date)
    .eq("kind", row.kind);
  q = input.branchId ? q.eq("branch_id", input.branchId) : q.is("branch_id", null);
  const { data: existing, error: readError } = await q.maybeSingle();
  if (readError) throw new Error(`metadata ${input.kind}: ${readError.message}`);
  const { error } = existing
    ? await admin
        .from("nightly_reports")
        .update(row)
        .eq("id", (existing as { id: string }).id)
    : await admin.from("nightly_reports").insert(row);
  if (error) throw new Error(`metadata ${input.kind}: ${error.message}`);
}

async function branchFiles(
  input: BranchNightlyReport,
  onlyKinds?: readonly NightlyReportKind[],
): Promise<{ kind: NightlyReportKind; bytes: Uint8Array }[]> {
  // Manager branch files never show বাকি (customer credit).
  const b: BranchNightlyReport = input.managerCustomerDues
    ? {
        ...input,
        customerDues: input.managerCustomerDues,
        customerDueTotal: input.managerCustomerDueTotal ?? 0,
        customerCreditDueTotal: 0,
      }
    : input;
  const { renderBranchPdf, renderBranchImage, renderBranchDealerImage } = await loadRender();
  const wanted = (kind: NightlyReportKind) => !onlyKinds || onlyKinds.includes(kind);
  const files: { kind: NightlyReportKind; bytes: Uint8Array }[] = [];
  if (wanted("pdf")) files.push({ kind: "pdf", bytes: await renderBranchPdf(b) });
  for (const category of REPORT_CATEGORIES) {
    const kind = kindForCategory(category, false);
    if (wanted(kind)) files.push({ kind, bytes: await renderBranchImage(b, category) });
  }
  if (b.isDealerHouse && wanted("image_dealer")) {
    files.push({ kind: "image_dealer", bytes: await renderBranchDealerImage(b) });
  }
  return files;
}

async function combinedFiles(
  c: CombinedNightlyReport,
  onlyKinds?: readonly NightlyReportKind[],
): Promise<{ kind: NightlyReportKind; bytes: Uint8Array }[]> {
  const { renderCombinedPdf, renderCombinedImage, renderCombinedDealerImage } = await loadRender();
  const wanted = (kind: NightlyReportKind) => !onlyKinds || onlyKinds.includes(kind);
  const files: { kind: NightlyReportKind; bytes: Uint8Array }[] = [];
  if (wanted("combined_pdf"))
    files.push({ kind: "combined_pdf", bytes: await renderCombinedPdf(c) });
  if (wanted("combined_image_summary"))
    files.push({
      kind: "combined_image_summary",
      bytes: await renderCombinedImage(c, "summary"),
    });
  for (const category of REPORT_CATEGORIES) {
    const kind = kindForCategory(category, true);
    if (wanted(kind)) files.push({ kind, bytes: await renderCombinedImage(c, category) });
  }
  if (wanted("combined_image_dealer"))
    files.push({ kind: "combined_image_dealer", bytes: await renderCombinedDealerImage(c) });
  return files;
}

/**
 * Manager user ids for a branch: branch_manager/dealer_admin pinned
 * to it. 0110: the dealer house also pushes its dealer_manager(s)
 * (house-wide role, safe dealer section audience) even when their
 * profile is not pinned to the branch.
 */
async function managerIdsForBranch(
  admin: Admin,
  branchId: string,
  isDealerHouse = false,
): Promise<string[]> {
  const { data: profiles, error } = await admin
    .from("profiles")
    .select("id")
    .eq("branch_id", branchId);
  if (error) throw new Error(`profiles: ${error.message}`);
  const ids = (profiles ?? []).map((p: { id: string }) => p.id);
  const found = new Set<string>();
  if (ids.length > 0) {
    const { data: roles, error: rolesError } = await admin
      .from("user_roles")
      .select("user_id,role")
      .in("user_id", ids)
      .in("role", ["branch_manager", "dealer_admin"]);
    if (rolesError) throw new Error(`user_roles: ${rolesError.message}`);
    for (const r of (roles ?? []) as { user_id: string }[]) found.add(r.user_id);
  }
  if (isDealerHouse) {
    const { data: dealerManagers, error: dmError } = await admin
      .from("user_roles")
      .select("user_id")
      .eq("role", "dealer_manager");
    if (dmError) throw new Error(`user_roles: ${dmError.message}`);
    for (const r of (dealerManagers ?? []) as { user_id: string }[]) found.add(r.user_id);
  }
  return [...found];
}

async function pushBranchManagers(
  admin: Admin,
  b: BranchNightlyReport,
): Promise<{ sent: number; failed: number; configured: boolean }> {
  const { vapid } = vapidFromEnv();
  if (!vapid) return { sent: 0, failed: 0, configured: false };
  const managerIds = await managerIdsForBranch(admin, b.branchId, b.isDealerHouse);
  if (managerIds.length === 0) return { sent: 0, failed: 0, configured: true };
  const { data: subs, error } = await admin
    .from("push_subscriptions")
    .select("user_id,endpoint,p256dh,auth")
    .in("user_id", managerIds);
  if (error) throw new Error(`push_subscriptions: ${error.message}`);
  const payload = JSON.stringify(
    buildNightlyReportPushPayload({
      branchId: b.branchId,
      branchName: b.branchName,
      date: b.date,
      isDealerHouse: b.isDealerHouse,
    }),
  );
  const result = await sendToSubscriptions(
    admin,
    (subs ?? []) as StoredSubscription[],
    () => payload,
    vapid,
    { urgency: "normal", ttlSeconds: 12 * 3600 },
  );
  return { sent: result.sent, failed: result.failed, configured: true };
}

export async function runNightlyReports(admin: Admin, date: string): Promise<NightlyRunResult> {
  const { data: branches, error: branchesError } = await admin
    .from("branches")
    .select("id,name,brand,is_dealer_house")
    .eq("active", true)
    .order("name");
  if (branchesError) throw new Error(`branches: ${branchesError.message}`);

  const partnerRows = await fetchAllPages(admin.from("finance_partners").select("id,name"), 1000, {
    tiebreaker: "id",
  });
  const partnerName = (id: string) =>
    (partnerRows as { id: string; name: string }[]).find((p) => p.id === id)?.name ?? "—";

  const result: NightlyRunResult = {
    date,
    branches: [],
    combinedFiles: 0,
    pushConfigured: vapidFromEnv().vapid !== null,
  };
  const reports: BranchNightlyReport[] = [];
  // 0110: one dealer fetch per run (failure-isolated, stamped).
  const dealer = await fetchDealerNightlySectionSafe(admin, date);

  for (const branch of branches ?? []) {
    const entry: NightlyRunBranchResult = {
      branchId: branch.id,
      branchName: branch.name,
      files: 0,
      pushSent: 0,
      pushFailed: 0,
    };
    try {
      const report = await fetchBranchReport(admin, branch, date, partnerName, dealer);
      reports.push(report);
      for (const file of await branchFiles(report)) {
        await storeFile(admin, { date, branchId: branch.id, ...file });
        entry.files += 1;
      }
      const push = await pushBranchManagers(admin, report);
      entry.pushSent = push.sent;
      entry.pushFailed = push.failed;
    } catch (e) {
      entry.error = e instanceof Error ? e.message : String(e);
      console.error("[nightly-reports] branch failed", { branch: branch.name, error: entry.error });
    }
    result.branches.push(entry);
  }

  // Combined only from branches that loaded; if none did, say so.
  try {
    if (reports.length === 0) throw new Error("no branch reports could be built");
    const loadedIds = new Set(reports.map((r) => r.branchId));
    const missing = (branches ?? []).filter((b) => !loadedIds.has(b.id)).map((b) => b.name);
    const combined = combineBranchReports(date, reports, missing, dealer);
    for (const file of await combinedFiles(combined)) {
      await storeFile(admin, { date, branchId: null, ...file });
      result.combinedFiles += 1;
    }
  } catch (e) {
    result.combinedError = e instanceof Error ? e.message : String(e);
    console.error("[nightly-reports] combined failed", { error: result.combinedError });
  }

  // Last night of the month: monthly reports ride along.
  if (isLastDayOfMonth(date)) {
    try {
      result.monthly = await runMonthlyReports(admin, date.slice(0, 7));
    } catch (e) {
      result.monthly = {
        month: date.slice(0, 7),
        branches: [],
        combinedFiles: 0,
        combinedError: e instanceof Error ? e.message : String(e),
        superAdminPushSent: 0,
      };
      console.error("[nightly-reports] monthly failed", { error: result.monthly.combinedError });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Monthly reports
// ---------------------------------------------------------------------------

async function fetchBranchMonthlyReport(
  admin: Admin,
  branch: { id: string; name: string; brand: string | null; is_dealer_house: boolean | null },
  month: string,
  partnerName: (id: string) => string,
  dealer?: DealerFetch,
): Promise<BranchMonthlyReport> {
  const { from, to } = monthRange(month);
  const startIso = dhakaDayStartIso(from);
  const endIso = dhakaDayEndIso(to);
  const [
    sales,
    purchases,
    expenses,
    transactions,
    opening,
    cases,
    stock,
    dues,
    managerDues,
    writeoffsBySale,
  ] = await Promise.all([
    fetchAllPages(
      admin
        .from("sales")
        .select(
          "id,invoice_no,created_at,branch_id,sale_type,payment_method,status,subtotal,discount,total,paid,customers(name,phone),retailers(shop_name,owner_name,phone),sale_items(price,qty,product_id,products(brand,model,variant),inventory_items(products(brand,model,variant)))",
        )
        .eq("branch_id", branch.id)
        .gte("created_at", startIso)
        .lte("created_at", endIso)
        .order("created_at", { ascending: true }),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      admin
        .from("purchases")
        .select(
          "id,created_at,branch_id,supplier_invoice,total,paid,returned,suppliers(name,phone),purchase_items(cost,returned,qty,product_id,products(brand,model,variant),inventory_items(products(brand,model,variant)))",
        )
        .eq("branch_id", branch.id)
        .gte("created_at", startIso)
        .lte("created_at", endIso)
        .order("created_at", { ascending: true }),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      admin
        .from("expenses")
        .select("id,expense_date,category,amount,method,status,note,voucher_no,bill_no")
        .eq("branch_id", branch.id)
        .gte("expense_date", from)
        .lte("expense_date", to)
        .order("expense_date", { ascending: true }),
      1000,
      { tiebreaker: "id" },
    ),
    fetchAllPages(
      admin
        .from("transactions")
        .select("kind,amount,method,category")
        .eq("branch_id", branch.id)
        .gte("created_at", startIso)
        .lte("created_at", endIso),
      1000,
      { tiebreaker: "id" },
    ),
    admin
      .from("daily_cash_records")
      .select("day,opening_cash")
      .eq("branch_id", branch.id)
      .lte("day", from)
      .order("day", { ascending: false })
      .limit(1),
    fetchAllPages(
      admin
        .from("finance_cases")
        .select(
          "id,created_at,branch_id,partner_id,sale_id,customer_name,customer_phone,amount,status,sales(invoice_no,total,paid,status)",
        )
        .eq("branch_id", branch.id)
        .eq("status", "pending")
        .order("created_at", { ascending: true }),
      1000,
      { tiebreaker: "id" },
    ),
    admin.rpc("nightly_stock_on_hand", { _branch: branch.id }),
    admin.rpc("nightly_customer_dues_v2" as never, { _branch: branch.id } as never),
    admin.rpc("nightly_customer_dues", { _branch: branch.id }),
    fetchWriteoffs(admin, branch.id),
  ]);
  if (opening.error) throw new Error(`opening cash: ${opening.error.message}`);
  if (stock.error) throw new Error(`stock: ${stock.error.message}`);
  if (dues.error) throw new Error(`dues: ${dues.error.message}`);
  if (managerDues.error) throw new Error(`manager dues: ${managerDues.error.message}`);
  const report = shapeBranchMonthlyReport({
    branch,
    month,
    sales: sales as unknown as RawSaleRow[],
    purchases: purchases as unknown as RawPurchaseRow[],
    expenses: expenses as unknown as RawExpenseRow[],
    transactions: transactions as {
      kind: string;
      amount: number;
      method: string;
      category: string;
    }[],
    openingCash: await (async () => {
      const row = opening.data?.[0] as { day: string; opening_cash: number | string } | undefined;
      if (!row) return 0;
      if (row.day >= from) return Number(row.opening_cash);
      const gap = await fetchAllPages(
        admin
          .from("transactions")
          .select("kind,amount")
          .eq("branch_id", branch.id)
          .eq("method", "cash")
          .gte("created_at", dhakaDayStartIso(row.day))
          .lt("created_at", startIso),
        1000,
        { tiebreaker: "id" },
      );
      return (
        Number(row.opening_cash) +
        gap.reduce((a, t) => a + (t.kind === "income" ? Number(t.amount) : -Number(t.amount)), 0)
      );
    })(),
    stock: (stock.data ?? []) as unknown as RawStockRow[],
    customerDues: (dues.data ?? []) as unknown as RawCustomerDueRow[],
    managerCustomerDues: (managerDues.data ?? []) as unknown as RawCustomerDueRow[],
    financeCases: cases as unknown as RawFinanceCaseRow[],
    writeoffsBySale,
    partnerName,
  });
  if (branch.is_dealer_house && dealer) {
    report.dealer = dealer.section ? dealerSectionForVariant(dealer.section, "safe") : null;
    report.dealerError = dealer.error;
  }
  return report;
}

async function pushToUsers(
  admin: Admin,
  userIds: string[],
  payload: string,
): Promise<{ sent: number; failed: number }> {
  const { vapid } = vapidFromEnv();
  if (!vapid || userIds.length === 0) return { sent: 0, failed: 0 };
  const { data: subs, error } = await admin
    .from("push_subscriptions")
    .select("user_id,endpoint,p256dh,auth")
    .in("user_id", userIds);
  if (error) throw new Error(`push_subscriptions: ${error.message}`);
  const result = await sendToSubscriptions(
    admin,
    (subs ?? []) as StoredSubscription[],
    () => payload,
    vapid,
    { urgency: "normal", ttlSeconds: 3 * 24 * 3600 },
  );
  return { sent: result.sent, failed: result.failed };
}

export async function runMonthlyReports(admin: Admin, month: string): Promise<MonthlyRunResult> {
  const { to } = monthRange(month);
  const { data: branches, error: branchesError } = await admin
    .from("branches")
    .select("id,name,brand,is_dealer_house")
    .eq("active", true)
    .order("name");
  if (branchesError) throw new Error(`branches: ${branchesError.message}`);
  const partnerRows = await fetchAllPages(admin.from("finance_partners").select("id,name"), 1000, {
    tiebreaker: "id",
  });
  const partnerName = (id: string) =>
    (partnerRows as { id: string; name: string }[]).find((p) => p.id === id)?.name ?? "—";

  const result: MonthlyRunResult = {
    month,
    branches: [],
    combinedFiles: 0,
    superAdminPushSent: 0,
  };
  const reports: BranchMonthlyReport[] = [];
  // 0110: dealer position as of month end (same generator).
  const dealer = await fetchDealerNightlySectionSafe(admin, to);
  for (const branch of branches ?? []) {
    const entry: NightlyRunBranchResult = {
      branchId: branch.id,
      branchName: branch.name,
      files: 0,
      pushSent: 0,
      pushFailed: 0,
    };
    try {
      const report = await fetchBranchMonthlyReport(admin, branch, month, partnerName, dealer);
      reports.push(report);
      await storeFile(admin, {
        date: to,
        branchId: branch.id,
        kind: "monthly_pdf",
        bytes: await (
          await loadRender()
        ).renderBranchMonthlyPdf(
          report.managerCustomerDues
            ? {
                ...report,
                customerDues: report.managerCustomerDues,
                customerDueTotal: report.managerCustomerDueTotal ?? 0,
                customerCreditDueTotal: 0,
              }
            : report,
        ),
        periodType: "monthly",
      });
      entry.files = 1;
      const push = await pushToUsers(
        admin,
        await managerIdsForBranch(admin, branch.id, branch.is_dealer_house ?? false),
        JSON.stringify(
          buildMonthlyReportPushPayload({
            branchId: branch.id,
            branchName: branch.name,
            month,
          }),
        ),
      );
      entry.pushSent = push.sent;
      entry.pushFailed = push.failed;
    } catch (e) {
      entry.error = e instanceof Error ? e.message : String(e);
      console.error("[nightly-reports] monthly branch failed", {
        branch: branch.name,
        error: entry.error,
      });
    }
    result.branches.push(entry);
  }

  try {
    if (reports.length === 0) throw new Error("no branch monthly reports could be built");
    const loadedIds = new Set(reports.map((r) => r.branchId));
    const missing = (branches ?? []).filter((b) => !loadedIds.has(b.id)).map((b) => b.name);
    const combined = combineMonthlyReports(month, reports, missing, dealer);
    await storeFile(admin, {
      date: to,
      branchId: null,
      kind: "combined_monthly_pdf",
      bytes: await (await loadRender()).renderCombinedMonthlyPdf(combined),
      periodType: "monthly",
    });
    result.combinedFiles = 1;
    const { data: adminRoles, error: rolesError } = await admin
      .from("user_roles")
      .select("user_id")
      .eq("role", "super_admin");
    if (rolesError) throw new Error(`user_roles: ${rolesError.message}`);
    const push = await pushToUsers(
      admin,
      [...new Set((adminRoles ?? []).map((r: { user_id: string }) => r.user_id))],
      JSON.stringify(buildMonthlyReportPushPayload({ branchId: null, branchName: null, month })),
    );
    result.superAdminPushSent = push.sent;
  } catch (e) {
    result.combinedError = e instanceof Error ? e.message : String(e);
    console.error("[nightly-reports] combined monthly failed", { error: result.combinedError });
  }
  return result;
}

/** Branch file kinds that make one branch complete for a date. */
export const BRANCH_FILE_KINDS: NightlyReportKind[] = [
  "pdf",
  ...REPORT_CATEGORIES.map((c) => kindForCategory(c, false)),
];
export const COMBINED_FILE_KINDS: NightlyReportKind[] = [
  "combined_pdf",
  "combined_image_summary",
  ...REPORT_CATEGORIES.map((c) => kindForCategory(c, true)),
  "combined_image_dealer",
];

/** Kinds that make ONE branch complete (dealer house has the extra
 *  safe dealer image; brand shops never do). */
export function branchFileKinds(isDealerHouse: boolean): NightlyReportKind[] {
  return branchReportKinds(isDealerHouse);
}

export type NightlyChunkResult = {
  date: string;
  complete: boolean;
  doneBranches: number;
  totalBranches: number;
  combinedFiles: number;
  errors: string[];
};

/**
 * Resumable generation: at most `branchLimit` missing branches per
 * invocation (9 branches x 5 renders in one function risks the
 * Vercel time/memory budget). Progress is the nightly_reports rows
 * themselves, so a timed-out pass resumes where it stopped; the
 * combined set is built once every branch is complete. A failing
 * branch is reported with its real reason and retried next pass
 * without blocking the others.
 */
export async function runNightlyReportsChunk(
  admin: Admin,
  date: string,
  branchLimit = 3,
): Promise<NightlyChunkResult> {
  const { data: branches, error: branchesError } = await admin
    .from("branches")
    .select("id,name,brand,is_dealer_house")
    .eq("active", true)
    .order("name");
  if (branchesError) throw new Error(`branches: ${branchesError.message}`);
  const all = branches ?? [];
  const { data: rows, error: rowsError } = await admin
    .from("nightly_reports")
    .select("branch_id,kind")
    .eq("period_type", "daily")
    .eq("report_date", date);
  if (rowsError) throw new Error(`nightly_reports: ${rowsError.message}`);
  const kindsByBranch = new Map<string, Set<string>>();
  const combinedKinds = new Set<string>();
  for (const r of (rows ?? []) as { branch_id: string | null; kind: string }[]) {
    if (!r.branch_id) {
      combinedKinds.add(r.kind);
      continue;
    }
    if (!kindsByBranch.has(r.branch_id)) kindsByBranch.set(r.branch_id, new Set());
    kindsByBranch.get(r.branch_id)!.add(r.kind);
  }
  const isDone = (b: { id: string; is_dealer_house: boolean | null }) =>
    branchFileKinds(b.is_dealer_house ?? false).every((k) => kindsByBranch.get(b.id)?.has(k));
  const missing = all.filter((b) => !isDone(b));
  const errors: string[] = [];
  let generated = 0;
  if (missing.length > 0) {
    const partnerRows = await fetchAllPages(
      admin.from("finance_partners").select("id,name"),
      1000,
      { tiebreaker: "id" },
    );
    const partnerName = (id: string) =>
      (partnerRows as { id: string; name: string }[]).find((p) => p.id === id)?.name ?? "—";
    const dealer = await fetchDealerNightlySectionSafe(admin, date);
    for (const branch of missing.slice(0, branchLimit)) {
      try {
        const report = await fetchBranchReport(admin, branch, date, partnerName, dealer);
        // Only the missing kinds: a date generated before 0110 needs
        // just the dealer image, and regenerating the rest would
        // re-push managers for files they already received.
        const existing = kindsByBranch.get(branch.id) ?? new Set<string>();
        const missingKinds = branchFileKinds(branch.is_dealer_house ?? false).filter(
          (k) => !existing.has(k),
        );
        for (const file of await branchFiles(report, missingKinds)) {
          await storeFile(admin, { date, branchId: branch.id, ...file });
        }
        // Push only on first completion: if the pre-0110 kinds were
        // already complete, managers were already notified.
        if (!BRANCH_FILE_KINDS.every((k) => existing.has(k))) {
          await pushBranchManagers(admin, report);
        }
        generated += 1;
      } catch (e) {
        errors.push(`${branch.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const doneBranches = all.length - missing.length + generated;
    return {
      date,
      complete: false,
      doneBranches,
      totalBranches: all.length,
      combinedFiles: 0,
      errors,
    };
  }
  if (COMBINED_FILE_KINDS.every((k) => combinedKinds.has(k))) {
    return {
      date,
      complete: true,
      doneBranches: all.length,
      totalBranches: all.length,
      combinedFiles: COMBINED_FILE_KINDS.length,
      errors,
    };
  }
  const partnerRows = await fetchAllPages(admin.from("finance_partners").select("id,name"), 1000, {
    tiebreaker: "id",
  });
  const partnerName = (id: string) =>
    (partnerRows as { id: string; name: string }[]).find((p) => p.id === id)?.name ?? "—";
  const dealer = await fetchDealerNightlySectionSafe(admin, date);
  const reports: BranchNightlyReport[] = [];
  for (const branch of all) {
    try {
      reports.push(await fetchBranchReport(admin, branch, date, partnerName, dealer));
    } catch (e) {
      errors.push(`${branch.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (reports.length === 0) throw new Error(errors[0] ?? "no branch reports could be built");
  const loadedIds = new Set(reports.map((r) => r.branchId));
  const combined = combineBranchReports(
    date,
    reports,
    all.filter((b) => !loadedIds.has(b.id)).map((b) => b.name),
    dealer,
  );
  // Only missing combined kinds (pre-0110 dates need just the
  // dealer image; the rest already exist and stay untouched).
  const missingCombined = COMBINED_FILE_KINDS.filter((k) => !combinedKinds.has(k));
  let combinedCount = COMBINED_FILE_KINDS.length - missingCombined.length;
  for (const file of await combinedFiles(combined, missingCombined)) {
    await storeFile(admin, { date, branchId: null, ...file });
    combinedCount += 1;
  }
  return {
    date,
    complete: true,
    doneBranches: all.length,
    totalBranches: all.length,
    combinedFiles: combinedCount,
    errors,
  };
}
