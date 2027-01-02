/**
 * Boss nightly summary — server side.
 *
 * Runs from the Vercel Cron route `src/routes/api/boss-nightly.ts`:
 * builds one `BranchDailySummary` per active branch for a Dhaka calendar
 * day, renders it to SVG with the pure renderer in `boss-nightly.ts`, and
 * delivers it through the channels the boss enabled in Settings.
 *
 * Delivery notes (see docs/boss-nightly.md for the full story):
 *  - Telegram: a real PNG photo (sendPhoto, caption = text summary)
 *    followed by a one-page PDF document (sendDocument). The old SVG
 *    document showed blank on Telegram Android (no SVG preview), so
 *    PNG/PDF are rendered server-side via the lazy-loaded
 *    boss-nightly-render.server.ts (sharp + pdf-lib); if rendering
 *    fails the SVG document is sent as before so a summary always
 *    arrives.
 *  - Email: Resend, the same provider + env vars as the due-reminder
 *    worker (`RESEND_API_KEY`, `REMINDER_EMAIL_FROM`). The summary is an
 *    HTML table in the body with the PNG + PDF attached (SVG fallback).
 *  - Secrets come from env vars only. The bot token is `TELEGRAM_BOT_TOKEN`
 *    (already used by due reminders); the chat id, email address, toggles
 *    and time come from `app_settings` — never the token, because that
 *    table is readable by every signed-in user.
 */
import { Buffer } from "node:buffer";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";
import { fetchAllPages, untypedFrom } from "@/lib/paginated-query";
import { fetchDealerNightlySectionSafe } from "@/lib/nightly-dealer.server";
import { isZeroCostLine, lineCost, lineQty } from "@/lib/report-math";
import {
  branchDailySummaryText,
  summaryRows,
  nightlyFileName,
  renderBranchDailySummarySvg,
  telegramCaption,
  type BranchDailySummary,
  type NightlySettings,
} from "@/lib/boss-nightly";

type AdminClient = SupabaseClient<Database>;

export type NightlyDeliveryResult =
  | {
      success: true;
      providerMessageId: string | null;
      /**
       * Non-fatal problems the boss should still see (e.g. the PDF
       * could not be rendered or sent) — present only when non-empty,
       * so a clean send keeps the old result shape. Surfaced in the
       * Settings test result; never silently swallowed (2026-12-12:
       * the PDF failed on Vercel and nobody could see why).
       */
      warnings?: string[];
    }
  | { success: false; retryable: boolean; errorCode: string };

function providerFailure(provider: string, status: number): NightlyDeliveryResult {
  return {
    success: false,
    retryable: status === 429 || status >= 500,
    errorCode: `${provider}_http_${status}`,
  };
}

/**
 * Build the daily summary for every active branch. Definitions match
 * the daily screens exactly (C-H3):
 *  - sales = completed (non-returned) sales that Dhaka day;
 *  - cash collected = cash-book moneyIn (ALL income transactions that
 *    day, every method — sale payments, kisti, partner settlements,
 *    other income), not just Σ paid on today's sales;
 *  - partner receivable = pending finance_cases total (what partners
 *    still owe now), not Σ(total−paid) on installment sales;
 *  - expenses = cash-book expense transactions excluding HQ deposits;
 *  - profit = GROSS profit, sales total − COGS (before expenses),
 *    labelled as such everywhere it is shown;
 *  - stock = current in_stock rows, labelled "at generation".
 * Every fetch is paginated (fetchAllPages) — a branch with >1000
 * stock rows or sales must not silently truncate.
 */
