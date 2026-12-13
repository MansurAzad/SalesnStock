/**
 * Nightly catch-up — pure date logic (client-safe, unit-tested).
 *
 * Why this exists: the 22:00 Telegram summary and the 23:00 branch
 * reports depend on Vercel Cron. On 2026-12-12 neither arrived
 * (cron auth/time-window failures are invisible to the user). The
 * owner's requirement: that day's accounts must reach Telegram and
 * the local folder whenever the app is next opened. So on app open
 * the client asks the server "is anything overdue?" and the server
 * sends/generates exactly the missed dates — once, guarded by the
 * nightly_delivery_log marker (migration 0088).
 *
 * Cap: only the last CATCHUP_MAX_DAYS Dhaka days are caught up.
 * Older misses are stale accounts; sending a week of summaries at
 * once would spam Telegram and burn function time. The Super Admin
 * can still regenerate any older date manually.
 */
import { dhakaDate } from "@/lib/date";

export const CATCHUP_MAX_DAYS = 3;
/** Branch reports are due 23:00 Dhaka (vercel.json 0 17 * * *). */
export const NIGHTLY_REPORTS_TIME = "23:00";

const pad = (n: number) => String(n).padStart(2, "0");

/** Dhaka wall-clock minutes since midnight for an instant. */
export function dhakaMinutes(now: Date): number {
  const b = new Date(now.getTime() + 6 * 3600 * 1000);
  return b.getUTCHours() * 60 + b.getUTCMinutes();
}

/** "HH:MM" -> minutes since midnight, null when malformed. */
export function timeToMinutes(time: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time?.trim() ?? "");
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Shift a YYYY-MM-DD date by whole days (UTC arithmetic, no DST in Dhaka). */
export function shiftDate(day: string, deltaDays: number): string {
  const [y, mo, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y!, mo! - 1, d!) + deltaDays * 86400_000);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/**
 * Dates whose nightly slot has passed and are still inside the
 * catch-up window, oldest first. A date D is due when the Dhaka
 * clock has reached D + `time` — i.e. D < today, or D == today and
 * now >= time. Dates older than CATCHUP_MAX_DAYS before today are
 * never returned.
 */
export function dueCatchupDates(now: Date, time: string): string[] {
  const target = timeToMinutes(time);
  if (target === null) return [];
  const today = dhakaDate(now);
  const due: string[] = [];
  for (let back = CATCHUP_MAX_DAYS; back >= 0; back -= 1) {
    const day = shiftDate(today, -back);
    if (back > 0 || dhakaMinutes(now) >= target) due.push(day);
  }
  return due;
}

/**
 * Is a cron/manual send for `time` due right now? Replaces the old
 * ±15-minute match: Vercel Hobby cron fires sometime WITHIN the
 * scheduled hour, so a 22:00 slot can legitimately run at 22:47 —
 * the old check skipped it as "schedule_mismatch" and the summary
 * never went out. Late is fine (the marker prevents duplicates);
 * only early (before the configured time today) skips, and the
 * catch-up on next app open covers that case.
 */
export function nightlySendDue(now: Date, time: string): boolean {
  const target = timeToMinutes(time);
  if (target === null) return false;
  return dhakaMinutes(now) >= target;
}

export type DeliveryMarker = {
  status: "claimed" | "sent" | "failed";
  updated_at: string;
};

/** A claim older than this is assumed crashed and may be reclaimed. */
export const CLAIM_STALE_MS = 30 * 60 * 1000;

export type CatchupJobKind = "boss_summary" | "nightly_reports" | "monthly_reports" | "auto_backup";

/**
 * Job priority: newest date first, and within a date the Telegram
 * summary + branch reports BEFORE the heavy auto-backup. Live
 * failure 2026-12-13: oldest-first + backup second meant a 3-day
 * backlog took ~9 passes (45 min) and a failing backup sat in front
 * of yesterday's summary/reports. A backup failure must never delay
 * the accounts delivery.
 */
export function sortCatchupJobs<T extends { kind: CatchupJobKind; date: string }>(
  jobs: readonly T[],
): T[] {
  const order: Record<CatchupJobKind, number> = {
    boss_summary: 0,
    nightly_reports: 1,
    monthly_reports: 2,
    auto_backup: 3,
  };
  return [...jobs].sort((a, b) => b.date.localeCompare(a.date) || order[a.kind] - order[b.kind]);
}

/** Display status: a claim older than the stale window is stuck. */
export function effectiveMarkerStatus(
  row: DeliveryMarker,
  now: Date,
): "claimed" | "sent" | "failed" | "stuck" {
  if (
    row.status === "claimed" &&
    now.getTime() - new Date(row.updated_at).getTime() >= CLAIM_STALE_MS
  ) {
    return "stuck";
  }
  return row.status;
}

/** Decide what to do with an existing marker row. */
export function markerDecision(
  row: DeliveryMarker | null,
  now: Date,
): "claim" | "reclaim" | "skip" {
  if (!row) return "claim";
  if (row.status === "sent") return "skip";
  if (row.status === "failed") return "reclaim";
  const age = now.getTime() - new Date(row.updated_at).getTime();
  return age >= CLAIM_STALE_MS ? "reclaim" : "skip";
}
