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
import {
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

async function fetchBranchReport(
  admin: Admin,
  branch: { id: string; name: string; brand: string | null; is_dealer_house: boolean | null },
  date: string,
  partnerName: (id: string) => string,
): Promise<BranchNightlyReport> {
  const startIso = dhakaDayStartIso(date);
  const endIso = dhakaDayEndIso(date);
  const [sales, expenses, cases, stock, dues] = await Promise.all([
    fetchAllPages(
      admin
        .from("sales")
        .select(
          "id,invoice_no,created_at,branch_id,sale_type,payment_method,status,subtotal,discount,total,paid,customers(name,phone),sale_items(price,inventory_items(products(brand,model,variant)))",
        )
        .eq("branch_id", branch.id)
        .gte("created_at", startIso)
        .lte("created_at", endIso)
        .order("created_at", { ascending: true }),
    ),
    fetchAllPages(
      admin
        .from("expenses")
        .select("id,expense_date,category,amount,method,status,note,voucher_no,bill_no")
        .eq("branch_id", branch.id)
        .eq("expense_date", date)
        .order("amount", { ascending: false }),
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
    ),
    admin.rpc("nightly_stock_on_hand", { _branch: branch.id }),
    admin.rpc("nightly_customer_dues", { _branch: branch.id }),
  ]);
  if (stock.error) throw new Error(`stock: ${stock.error.message}`);
  if (dues.error) throw new Error(`dues: ${dues.error.message}`);
  return shapeBranchReport({
    branch,
    date,
    sales: sales as unknown as RawSaleRow[],
    stock: (stock.data ?? []) as unknown as RawStockRow[],
    expenses: expenses as unknown as RawExpenseRow[],
    customerDues: (dues.data ?? []) as unknown as RawCustomerDueRow[],
    financeCases: cases as unknown as RawFinanceCaseRow[],
    partnerName,
  });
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
  // Upsert against the partial unique indexes (branch vs combined).
  const row = {
    period_type: input.periodType ?? "daily",
    report_date: input.date,
    branch_id: input.branchId,
    kind: input.kind,
    storage_path: path,
    size_bytes: input.bytes.length,
    created_at: new Date().toISOString(),
  };
  const { error } = await admin.from("nightly_reports").upsert(row, {
    onConflict: input.branchId
      ? "period_type,report_date,branch_id,kind"
      : "period_type,report_date,kind",
  });
  if (error) throw new Error(`metadata ${input.kind}: ${error.message}`);
}

async function branchFiles(
  b: BranchNightlyReport,
): Promise<{ kind: NightlyReportKind; bytes: Uint8Array }[]> {
  const { renderBranchPdf, renderBranchImage } = await loadRender();
  const files: { kind: NightlyReportKind; bytes: Uint8Array }[] = [
    { kind: "pdf", bytes: await renderBranchPdf(b) },
  ];
  for (const category of REPORT_CATEGORIES) {
    files.push({
      kind: kindForCategory(category, false),
      bytes: await renderBranchImage(b, category),
    });
  }
  return files;
}

async function combinedFiles(
  c: CombinedNightlyReport,
): Promise<{ kind: NightlyReportKind; bytes: Uint8Array }[]> {
  const { renderCombinedPdf, renderCombinedImage } = await loadRender();
  const files: { kind: NightlyReportKind; bytes: Uint8Array }[] = [
    { kind: "combined_pdf", bytes: await renderCombinedPdf(c) },
    { kind: "combined_image_summary", bytes: await renderCombinedImage(c, "summary") },
  ];
  for (const category of REPORT_CATEGORIES) {
    files.push({
      kind: kindForCategory(category, true),
      bytes: await renderCombinedImage(c, category),
    });
  }
  return files;
}

/** Manager user ids for a branch: branch_manager/dealer_admin pinned to it. */
async function managerIdsForBranch(admin: Admin, branchId: string): Promise<string[]> {
  const { data: profiles, error } = await admin
    .from("profiles")
    .select("id")
    .eq("branch_id", branchId);
  if (error) throw new Error(`profiles: ${error.message}`);
  const ids = (profiles ?? []).map((p: { id: string }) => p.id);
  if (ids.length === 0) return [];
  const { data: roles, error: rolesError } = await admin
    .from("user_roles")
    .select("user_id,role")
    .in("user_id", ids)
    .in("role", ["branch_manager", "dealer_admin"]);
  if (rolesError) throw new Error(`user_roles: ${rolesError.message}`);
  return [...new Set((roles ?? []).map((r: { user_id: string }) => r.user_id))];
}

async function pushBranchManagers(
  admin: Admin,
  b: BranchNightlyReport,
): Promise<{ sent: number; failed: number; configured: boolean }> {
  const { vapid } = vapidFromEnv();
  if (!vapid) return { sent: 0, failed: 0, configured: false };
  const managerIds = await managerIdsForBranch(admin, b.branchId);
  if (managerIds.length === 0) return { sent: 0, failed: 0, configured: true };
  const { data: subs, error } = await admin
    .from("push_subscriptions")
    .select("user_id,endpoint,p256dh,auth")
    .in("user_id", managerIds);
  if (error) throw new Error(`push_subscriptions: ${error.message}`);
  const payload = JSON.stringify(
    buildNightlyReportPushPayload({ branchId: b.branchId, branchName: b.branchName, date: b.date }),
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

  const partnerRows = await fetchAllPages(admin.from("finance_partners").select("id,name"));
  const partnerName = (id: string) =>
    (partnerRows as { id: string; name: string }[]).find((p) => p.id === id)?.name ?? "—";

  const result: NightlyRunResult = {
    date,
    branches: [],
    combinedFiles: 0,
    pushConfigured: vapidFromEnv().vapid !== null,
  };
  const reports: BranchNightlyReport[] = [];

  for (const branch of branches ?? []) {
    const entry: NightlyRunBranchResult = {
      branchId: branch.id,
      branchName: branch.name,
      files: 0,
      pushSent: 0,
      pushFailed: 0,
    };
    try {
      const report = await fetchBranchReport(admin, branch, date, partnerName);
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
    const combined = combineBranchReports(date, reports, missing);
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
): Promise<BranchMonthlyReport> {
  const { from, to } = monthRange(month);
  const startIso = dhakaDayStartIso(from);
  const endIso = dhakaDayEndIso(to);
  const [sales, purchases, expenses, transactions, opening, cases, stock, dues] = await Promise.all(
    [
      fetchAllPages(
        admin
          .from("sales")
          .select(
            "id,invoice_no,created_at,branch_id,sale_type,payment_method,status,subtotal,discount,total,paid,customers(name,phone),sale_items(price,inventory_items(products(brand,model,variant)))",
          )
          .eq("branch_id", branch.id)
          .gte("created_at", startIso)
          .lte("created_at", endIso)
          .order("created_at", { ascending: true }),
      ),
      fetchAllPages(
        admin
          .from("purchases")
          .select(
            "id,created_at,branch_id,supplier_invoice,total,paid,returned,suppliers(name,phone),purchase_items(cost,returned,inventory_items(products(brand,model,variant)))",
          )
          .eq("branch_id", branch.id)
          .gte("created_at", startIso)
          .lte("created_at", endIso)
          .order("created_at", { ascending: true }),
      ),
      fetchAllPages(
        admin
          .from("expenses")
          .select("id,expense_date,category,amount,method,status,note,voucher_no,bill_no")
          .eq("branch_id", branch.id)
          .gte("expense_date", from)
          .lte("expense_date", to)
          .order("expense_date", { ascending: true }),
      ),
      fetchAllPages(
        admin
          .from("transactions")
          .select("kind,amount,method,category")
          .eq("branch_id", branch.id)
          .gte("created_at", startIso)
          .lte("created_at", endIso),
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
      ),
      admin.rpc("nightly_stock_on_hand", { _branch: branch.id }),
      admin.rpc("nightly_customer_dues", { _branch: branch.id }),
    ],
  );
  if (opening.error) throw new Error(`opening cash: ${opening.error.message}`);
  if (stock.error) throw new Error(`stock: ${stock.error.message}`);
  if (dues.error) throw new Error(`dues: ${dues.error.message}`);
  return shapeBranchMonthlyReport({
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
    openingCash: Number(
      (opening.data?.[0] as { opening_cash?: number } | undefined)?.opening_cash ?? 0,
    ),
    stock: (stock.data ?? []) as unknown as RawStockRow[],
    customerDues: (dues.data ?? []) as unknown as RawCustomerDueRow[],
    financeCases: cases as unknown as RawFinanceCaseRow[],
    partnerName,
  });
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
  const partnerRows = await fetchAllPages(admin.from("finance_partners").select("id,name"));
  const partnerName = (id: string) =>
    (partnerRows as { id: string; name: string }[]).find((p) => p.id === id)?.name ?? "—";

  const result: MonthlyRunResult = {
    month,
    branches: [],
    combinedFiles: 0,
    superAdminPushSent: 0,
  };
  const reports: BranchMonthlyReport[] = [];
  for (const branch of branches ?? []) {
    const entry: NightlyRunBranchResult = {
      branchId: branch.id,
      branchName: branch.name,
      files: 0,
      pushSent: 0,
      pushFailed: 0,
    };
    try {
      const report = await fetchBranchMonthlyReport(admin, branch, month, partnerName);
      reports.push(report);
      await storeFile(admin, {
        date: to,
        branchId: branch.id,
        kind: "monthly_pdf",
        bytes: await (await loadRender()).renderBranchMonthlyPdf(report),
        periodType: "monthly",
      });
      entry.files = 1;
      const push = await pushToUsers(
        admin,
        await managerIdsForBranch(admin, branch.id),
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
    const combined = combineMonthlyReports(month, reports, missing);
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
