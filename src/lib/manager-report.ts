/**
 * Manager shop report — plain-language summary + comparison helpers.
 *
 * Pure functions (unit-tested in src/test/manager-report.test.ts).
 * The two-line summary is computed from the real figures, never
 * hardcoded: line 1 says what sold and what cash arrived, line 2 says
 * what is still due. Numbers use Bengali digits in Bangla and the
 * en-IN grouped format in English, matching the rest of the app.
 */

export type ReportLang = "en" | "bn";

const BN_DIGITS = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];

/** "12345" → "১২৩৪৫". Leaves non-digits (commas, decimals, ৳) alone. */
export function bnDigits(s: string): string {
  return s.replace(/[0-9]/g, (d) => BN_DIGITS[Number(d)] ?? d);
}

/** 120000 → "৳১,২০,০০০" in Bangla, "৳1,20,000" in English. */
export function formatReportTaka(n: number, lang: ReportLang): string {
  const body = Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  const sign = n < 0 ? "-" : "";
  return lang === "bn" ? `${sign}৳${bnDigits(body)}` : `${sign}৳${body}`;
}

/** 12 → "১২" in Bangla, "12" in English. */
export function formatReportCount(n: number, lang: ReportLang): string {
  return lang === "bn" ? bnDigits(String(n)) : String(n);
}

/** Previous Dhaka day ('YYYY-MM-DD') for a 'YYYY-MM-DD' date. */
export function previousDay(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? "");
  if (!m) return day;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - 1));
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${dd}`;
}

/** Previous month ('YYYY-MM') for a 'YYYY-MM' month. */
export function previousMonth(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month ?? "");
  if (!m) return month;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export type Comparison = {
  /** current − previous. */
  diff: number;
  /** Percentage change, null when previous is 0 (no base to compare against). */
  pct: number | null;
  direction: "up" | "down" | "same";
};

/** current vs previous: the maths behind "more / less than yesterday". */
export function compareToPrevious(current: number, previous: number): Comparison {
  const diff = current - previous;
  return {
    diff,
    pct: previous === 0 ? null : (diff / previous) * 100,
    direction: diff > 0 ? "up" : diff < 0 ? "down" : "same",
  };
}

/**
 * "গতকালের চেয়ে ৳৫,০০০ বেশি" / "গত মাসের চেয়ে ৳২,০০০ কম" /
 * "গত বছরের চেয়ে ৳১,০০০ কম" / "গতকালের মতোই" — one short line per
 * figure. `period` is "day" (yesterday), "month" (last month) or
 * "year" (last year).
 */
export function compareText(
  c: Comparison,
  amount: number,
  period: "day" | "month" | "year",
  lang: ReportLang,
): string {
  const base =
    period === "day"
      ? lang === "bn"
        ? "গতকালের"
        : "yesterday"
      : period === "month"
        ? lang === "bn"
          ? "গত মাসের"
          : "last month"
        : lang === "bn"
          ? "গত বছরের"
          : "last year";
  const money = formatReportTaka(Math.abs(amount), lang);
  if (c.direction === "same") {
    return lang === "bn" ? `${base} মতোই` : `Same as ${base}`;
  }
  if (lang === "bn") {
    return `${base} চেয়ে ${money} ${c.direction === "up" ? "বেশি" : "কম"}`;
  }
  return `${money} ${c.direction === "up" ? "more" : "less"} than ${base}`;
}

export type DailySummaryInput = {
  phones: number;
  invoices: number;
  salesTotal: number;
  cashCollected: number;
  /** Customers + partners still owe us, in total. */
  duesTotal: number;
  /** How many customers owe us (kisti dues). */
  customersOwing: number;
};

export type SummaryLines = {
  line1: string;
  line2: string;
};

/**
 * The daily 2-line summary, from the real figures. Line 1: what sold
 * and what cash arrived. Line 2: what is still due — or that nothing
 * is due. A day with no sales says so plainly instead of showing ৳0.
 */
export function buildDailySummary(input: DailySummaryInput, lang: ReportLang): SummaryLines {
  const phones = formatReportCount(input.phones, lang);
  const cash = formatReportTaka(input.cashCollected, lang);
  const dues = formatReportTaka(input.duesTotal, lang);
  const customers = formatReportCount(input.customersOwing, lang);
  if (lang === "bn") {
    const line1 =
      input.phones === 0
        ? "আজ এখনো কোনো ফোন বিক্রি হয়নি।"
        : `আজ ${phones}টা ফোন বিক্রি হয়েছে, ${cash} পেয়েছি।`;
    const line2 =
      input.duesTotal > 0
        ? `বাকি আছে ${dues} — ${customers} জন কাস্টমারের কাছে।`
        : "কোনো বাকি নেই — সব টাকা পাওয়া গেছে।";
    return { line1, line2 };
  }
  const line1 =
    input.phones === 0
      ? "No phone sold today yet."
      : `Today ${phones} phone${input.phones === 1 ? "" : "s"} sold, ${cash} received.`;
  const line2 =
    input.duesTotal > 0
      ? `${dues} still due — from ${customers} customer${input.customersOwing === 1 ? "" : "s"}.`
      : "Nothing is due — all money received.";
  return { line1, line2 };
}

export type MonthlySummaryInput = {
  phones: number;
  salesTotal: number;
  cashCollected: number;
  duesTotal: number;
  customersOwing: number;
};

/** The monthly 2-line summary, from the real figures. */
export function buildMonthlySummary(input: MonthlySummaryInput, lang: ReportLang): SummaryLines {
  const phones = formatReportCount(input.phones, lang);
  const cash = formatReportTaka(input.cashCollected, lang);
  const dues = formatReportTaka(input.duesTotal, lang);
  const customers = formatReportCount(input.customersOwing, lang);
  if (lang === "bn") {
    const line1 =
      input.phones === 0
        ? "এই মাসে এখনো কোনো ফোন বিক্রি হয়নি।"
        : `এই মাসে ${phones}টা ফোন বিক্রি হয়েছে, ${cash} পেয়েছি।`;
    const line2 =
      input.duesTotal > 0
        ? `বাকি আছে ${dues} — ${customers} জন কাস্টমারের কাছে।`
        : "কোনো বাকি নেই — সব টাকা পাওয়া গেছে।";
    return { line1, line2 };
  }
  const line1 =
    input.phones === 0
      ? "No phone sold this month yet."
      : `This month ${phones} phone${input.phones === 1 ? "" : "s"} sold, ${cash} received.`;
  const line2 =
    input.duesTotal > 0
      ? `${dues} still due — from ${customers} customer${input.customersOwing === 1 ? "" : "s"}.`
      : "Nothing is due — all money received.";
  return { line1, line2 };
}
