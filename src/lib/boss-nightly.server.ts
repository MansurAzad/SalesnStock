/**
 * Boss nightly summary — server side.
 *
 * Runs from the Vercel Cron route `src/routes/api/boss-nightly.ts`:
 * builds one `BranchDailySummary` per active branch for a Dhaka calendar
 * day, renders it to SVG with the pure renderer in `boss-nightly.ts`, and
 * delivers it through the channels the boss enabled in Settings.
 *
 * Delivery notes (see docs/boss-nightly.md for the full story):
 *  - Telegram: the SVG is sent as a document via `sendDocument` — the
 *    server has no canvas, so a true PNG cannot be rasterised here without
 *    a native dependency (sharp / resvg). The SVG opens as an image on the
 *    phone and can be saved to the gallery; the in-app download button is
 *    the one that produces a real PNG.
 *  - Email: Resend, the same provider + env vars as the due-reminder
 *    worker (`RESEND_API_KEY`, `REMINDER_EMAIL_FROM`). The summary is an
 *    HTML table in the body with the SVG attached.
 *  - Secrets come from env vars only. The bot token is `TELEGRAM_BOT_TOKEN`
 *    (already used by due reminders); the chat id, email address, toggles
 *    and time come from `app_settings` — never the token, because that
 *    table is readable by every signed-in user.
 */
import { Buffer } from "node:buffer";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import {
  branchDailySummaryText,
  formatBdt,
  nightlyFileName,
  renderBranchDailySummarySvg,
  telegramCaption,
  type BranchDailySummary,
  type NightlySettings,
} from "@/lib/boss-nightly";

type AdminClient = SupabaseClient<Database>;

export type NightlyDeliveryResult =
  | { success: true; providerMessageId: string | null }
  | { success: false; retryable: boolean; errorCode: string };

function providerFailure(provider: string, status: number): NightlyDeliveryResult {
  return {
    success: false,
    retryable: status === 429 || status >= 500,
    errorCode: `${provider}_http_${status}`,
  };
}

/**
 * Build the daily summary for every active branch. Definitions match the
 * daily screens (Worker 1) and the Insights facts: completed sales only
 * (status != 'returned'), cash collected = sum of `paid`, partner
 * receivable = sum of `total - paid` on installment sales, expenses =
 * approved only (pending / rejected never reach the cash book), profit =
 * sale price minus purchase cost over the day's sold items, stock = current
 * in_stock rows. Reconcile with Worker 1's aggregates if they ever differ —
 * this is the nightly job's own copy so it can run without the UI.
 */
export async function fetchBranchDailySummaries(
  admin: AdminClient,
  day: string,
): Promise<BranchDailySummary[]> {
  const { data: branches, error: branchesError } = await admin
    .from("branches")
    .select("id,name,brand,is_dealer_house")
    .eq("active", true)
    .order("name");
  if (branchesError) throw new Error(`Could not load branches: ${branchesError.message}`);

  const startIso = dhakaDayStartIso(day);
  const endIso = dhakaDayEndIso(day);

  const summaries: BranchDailySummary[] = [];
  for (const branch of branches ?? []) {
    const { data: sales, error: salesError } = await admin
      .from("sales")
      .select("id,total,paid,sale_type")
      .eq("branch_id", branch.id)
      .neq("status", "returned")
      .gte("created_at", startIso)
      .lte("created_at", endIso);
    if (salesError) throw new Error(`Could not load sales: ${salesError.message}`);

    const saleIds = (sales ?? []).map((s) => s.id);
    let profit = 0;
    if (saleIds.length > 0) {
      const { data: items, error: itemsError } = await admin
        .from("sale_items")
        .select("price,inventory_items(purchase_price)")
        .in("sale_id", saleIds);
      if (itemsError) throw new Error(`Could not load sale items: ${itemsError.message}`);
      for (const item of items ?? []) {
        const cost = Number(item.inventory_items?.purchase_price ?? 0);
        profit += Number(item.price) - cost;
      }
    }

    const { data: expenses, error: expensesError } = await admin
      .from("expenses")
      .select("amount,status")
      .eq("branch_id", branch.id)
      .eq("expense_date", day);
    if (expensesError) throw new Error(`Could not load expenses: ${expensesError.message}`);

    const { data: stock, error: stockError } = await admin
      .from("inventory_items")
      .select("purchase_price")
      .eq("branch_id", branch.id)
      .eq("status", "in_stock");
    if (stockError) throw new Error(`Could not load stock: ${stockError.message}`);

    const daySales = sales ?? [];
    summaries.push({
      branchId: branch.id,
      branchName: branch.name,
      brand: branch.brand,
      isDealerHouse: branch.is_dealer_house ?? false,
      date: day,
      salesCount: daySales.length,
      totalSales: daySales.reduce((sum, s) => sum + Number(s.total), 0),
      cashCollected: daySales.reduce((sum, s) => sum + Number(s.paid), 0),
      partnerReceivable: daySales
        .filter((s) => s.sale_type === "installment")
        .reduce((sum, s) => sum + (Number(s.total) - Number(s.paid)), 0),
      expenses: (expenses ?? [])
        .filter((e) => e.status !== "pending" && e.status !== "rejected")
        .reduce((sum, e) => sum + Number(e.amount), 0),
      profit,
      inStockCount: (stock ?? []).length,
      inStockValue: (stock ?? []).reduce((sum, i) => sum + Number(i.purchase_price), 0),
    });
  }
  return summaries;
}

