/**
 * Nightly catch-up — server side.
 *
 * On app open the client POSTs /api/nightly-catchup; this module
 * checks the last CATCHUP_MAX_DAYS Dhaka days and, for anything
 * overdue and not yet done:
 *   1. Telegram/email boss summary (22:00 slot, configured time) —
 *      only when the caller may trigger it (super_admin/owner/
 *      dealer_admin) and a channel is enabled;
 *   2. 23:00 branch reports (PDF + images) — any signed-in user may
 *      trigger generation; the files themselves stay RLS-scoped,
 *      and managers' auto-save then writes them to the local folder
 *      on the same app open.
 *
 * Idempotency: every (kind, report_date) is claimed in
 * nightly_delivery_log (0088) before work starts. A second phone
 * opening the app at the same moment sees the claim and skips.
 * Failure marks the row failed so the next open retries; a claim
 * abandoned by a crashed function is reclaimable after 30 minutes.
 *
 * One overdue item per call (newest first, backup last): generation is heavy
 * and function time is finite. The client re-checks every few
 * minutes while open, so a 3-day backlog drains over a few passes
 * instead of timing out in one.
 *
 * If migration 0088 is not applied yet the marker table is missing:
 * catch-up then refuses to send (no duplicate risk) and reports
 * markerUnavailable so the UI/logs can say why. The cron routes
 * keep their old unmarked behaviour in that state.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  isEmailChannelReady,
  isTelegramChannelReady,
  parseNightlySettings,
} from "@/lib/boss-nightly";
import {
  dueCatchupDates,
  markerDecision,
  NIGHTLY_REPORTS_TIME,
  sortCatchupJobs,
  type DeliveryMarker,
} from "@/lib/nightly-catchup";
import { AUTO_BACKUP_TIME, autoBackupRetryDue } from "@/lib/admin-backup";

type Admin = SupabaseClient;

export type CatchupKind = "boss_summary" | "auto_backup" | "nightly_reports" | "monthly_reports";

export type CatchupResult = {
  /** Dates sent/generated in this pass. */
  done: { kind: CatchupKind; date: string }[];
  /** Chunk progress (reports partly generated) — client keeps draining. */
  progress: { kind: CatchupKind; date: string; detail: string }[];
  /** Overdue dates still waiting (next pass / another phone). */
  pending: { kind: CatchupKind; date: string }[];
  /** True when 0088 is not applied — nothing was sent. */
  markerUnavailable: boolean;
  errors: string[];
};

const TABLE = "nightly_delivery_log";

function isMissingTable(message: string): boolean {
  return (
    /nightly_delivery_log/.test(message) && /(does not exist|not find|schema cache)/i.test(message)
  );
}

/** Claim (kind,date). Returns "claimed" | "skip" | "unavailable". */
export async function claimDelivery(
  admin: Admin,
  kind: CatchupKind,
  date: string,
): Promise<"claimed" | "skip" | "unavailable"> {
  const now = new Date();
  const { data: existing, error: readError } = await admin
    .from(TABLE as never)
    .select("status,updated_at")
    .eq("kind", kind)
    .eq("report_date", date)
    .maybeSingle();
  if (readError) {
    if (isMissingTable(readError.message)) return "unavailable";
    console.error("[nightly-catchup] marker read failed", readError.message);
    return "skip";
  }
  const decision = markerDecision(existing as unknown as DeliveryMarker | null, now);
  if (decision === "skip") return "skip";
  if (decision === "claim") {
    const { error } = await admin.from(TABLE as never).insert({
      kind,
      report_date: date,
      status: "claimed",
      updated_at: now.toISOString(),
    } as never);
    if (!error) return "claimed";
    if (isMissingTable(error.message)) return "unavailable";
    // Unique violation: another phone claimed it first.
    return "skip";
  }
  // reclaim: only if the row is still in the state we read.
  const { data, error } = await admin
    .from(TABLE as never)
    .update({ status: "claimed", updated_at: now.toISOString() } as never)
    .eq("kind", kind)
    .eq("report_date", date)
    .eq("updated_at", (existing as unknown as DeliveryMarker).updated_at)
    .select("kind");
  if (error) {
    if (isMissingTable(error.message)) return "unavailable";
    return "skip";
  }
  return (data ?? []).length > 0 ? "claimed" : "skip";
}

/** 0106: per-leg delivery state from the marker detail, so a
 * partial retry never re-sends a leg that already went out. */
export async function readDeliveryLegs(
  admin: Admin,
  kind: CatchupKind,
  date: string,
): Promise<Record<string, string>> {
  const { data } = await admin
    .from(TABLE as never)
    .select("detail")
    .eq("kind", kind)
    .eq("report_date", date)
    .maybeSingle();
  const detail = (data as { detail?: { legs?: unknown } } | null)?.detail;
  return detail && typeof detail.legs === "object" && detail.legs
    ? (detail.legs as Record<string, string>)
    : {};
}

