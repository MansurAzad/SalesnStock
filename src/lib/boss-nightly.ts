/**
 * Boss nightly summary — pure, client-safe helpers.
 *
 * Every night each branch's daily summary is rendered as an image and, when
 * configured, delivered by Telegram and email. This module holds everything
 * that does not need the server:
 *
 *  - the `BranchDailySummary` input shape (the same figures Worker 1's daily
 *    screens show; the server fetcher in `boss-nightly.server.ts` builds it
 *    from the database with the same definitions — sales totals, cash/DP
 *    collected, partner receivable, approved expenses, sale-price-minus-cost
 *    profit, current in-stock count/value),
 *  - the nightly settings shape, defaults and channel-ready logic,
 *  - a dependency-free SVG renderer (serialised to PNG on the client via
 *    canvas, and rasterised server-side to PNG + PDF for Telegram/email
 *    by boss-nightly-render.server.ts — Telegram Android shows SVG
 *    documents blank),
 *  - the plain-text caption used for Telegram / email fallback.
 *
 * Nothing here touches the network or the database, so it is unit-testable
 * in isolation. Secrets are never stored here: the Telegram bot token lives
 * in the `TELEGRAM_BOT_TOKEN` env var (same as the due-reminder worker) and
 * the Resend key in `RESEND_API_KEY`; only the chat id, email address,
 * toggles and send time live in `app_settings` (readable by every signed-in
 * user, so a token must never be put there).
 */

import type { DailyBranchData } from "@/lib/boss-daily";
import { dealerSummaryLines, type DealerNightlySection } from "@/lib/nightly-dealer";

/**
 * Truncate to at most `max` grapheme clusters (user-perceived
 * characters), never splitting a Bengali conjunct / combining mark /
 * emoji ZWJ sequence the way String.slice does. Adds … when cut.
 */
export function truncateGraphemes(text: string, max: number): string {
  if (max <= 0) return "";
  const segmenter =
    typeof Intl !== "undefined" && "Segmenter" in Intl
      ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
      : null;
  const parts = segmenter ? [...segmenter.segment(text)].map((seg) => seg.segment) : [...text];
  if (parts.length <= max) return text;
  return `${parts.slice(0, Math.max(max - 1, 0)).join("")}…`;
}

/** One branch's figures for one Dhaka calendar day. */
export type BranchDailySummary = {
  branchId: string;
  branchName: string;
  /** Brand the shop sells (e.g. "Vivo"); null for the dealer house. */
  brand: string | null;
  isDealerHouse: boolean;
  /** Dhaka calendar date, YYYY-MM-DD. */
  date: string;
  /** Completed (non-returned) sales that day. */
  salesCount: number;
  /** Sum of `total` over the day's completed sales. */
  totalSales: number;
  /** All money received that day, every method (cash-book moneyIn:
   * sale payments + kisti + partner settlements + other income). */
  cashCollected: number;
  /** Pending finance_cases total — what partners still owe us now
   * (C-H3: never Σ(total−paid) on installment sales, which mixes in
   * customer kisti and already-settled cases). */
  partnerReceivable: number;
  /** Cash-book expenses that day, excluding HQ deposits. */
  expenses: number;
  /** Gross profit: sales total − COGS (before expenses). */
  profit: number;
  /** Sold units with zero/unknown cost — profit is overstated. */
  zeroCostUnits?: number;
  /** Phones/accessories in stock at generation time. */
  inStockCount: number;
  /** Purchase-cost value of the current stock. */
  inStockValue: number;
  /**
   * 0110 Dealer House section, FULL variant (incl. policy). Only on
   * the dealer house summary: this channel is the boss's own
   * configured Telegram/email, never a branch manager's. Absent on
   * brand shops and on the in-app screen download.
   */
  dealer?: DealerNightlySection | null;
  /** Stamped instead of dealer figures when the fetch failed. */
  dealerError?: string | null;
};

/**
 * Map a loaded daily screen (Worker 1's DailyBranchData) to the nightly
 * summary shape, so the in-app PNG download shows exactly the figures
 * already on screen. Profit here is the gross figure from the summary
 * definition (sale price − purchase cost); the screen's provisional /
 * confirmed profit split stays on the screen itself.
 */