async function postJson(
  provider: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<NightlyDeliveryResult> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return providerFailure(provider, response.status);
    const result = (await response.json().catch(() => null)) as {
      ok?: boolean;
      error_code?: number;
      result?: { message_id?: number };
      id?: string;
    } | null;
    if (result?.ok === false) return providerFailure(provider, result.error_code ?? 400);
    const providerMessageId = result?.result?.message_id ?? result?.id;
    return {
      success: true,
      providerMessageId: providerMessageId === undefined ? null : String(providerMessageId),
    };
  } catch {
    return { success: false, retryable: true, errorCode: `${provider}_network_error` };
  }
}

/**
 * Send one branch summary to Telegram as a document (SVG file + caption).
 * The bot token comes from `TELEGRAM_BOT_TOKEN`; the chat id from settings.
 */
export async function sendNightlyTelegram(
  summary: BranchDailySummary,
  opts: { token: string | undefined; chatId: string | null },
): Promise<NightlyDeliveryResult> {
  if (!opts.token) {
    return { success: false, retryable: false, errorCode: "telegram_not_configured" };
  }
  if (!opts.chatId) {
    return { success: false, retryable: false, errorCode: "telegram_no_chat_id" };
  }
  const svg = renderBranchDailySummarySvg(summary);
  const form = new FormData();
  form.append("chat_id", opts.chatId);
  form.append("caption", telegramCaption(summary));
  form.append(
    "document",
    new Blob([svg], { type: "image/svg+xml" }),
    nightlyFileName(summary, "svg"),
  );
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${encodeURIComponent(opts.token)}/sendDocument`,
      { method: "POST", body: form, signal: AbortSignal.timeout(15_000) },
    );
    if (!response.ok) return providerFailure("telegram", response.status);
    const result = (await response.json().catch(() => null)) as {
      ok?: boolean;
      error_code?: number;
      result?: { message_id?: number };
    } | null;
    if (result?.ok === false) return providerFailure("telegram", result.error_code ?? 400);
    const providerMessageId = result?.result?.message_id;
    return {
      success: true,
      providerMessageId: providerMessageId === undefined ? null : String(providerMessageId),
    };
  } catch {
    return { success: false, retryable: true, errorCode: "telegram_network_error" };
  }
}

function nightlyEmailHtml(summary: BranchDailySummary): string {
  const rows: [string, string][] = [
    ["Sales today", String(summary.salesCount)],
    ["Total sales", formatBdt(summary.totalSales)],
    ["Cash / down payment collected", formatBdt(summary.cashCollected)],
    ["Partner owes us", formatBdt(summary.partnerReceivable)],
    ["Expenses", formatBdt(summary.expenses)],
    ["Profit today", formatBdt(summary.profit)],
    ["In stock", `${summary.inStockCount} pcs`],
    ["Stock value (cost)", formatBdt(summary.inStockValue)],
  ];
  const body = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#475569;">${label}</td>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#111827;">${value}</td></tr>`,
    )
    .join("");
  return (
    `<h2 style="font-family:system-ui,sans-serif;color:#14532d;">Daily summary — ${summary.branchName} (${summary.date})</h2>` +
    `<table style="border-collapse:collapse;font-family:system-ui,sans-serif;font-size:15px;">${body}</table>` +
    `<p style="font-family:system-ui,sans-serif;color:#94a3b8;font-size:13px;">The full summary image is attached as an SVG file. Figures cover up to the send time; sales after that appear in the next nightly summary.</p>`
  );
}

/**
 * Send one branch summary by email via Resend (same provider + env vars as
 * the due-reminder worker). The SVG image is attached; the figures are also
 * in the body as an HTML table.
 */
export async function sendNightlyEmail(
  summary: BranchDailySummary,
  opts: { apiKey: string | undefined; from: string | undefined; to: string | null },
): Promise<NightlyDeliveryResult> {
  if (!opts.apiKey || !opts.from) {
    return { success: false, retryable: false, errorCode: "email_not_configured" };
  }
  if (!opts.to) {
    return { success: false, retryable: false, errorCode: "email_no_recipient" };
  }
  const svg = renderBranchDailySummarySvg(summary);
  return postJson(
    "resend",
    "https://api.resend.com/emails",
    { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
    {
      from: opts.from,
      to: [opts.to],
      subject: `Daily summary — ${summary.branchName} (${summary.date})`,
      text: branchDailySummaryText(summary),
      html: nightlyEmailHtml(summary),
      attachments: [
        {
          filename: nightlyFileName(summary, "svg"),
          content: Buffer.from(svg, "utf8").toString("base64"),
          type: "image/svg+xml",
        },
      ],
    },
  );
}

export type NightlyBranchDelivery = {
  branchId: string;
  branchName: string;
  telegram: NightlyDeliveryResult | "disabled";
  email: NightlyDeliveryResult | "disabled";
};

/** Deliver one branch summary through every channel the settings enable. */
export async function deliverNightlyBranch(
  summary: BranchDailySummary,
  settings: NightlySettings,
): Promise<NightlyBranchDelivery> {
  const telegram =
    settings.telegramEnabled && settings.telegramChatId
      ? await sendNightlyTelegram(summary, {
          token: process.env["TELEGRAM_BOT_TOKEN"],
          chatId: settings.telegramChatId,
        })
      : "disabled";
  const email =
    settings.emailEnabled && settings.email
      ? await sendNightlyEmail(summary, {
          apiKey: process.env["RESEND_API_KEY"],
          from: process.env["REMINDER_EMAIL_FROM"],
          to: settings.email,
        })
      : "disabled";
  return { branchId: summary.branchId, branchName: summary.branchName, telegram, email };
}