export async function finishDelivery(
  admin: Admin,
  kind: CatchupKind,
  date: string,
  ok: boolean,
  detail?: Record<string, unknown>,
): Promise<void> {
  const { error } = await admin
    .from(TABLE as never)
    .update({
      status: ok ? "sent" : "failed",
      detail: detail ?? null,
      updated_at: new Date().toISOString(),
    } as never)
    .eq("kind", kind)
    .eq("report_date", date);
  if (error && !isMissingTable(error.message)) {
    console.error("[nightly-catchup] marker finish failed", error.message);
  }
}

/** Send the boss summary for one date. Returns branches sent/failed. */
export async function sendBossSummaryForDate(
  admin: Admin,
  date: string,
  previousLegs: Record<string, string> = {},
): Promise<{
  sent: number;
  failed: number;
  skipped?: string;
  legs: Record<string, string>;
}> {
  const { data: row, error } = await admin
    .from("app_settings")
    .select(
      "nightly_time,nightly_email,nightly_telegram_chat_id,nightly_email_enabled,nightly_telegram_enabled",
    )
    .eq("id", 1)
    .maybeSingle();
  if (error) throw new Error(`settings: ${error.message}`);
  const settings = parseNightlySettings(row);
  const emailReady = isEmailChannelReady(settings);
  const telegramReady = isTelegramChannelReady(
    settings,
    Boolean(process.env["TELEGRAM_BOT_TOKEN"]),
  );
  if (!emailReady && !telegramReady)
    return { sent: 0, failed: 0, skipped: "no_channels_enabled", legs: previousLegs };

  const { fetchBranchDailySummaries, deliverNightlyBranch } =
    await import("@/lib/boss-nightly.server");
  const summaries = await fetchBranchDailySummaries(admin, date);
  let sent = 0;
  let failed = 0;
  const legs: Record<string, string> = { ...previousLegs };
  for (const summary of summaries) {
    const delivery = await deliverNightlyBranch(summary, settings, {
      telegram: legs[`${summary.branchId}:telegram`] === "sent",
      email: legs[`${summary.branchId}:email`] === "sent",
    });
    for (const [name, channel] of [
      ["telegram", delivery.telegram],
      ["email", delivery.email],
    ] as const) {
      if (channel === "disabled") continue;
      if (channel === "already-sent") {
        sent += 1;
        continue;
      }
      legs[`${summary.branchId}:${name}`] = channel.success ? "sent" : "failed";
      if (channel.success) sent += 1;
      else failed += 1;
    }
  }
  return { sent, failed, legs };
}

function isMonthEnd(date: string): boolean {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y!, m!, 0)).getUTCDate() === d;
}