export async function fetchBranchDailySummaries(
  admin: AdminClient,
  day: string,
): Promise<BranchDailySummary[]> {
  const branches = await fetchAllPages(
    admin.from("branches").select("id,name,brand,is_dealer_house").eq("active", true).order("name"),
    1000,
    { tiebreaker: "id" },
  );

  const startIso = dhakaDayStartIso(day);
  const endIso = dhakaDayEndIso(day);

  const summaries: BranchDailySummary[] = [];
  // 0110: Dealer House section for the dealer house summary only
  // (boss channel = full variant). Failure-isolated: a dealer fetch
  // error stamps a warning row, never blocks the nightly send.
  const hasDealerHouse = (branches ?? []).some((b) => b.is_dealer_house);
  const dealer = hasDealerHouse
    ? await fetchDealerNightlySectionSafe(admin as never, day)
    : { section: null, error: null };
  for (const branch of branches ?? []) {
    const sales = await fetchAllPages(
      admin
        .from("sales")
        .select("id,total,paid,sale_type")
        .eq("branch_id", branch.id)
        .neq("status", "returned")
        .gte("created_at", startIso)
        .lte("created_at", endIso),
      1000,
      { tiebreaker: "id" },
    );

    const saleIds = (sales ?? []).map((s) => s.id);
    let cogs = 0;
    let zeroCostUnits = 0;
    if (saleIds.length > 0) {
      const items = await fetchAllPages(
        admin
          .from("sale_items")
          .select("price,qty,unit_cost,item_id,inventory_items(id,purchase_price)")
          .in("sale_id", saleIds),
        1000,
        { tiebreaker: "id" },
      );
      for (const item of items ?? []) {
        cogs += lineCost(item);
        if (isZeroCostLine(item)) zeroCostUnits += lineQty(item);
      }
    }

    const [transactions, cases, stock, qtyStock] = await Promise.all([
      fetchAllPages(
        admin
          .from("transactions")
          .select("kind,amount,category")
          .eq("branch_id", branch.id)
          .gte("created_at", startIso)
          .lte("created_at", endIso),
        1000,
        { tiebreaker: "id" },
      ),
      fetchAllPages(
        admin
          .from("finance_cases")
          .select("id,amount,status,sale_id")
          .eq("branch_id", branch.id)
          .eq("status", "pending"),
        1000,
        { tiebreaker: "id" },
      ),
      fetchAllPages(
        admin
          .from("inventory_items")
          .select("purchase_price")
          .eq("branch_id", branch.id)
          .eq("status", "in_stock"),
        1000,
        { tiebreaker: "id" },
      ),
      // Quantity/button/accessory stock incl. avg_cost (service role).
      fetchAllPages<{ qty_on_hand: number | string; avg_cost: number | string }>(
        untypedFrom(admin, "accessory_stock")
          .select("id,qty_on_hand,avg_cost")
          .eq("branch_id", branch.id) as never,
        1000,
        { tiebreaker: "id" },
      ),
    ]);

    const daySales = sales ?? [];
    const totalSales = daySales.reduce((sum, s) => sum + Number(s.total), 0);
    // 0106: partner receivable capped per sale at total - paid and
    // excluding returned sales (owner-reports C-M2 definition).
    const caseSaleIds = [
      ...new Set((cases ?? []).map((c) => c.sale_id).filter(Boolean)),
    ] as string[];
    const linkedSales =
      caseSaleIds.length > 0
        ? await fetchAllPages(
            admin.from("sales").select("id,total,paid,status").in("id", caseSaleIds),
            1000,
            { tiebreaker: "id" },
          )
        : [];
    const capLeft = new Map<string, number>();
    for (const s of linkedSales ?? []) {
      capLeft.set(
        s.id,
        s.status === "returned" ? 0 : Math.max(Number(s.total) - Number(s.paid), 0),
      );
    }
    let partnerReceivable = 0;
    for (const c of cases ?? []) {
      if (!c.sale_id) continue;
      const left = capLeft.get(c.sale_id) ?? 0;
      const take = Math.min(Math.max(Number(c.amount), 0), left);
      capLeft.set(c.sale_id, left - take);
      partnerReceivable += take;
    }
    const tx = transactions ?? [];
    summaries.push({
      branchId: branch.id,
      branchName: branch.name,
      brand: branch.brand,
      isDealerHouse: branch.is_dealer_house ?? false,
      date: day,
      salesCount: daySales.length,
      totalSales,
      cashCollected: tx
        .filter((t) => t.kind === "income")
        .reduce((sum, t) => sum + Number(t.amount), 0),
      partnerReceivable,
      expenses: tx
        .filter((t) => t.kind === "expense" && t.category !== "HQ deposit")
        .reduce((sum, t) => sum + Number(t.amount), 0),
      profit: totalSales - cogs,
      zeroCostUnits,
      inStockCount:
        (stock ?? []).length +
        (qtyStock ?? []).reduce((sum, i) => sum + Number(i.qty_on_hand ?? 0), 0),
      inStockValue:
        (stock ?? []).reduce((sum, i) => sum + Number(i.purchase_price), 0) +
        (qtyStock ?? []).reduce(
          (sum, i) => sum + Number(i.qty_on_hand ?? 0) * Number(i.avg_cost ?? 0),
          0,
        ),
      ...(branch.is_dealer_house ? { dealer: dealer.section, dealerError: dealer.error } : {}),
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

type RenderedFiles = {
  png: Uint8Array | null;
  pdf: Uint8Array | null;
  /** Human-readable render failures, for logs + delivery warnings. */
  errors: string[];
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Render PNG + PDF, each independently optional (null on failure).
 * Failures are logged and returned — a missing PDF must be visible
 * in the delivery result, not silently skipped.
 */
async function renderSummaryFiles(summary: BranchDailySummary): Promise<RenderedFiles> {
  const errors: string[] = [];
  let render: typeof import("@/lib/boss-nightly-render.server");
  try {
    render = await import("@/lib/boss-nightly-render.server");
  } catch (error) {
    const message = `summary render module failed to load: ${errorMessage(error)}`;
    console.error("Boss nightly render failed", { branch: summary.branchName, message });
    return { png: null, pdf: null, errors: [message] };
  }
  const attempt = async (
    kind: "PNG" | "PDF",
    fn: () => Promise<Uint8Array>,
  ): Promise<Uint8Array | null> => {
    try {
      return await fn();
    } catch (error) {
      const message = `${kind} render failed: ${errorMessage(error)}`;
      console.error("Boss nightly render failed", { branch: summary.branchName, message });
      errors.push(message);
      return null;
    }
  };
  const [png, pdf] = await Promise.all([
    attempt("PNG", () => render.renderBranchDailySummaryPng(summary)),
    attempt("PDF", () => render.renderBranchDailySummaryPdf(summary)),
  ]);
  return { png, pdf, errors };
}

function withWarnings(result: NightlyDeliveryResult, warnings: string[]): NightlyDeliveryResult {
  if (!result.success || warnings.length === 0) return result;
  return { ...result, warnings: [...(result.warnings ?? []), ...warnings] };
}

async function telegramPost(
  token: string,
  method: "sendPhoto" | "sendDocument",
  form: FormData,
): Promise<NightlyDeliveryResult> {
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${encodeURIComponent(token)}/${method}`,
      { method: "POST", body: form, signal: AbortSignal.timeout(30_000) },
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

/**
 * Send one branch summary to Telegram: PNG photo with the text caption
 * first, then the PDF document. Falls back to the old SVG document if
 * PNG rendering fails; a PDF failure never blocks the photo.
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
  const { png, pdf, errors } = await renderSummaryFiles(summary);
  const warnings = [...errors];

  let primary: NightlyDeliveryResult;
  if (png) {
    const form = new FormData();
    form.append("chat_id", opts.chatId);
    form.append("caption", telegramCaption(summary));
    form.append(
      "photo",
      new Blob([png as BlobPart], { type: "image/png" }),
      nightlyFileName(summary, "png"),
    );
    primary = await telegramPost(opts.token, "sendPhoto", form);
  } else {
    const form = new FormData();
    form.append("chat_id", opts.chatId);
    form.append("caption", telegramCaption(summary));
    form.append(
      "document",
      new Blob([renderBranchDailySummarySvg(summary)], { type: "image/svg+xml" }),
      nightlyFileName(summary, "svg"),
    );
    primary = await telegramPost(opts.token, "sendDocument", form);
  }
  if (!primary.success) return primary;

  if (pdf) {
    const form = new FormData();
    form.append("chat_id", opts.chatId);
    form.append("caption", `Daily summary PDF — ${summary.branchName} (${summary.date})`);
    form.append(
      "document",
      new Blob([pdf as BlobPart], { type: "application/pdf" }),
      nightlyFileName(summary, "pdf"),
    );
    // Second file: the photo already delivered the figures, but a
    // failed PDF send is reported as a warning, never swallowed.
    const pdfResult = await telegramPost(opts.token, "sendDocument", form);
    if (!pdfResult.success) {
      const message = `PDF send failed: ${pdfResult.errorCode}`;
      console.error("Boss nightly PDF send failed", { branch: summary.branchName, message });
      warnings.push(message);
    }
  }
  return withWarnings(primary, warnings);
}

/** Escape text interpolated into the email HTML (branch names are
 * user-entered — a name with < or & must not break/inject markup). */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function nightlyEmailHtml(summary: BranchDailySummary): string {
  const body = summaryRows(summary)
    .map(
      (row) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#475569;">${escapeHtml(row.label)}</td>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#111827;">${escapeHtml(row.value)}</td></tr>`,
    )
    .join("");
  return (
    `<h2 style="font-family:system-ui,sans-serif;color:#14532d;">Daily summary — ${escapeHtml(summary.branchName)} (${escapeHtml(summary.date)})</h2>` +
    `<table style="border-collapse:collapse;font-family:system-ui,sans-serif;font-size:15px;">${body}</table>` +
    `<p style="font-family:system-ui,sans-serif;color:#94a3b8;font-size:13px;">The full summary is attached as a PNG image and a PDF file. Figures cover up to the send time; sales after that appear in the next nightly summary.</p>`
  );
}

/**
 * Send one branch summary by email via Resend (same provider + env vars as
 * the due-reminder worker). PNG + PDF are attached (SVG fallback if
 * rendering fails); the figures are also in the body as an HTML table.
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
  const { png, pdf, errors } = await renderSummaryFiles(summary);
  const attachments: { filename: string; content: string; type: string }[] = [];
  if (png) {
    attachments.push({
      filename: nightlyFileName(summary, "png"),
      content: Buffer.from(png).toString("base64"),
      type: "image/png",
    });
  }
  if (pdf) {
    attachments.push({
      filename: nightlyFileName(summary, "pdf"),
      content: Buffer.from(pdf).toString("base64"),
      type: "application/pdf",
    });
  }
  if (attachments.length === 0) {
    attachments.push({
      filename: nightlyFileName(summary, "svg"),
      content: Buffer.from(renderBranchDailySummarySvg(summary), "utf8").toString("base64"),
      type: "image/svg+xml",
    });
  }
  const result = await postJson(
    "resend",
    "https://api.resend.com/emails",
    { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
    {
      from: opts.from,
      to: [opts.to],
      subject: `Daily summary — ${summary.branchName} (${summary.date})`,
      text: branchDailySummaryText(summary),
      html: nightlyEmailHtml(summary),
      attachments,
    },
  );
  return withWarnings(result, errors);
}

export type NightlyBranchDelivery = {
  branchId: string;
  branchName: string;
  telegram: NightlyDeliveryResult | "disabled" | "already-sent";
  email: NightlyDeliveryResult | "disabled" | "already-sent";
};

/** Deliver one branch summary through every channel the settings enable. */
export async function deliverNightlyBranch(
  summary: BranchDailySummary,
  settings: NightlySettings,
  // 0106: per-leg retry — legs already sent on a previous partial
  // attempt are skipped, never duplicated.
  skipLegs?: { telegram?: boolean; email?: boolean },
): Promise<NightlyBranchDelivery> {
  const telegram = skipLegs?.telegram
    ? ("already-sent" as const)
    : settings.telegramEnabled && settings.telegramChatId
      ? await sendNightlyTelegram(summary, {
          token: process.env["TELEGRAM_BOT_TOKEN"],
          chatId: settings.telegramChatId,
        })
      : "disabled";
  const email = skipLegs?.email
    ? ("already-sent" as const)
    : settings.emailEnabled && settings.email
      ? await sendNightlyEmail(summary, {
          apiKey: process.env["RESEND_API_KEY"],
          from: process.env["REMINDER_EMAIL_FROM"],
          to: settings.email,
        })
      : "disabled";
  return { branchId: summary.branchId, branchName: summary.branchName, telegram, email };
}