export function dailyBranchDataToSummary(
  data: DailyBranchData,
  branch: { id: string; name: string; brand?: string | null },
  isDealerHouse: boolean,
): BranchDailySummary {
  return {
    branchId: data.branchId,
    branchName: branch.name,
    brand: branch.brand ?? null,
    isDealerHouse,
    date: data.date,
    salesCount: data.sales.count,
    totalSales: data.sales.total,
    cashCollected: data.cashCollected,
    partnerReceivable: data.partnerPending.total,
    expenses: data.cash.expenses,
    profit: data.sales.total - data.sales.cogs,
    zeroCostUnits: data.sales.zeroCostUnits,
    inStockCount: data.stockOnHand.qty,
    inStockValue: data.stockOnHand.costValue,
  };
}

export type NightlySettings = {
  /** Send time in Dhaka, "HH:MM" 24-hour. Default "22:00". */
  time: string;
  /** Boss email address for the nightly mail; null when unset. */
  email: string | null;
  /** Telegram chat id the bot sends to; null when unset. */
  telegramChatId: string | null;
  emailEnabled: boolean;
  telegramEnabled: boolean;
};

export const DEFAULT_NIGHTLY_TIME = "22:00";

export const DEFAULT_NIGHTLY_SETTINGS: NightlySettings = {
  time: DEFAULT_NIGHTLY_TIME,
  email: null,
  telegramChatId: null,
  emailEnabled: false,
  telegramEnabled: false,
};

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Row shape read from `app_settings` (id = 1). Unknown/missing fields fall back to defaults. */
export type NightlySettingsRow = {
  nightly_time?: string | null;
  nightly_email?: string | null;
  nightly_telegram_chat_id?: string | null;
  nightly_email_enabled?: boolean | null;
  nightly_telegram_enabled?: boolean | null;
};

export function parseNightlySettings(row: NightlySettingsRow | null | undefined): NightlySettings {
  const time =
    row?.nightly_time && TIME_RE.test(row.nightly_time.trim())
      ? row.nightly_time.trim()
      : DEFAULT_NIGHTLY_TIME;
  const email =
    row?.nightly_email && EMAIL_RE.test(row.nightly_email.trim()) ? row.nightly_email.trim() : null;
  const telegramChatId = row?.nightly_telegram_chat_id?.trim() || null;
  return {
    time,
    email,
    telegramChatId,
    emailEnabled: row?.nightly_email_enabled === true && email !== null,
    telegramEnabled: row?.nightly_telegram_enabled === true && telegramChatId !== null,
  };
}

/** Email channel sends only when enabled AND a valid recipient is saved. */
export function isEmailChannelReady(settings: NightlySettings): boolean {
  return settings.emailEnabled && settings.email !== null;
}

/**
 * Telegram channel sends only when enabled AND a chat id is saved AND a bot
 * token is available at runtime (env var — never stored in settings).
 */
export function isTelegramChannelReady(settings: NightlySettings, hasBotToken: boolean): boolean {
  return settings.telegramEnabled && settings.telegramChatId !== null && hasBotToken;
}