export async function runNightlyCatchup(
  admin: Admin,
  opts: { canTriggerSummary: boolean; canTriggerBackup?: boolean; now?: Date },
): Promise<CatchupResult> {
  const now = opts.now ?? new Date();
  const result: CatchupResult = {
    done: [],
    progress: [],
    pending: [],
    markerUnavailable: false,
    errors: [],
  };

  // Configured summary time (default 22:00).
  let summaryTime = "22:00";
  const { data: row } = await admin
    .from("app_settings")
    .select("nightly_time")
    .eq("id", 1)
    .maybeSingle();
  const parsed = parseNightlySettings(row as never);
  summaryTime = parsed.time;

  type Job = { kind: CatchupKind; date: string };
  const jobs: Job[] = [];
  if (opts.canTriggerSummary) {
    for (const date of dueCatchupDates(now, summaryTime)) jobs.push({ kind: "boss_summary", date });
  }
  // 22:00 complete auto-backup (Telegram + local-folder store).
  // Super Admin trigger only: the file contains ALL business data.
  if (opts.canTriggerBackup) {
    for (const date of dueCatchupDates(now, AUTO_BACKUP_TIME)) {
      jobs.push({ kind: "auto_backup", date });
    }
  }
  for (const date of dueCatchupDates(now, NIGHTLY_REPORTS_TIME)) {
    jobs.push({ kind: "nightly_reports", date });
    if (isMonthEnd(date)) jobs.push({ kind: "monthly_reports", date });
  }
  // Newest first; summary + reports before the heavy auto-backup so
  // a backup failure can never block the accounts delivery.
  const sortedJobs = sortCatchupJobs(jobs);
  jobs.length = 0;
  jobs.push(...sortedJobs);

  for (const job of jobs) {
    // Cheap existence pre-check for reports: files already there
    // means done, whatever the marker says (e.g. manual generation
    // before 0088 existed). Mark it so future passes skip fast.
    if (job.kind === "auto_backup") {
      // A failed backup retries on app open, but building the zip is
      // heavy: at most once per AUTO_BACKUP_RETRY_MS per date.
      const { data: marker } = await admin
        .from(TABLE as never)
        .select("status,updated_at")
        .eq("kind", job.kind)
        .eq("report_date", job.date)
        .maybeSingle();
      if (marker && !autoBackupRetryDue(marker as unknown as DeliveryMarker, now)) {
        continue;
      }
    }

    const claim = await claimDelivery(admin, job.kind, job.date);
    if (claim === "unavailable") {
      result.markerUnavailable = true;
      result.pending.push(job);
      continue;
    }
    if (claim === "skip") continue;

    // One heavy job per call; the rest stay pending for next pass.
    try {
      if (job.kind === "boss_summary") {
        const previousLegs = await readDeliveryLegs(admin, job.kind, job.date);
        const r = await sendBossSummaryForDate(admin, job.date, previousLegs);
        if (r.skipped) {
          // Channel toggled off: not a failure, but do not retry
          // every open — mark sent with the reason. Turning the
          // channel back on resumes from the next date; a manual
          // test-send covers today.
          await finishDelivery(admin, job.kind, job.date, true, { skipped: r.skipped });
          continue;
        }
        const ok = r.sent > 0 && r.failed === 0;
        await finishDelivery(admin, job.kind, job.date, ok, {
          sent: r.sent,
          failed: r.failed,
          legs: r.legs,
        });
        if (ok) result.done.push(job);
        else result.errors.push(`boss_summary ${job.date}: all deliveries failed`);
      } else if (job.kind === "auto_backup") {
        const { runAutoBackup } = await import("@/lib/admin-backup.server");
        try {
          const r = await runAutoBackup(admin, job.date);
          const legsOk = !r.telegramError && !r.localError;
          await finishDelivery(admin, job.kind, job.date, legsOk, { ...r, via: "catchup" });
          if (legsOk) result.done.push(job);
          else
            result.errors.push(
              `auto_backup ${job.date}: ${r.telegramError ?? r.localError ?? "a leg failed"}`,
            );
        } catch (e) {
          if ((e as Error).message === "auto_backup_disabled") {
            // Both toggles off: not a failure, do not retry every
            // open. Turning a toggle on resumes from the next date;
            // Settings has a manual run for today.
            await finishDelivery(admin, job.kind, job.date, true, {
              skipped: "auto_backup_disabled",
            });
          } else {
            throw e;
          }
        }
      } else if (job.kind === "nightly_reports") {
        const { runNightlyReportsChunk } = await import("@/lib/nightly-reports.server");
        const r = await runNightlyReportsChunk(admin, job.date);
        if (r.complete) {
          await finishDelivery(admin, job.kind, job.date, true, {
            branches: r.doneBranches,
            combinedFiles: r.combinedFiles,
            ...(r.errors.length ? { warnings: r.errors } : {}),
          });
          result.done.push(job);
        } else {
          // Partly generated: failed marker = reclaimable next pass,
          // real reason kept in detail + surfaced, never generic.
          const detail = `${r.doneBranches}/${r.totalBranches} branches`;
          await finishDelivery(admin, job.kind, job.date, false, {
            progress: detail,
            ...(r.errors.length ? { error: r.errors[0], errors: r.errors } : {}),
          });
          result.progress.push({ ...job, detail });
          if (r.errors.length) result.errors.push(`nightly_reports ${job.date}: ${r.errors[0]}`);
        }
      } else {
        const { runMonthlyReports } = await import("@/lib/nightly-reports.server");
        const r = await runMonthlyReports(admin, job.date.slice(0, 7));
        const ok =
          r.branches.length > 0 && r.branches.every((b) => !b.error) && r.combinedFiles > 0;
        const firstError = r.branches.find((b) => b.error)?.error ?? r.combinedError;
        await finishDelivery(admin, job.kind, job.date, ok, {
          branches: r.branches.length,
          combinedFiles: r.combinedFiles,
          ...(firstError ? { error: firstError } : {}),
        });
        if (ok) result.done.push(job);
        else
          result.errors.push(`monthly_reports ${job.date}: ${firstError ?? "generation failed"}`);
      }
    } catch (e) {
      await finishDelivery(admin, job.kind, job.date, false, { error: (e as Error).message });
      result.errors.push(`${job.kind} ${job.date}: ${(e as Error).message}`);
    }
    // Remaining jobs are pending for the next pass.
    const idx = jobs.indexOf(job);
    for (const rest of jobs.slice(idx + 1)) {
      result.pending.push(rest);
    }
    break;
  }
  return result;
}