export function formatBdt(amount: number): string {
  return `৳${new Intl.NumberFormat("en-BD", { maximumFractionDigits: 2 }).format(amount)}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export function nightlyFileName(summary: BranchDailySummary, ext: "png" | "svg" | "pdf"): string {
  const branch = slug(summary.branchName) || "branch";
  return `daily-summary-${branch}-${summary.date}.${ext}`;
}

const IMAGE_WIDTH = 1080;

export type SummaryRow = { label: string; value: string; highlight?: boolean };

export function summaryRows(summary: BranchDailySummary): SummaryRow[] {
  const rows: SummaryRow[] = [
    { label: "Sales today", value: String(summary.salesCount) },
    { label: "Total sales", value: formatBdt(summary.totalSales) },
    { label: "Money received today (all methods)", value: formatBdt(summary.cashCollected) },
    {
      label: "Partner owes us (pending cases)",
      value: formatBdt(summary.partnerReceivable),
      highlight: summary.partnerReceivable > 0,
    },
    { label: "Expenses", value: formatBdt(summary.expenses) },
    {
      label: "Gross profit today (before expenses)",
      value: formatBdt(summary.profit),
      highlight: summary.profit !== 0,
    },
    ...((summary.zeroCostUnits ?? 0) > 0
      ? [
          {
            label: "Warning: zero-cost units sold (profit overstated)",
            value: String(summary.zeroCostUnits),
            highlight: true,
          },
        ]
      : []),
    { label: "In stock (at generation)", value: `${summary.inStockCount} pcs` },
    { label: "Stock value (cost)", value: formatBdt(summary.inStockValue) },
  ];
  if (summary.dealer) {
    rows.push(
      ...dealerSummaryLines(summary.dealer, "full").map((l) => ({
        label: l.label,
        value: l.value,
        ...(l.highlight ? { highlight: true } : {}),
      })),
    );
  } else if (summary.dealerError) {
    rows.push({ label: "ডিলার হাউস", value: "হিসাব আনা যায়নি — আবার তৈরি করুন" });
  }
  return rows;
}

/**
 * Render a branch daily summary as a standalone SVG image string
 * (1080 px wide, portrait). Pure string building — no DOM, no canvas, no
 * dependencies — so the same output is used by the in-app PNG download and
 * by the server-side Telegram/email delivery.
 */
export function renderBranchDailySummarySvg(summary: BranchDailySummary): string {
  const rows = summaryRows(summary);
  const headerHeight = 210;
  const rowHeight = 92;
  const footerHeight = 90;
  const height = headerHeight + rows.length * rowHeight + footerHeight;
  const title = summary.isDealerHouse ? "Dealer House" : (summary.brand ?? "Brand Shop");
  const body = rows
    .map((row, i) => {
      const y = headerHeight + i * rowHeight;
      const valueFill = row.highlight ? "#166534" : "#111827";
      return [
        `<rect x="48" y="${y + 14}" width="984" height="78" rx="14" fill="${i % 2 === 0 ? "#f8fafc" : "#ffffff"}"/>`,
        `<text x="76" y="${y + 62}" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="34" fill="#475569">${escapeXml(row.label)}</text>`,
        `<text x="1004" y="${y + 62}" text-anchor="end" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="36" font-weight="700" fill="${valueFill}">${escapeXml(row.value)}</text>`,
      ].join("");
    })
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${IMAGE_WIDTH}" height="${height}" viewBox="0 0 ${IMAGE_WIDTH} ${height}">` +
    `<rect width="${IMAGE_WIDTH}" height="${height}" fill="#ffffff"/>` +
    `<rect width="${IMAGE_WIDTH}" height="170" fill="#0f172a"/>` +
    `<text x="48" y="72" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="44" font-weight="800" fill="#ffffff">${escapeXml(summary.branchName)}</text>` +
    `<text x="48" y="122" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="32" fill="#cbd5e1">${escapeXml(title)} · Daily summary · ${escapeXml(summary.date)}</text>` +
    body +
    `<text x="48" y="${height - 34}" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="26" fill="#94a3b8">SalesnStock · Figures up to the send time.</text>` +
    `</svg>`
  );
}

/** Plain-text version of the summary — Telegram caption and email fallback. */
export function branchDailySummaryText(summary: BranchDailySummary): string {
  const lines = [
    `Daily summary — ${summary.branchName} (${summary.date})`,
    `Sales today: ${summary.salesCount}`,
    `Total sales: ${formatBdt(summary.totalSales)}`,
    `Money received today (all methods): ${formatBdt(summary.cashCollected)}`,
    `Partner owes us (pending cases): ${formatBdt(summary.partnerReceivable)}`,
    `Expenses: ${formatBdt(summary.expenses)}`,
    `Gross profit today (before expenses): ${formatBdt(summary.profit)}`,
    ...((summary.zeroCostUnits ?? 0) > 0
      ? [`Warning: zero-cost units sold (profit overstated): ${summary.zeroCostUnits}`]
      : []),
    `In stock (at generation): ${summary.inStockCount} pcs (${formatBdt(summary.inStockValue)})`,
  ];
  if (summary.dealer) {
    lines.push(`ডিলার হাউস (${summary.dealer.date} পর্যন্ত):`);
    for (const line of dealerSummaryLines(summary.dealer, "full"))
      lines.push(`${line.label}: ${line.value}`);
  } else if (summary.dealerError) {
    lines.push("ডিলার হাউস: হিসাব আনা যায়নি — আবার তৈরি করুন");
  }
  return lines.join("\n");
}

/** Telegram captions are capped at 1024 characters. */
export function telegramCaption(summary: BranchDailySummary): string {
  const text = branchDailySummaryText(summary);
  return text.length <= 1024 ? text : truncateGraphemes(text, 1024);
}

/**
 * Download the summary as a PNG on the device (boss taps → saves to the
 * phone's storage/gallery). Browser only: the SVG string is drawn onto a
 * canvas at 2x and exported as PNG. Works with no configuration at all.
 */
export async function downloadBranchDailySummaryPng(summary: BranchDailySummary): Promise<void> {
  if (typeof document === "undefined" || typeof HTMLCanvasElement === "undefined") {
    throw new Error("PNG download needs a browser");
  }
  const svg = renderBranchDailySummarySvg(summary);
  const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("Could not render the summary image"));
      img.src = url;
    });
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = IMAGE_WIDTH * scale;
    canvas.height = img.naturalHeight * scale;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not render the summary image");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!png) throw new Error("Could not render the summary image");
    const pngUrl = URL.createObjectURL(png);
    const a = document.createElement("a");
    a.href = pngUrl;
    a.download = nightlyFileName(summary, "png");
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(pngUrl), 30_000);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Vercel Cron schedules are fixed UTC times in vercel.json, so the cron
 * entry must match the configured Dhaka time. This converts a "HH:MM" Dhaka
 * time to the UTC "minute hour" a vercel.json cron schedule needs
 * (Dhaka is UTC+6, no daylight saving).
 */
export function utcCronForDhakaTime(time: string): { minute: number; hour: number } | null {
  const m = TIME_RE.exec(time.trim());
  if (!m) return null;
  const minute = Number(m[2]);
  const hour = (Number(m[1]) - 6 + 24) % 24;
  return { minute, hour };
}

/**
 * The cron schedule for the nightly job, as written in vercel.json
 * (`0 16 * * *` = 16:00 UTC = 22:00 Dhaka, the default send time).
 * Keep this in step with vercel.json: if the schedule moves, update both
 * — the status endpoint compares the configured send time against this
 * value and reports a mismatch instead of sending at the wrong hour.
 */
export const NIGHTLY_CRON_SCHEDULE = "0 16 * * *";

/**
 * True when a "minute hour * * *" cron schedule fires at the UTC instant
 * of the given Dhaka "HH:MM" time. Used by the status endpoint so the
 * boss can see, in Settings, whether the configured send time still
 * matches the deployed schedule.
 */
export function cronScheduleMatchesDhakaTime(schedule: string, time: string): boolean {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [minute, hour] = parts;
  const target = utcCronForDhakaTime(time);
  if (!target) return false;
  return Number(minute) === target.minute && Number(hour) === target.hour;
}

/**
 * Plain-words explanation of a delivery failure code (from
 * `boss-nightly.server.ts`), for the Settings test result. The returned
 * string is a static i18n key — the UI passes it through `t()`. For HTTP
 * failures the status code is not part of the key; the UI appends it from
 * `nightlyDeliveryErrorHttpStatus` so the Bangla translation still matches.
 */
export function nightlyDeliveryErrorText(errorCode: string): string {
  if (errorCode === "telegram_not_configured") {
    return "Telegram bot token is missing on the server";
  }
  if (errorCode === "telegram_no_chat_id") {
    return "Telegram chat id is missing";
  }
  if (errorCode === "email_not_configured") {
    return "Email sending is not set up on the server";
  }
  if (errorCode === "email_no_recipient") {
    return "No email address saved";
  }
  const http = /^(telegram|resend)_http_(\d+)$/.exec(errorCode);
  if (http) {
    return http[1] === "telegram" ? "Telegram returned an error" : "Email returned an error";
  }
  if (errorCode.endsWith("_network_error")) {
    return errorCode.startsWith("telegram")
      ? "Could not reach Telegram — check the connection and try again"
      : "Could not reach the email service — check the connection and try again";
  }
  return "Delivery failed";
}

/** HTTP status carried by a `telegram_http_NNN` / `resend_http_NNN` error code, else null. */
export function nightlyDeliveryErrorHttpStatus(errorCode: string): number | null {
  const http = /^(?:telegram|resend)_http_(\d+)$/.exec(errorCode);
  return http ? Number(http[1]) : null;
}

/**
 * True when the cron run's UTC time is within `toleranceMinutes` of the
 * configured Dhaka send time. The nightly route skips (without failing) when
 * the vercel.json schedule and the settings time have drifted apart, so the
 * boss never gets a summary at the wrong hour.
 */
export function nightlyTimeMatches(nowUtc: Date, time: string, toleranceMinutes = 15): boolean {
  const target = utcCronForDhakaTime(time);
  if (!target) return false;
  const nowMinutes = nowUtc.getUTCHours() * 60 + nowUtc.getUTCMinutes();
  const targetMinutes = target.hour * 60 + target.minute;
  const diff = Math.abs(nowMinutes - targetMinutes);
  return Math.min(diff, 1440 - diff) <= toleranceMinutes;
}
