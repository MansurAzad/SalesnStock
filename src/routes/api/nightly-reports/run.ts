import { createFileRoute } from "@tanstack/react-router";
import { dhakaDate } from "@/lib/date";

/**
 * Nightly 11pm branch reports — generation endpoint.
 *
 * Schedule lives in vercel.json (`0 17 * * *` = 23:00 Dhaka).
 * Vercel Cron authenticates with the same `CRON_SECRET` Bearer token
 * as /api/due-reminders and /api/boss-nightly. A signed-in Super
 * Admin may also run it manually (the "এখনই তৈরি করুন" button sends
 * the session JWT) — the owner and every other role fail closed.
 *
 * Optional date: `?date=YYYY-MM-DD` (GET) or JSON `{ "date": ... }`
 * (POST); default is today in Dhaka. Regenerating a date overwrites
 * that date's files (deterministic storage paths + upsert, 0086).
 * On the last day of a month the nightly run ALSO generates that
 * month's monthly reports. A Super Admin can generate a chosen
 * month anytime with `{ "monthly": "YYYY-MM" }` / `?monthly=YYYY-MM`
 * (monthly only, no daily run).
 *
 * Generation is heavy (PDF + PNG per branch): allow the platform's
 * longer function budget where supported.
 */
export const Route = createFileRoute("/api/nightly-reports/run")({
  server: {
    handlers: {
      GET: async ({ request }) => run(request),
      POST: async ({ request }) => run(request),
    },
  },
});

async function run(request: Request): Promise<Response> {
  const { authenticateReminderCron } =
    await import("@/integrations/supabase/reminder-cron-auth.server");
  const cronError = authenticateReminderCron(request);
  const viaCron = !cronError;
  if (cronError) {
    // Not the cron: a Super Admin manual run is the only other way in.
    // (When CRON_SECRET is unset the cron auth returns 500 — a manual
    // run must still work, so fall through to the JWT check either way;
    // a request with neither credential fails there with 401/403.)
    const { authenticateSuperAdmin } = await import("@/lib/nightly-admin-auth.server");
    const admin = await authenticateSuperAdmin(request);
    if (admin instanceof Response) return admin;
  }

  const url = new URL(request.url);
  let date = url.searchParams.get("date")?.trim() || "";
  let monthly = url.searchParams.get("monthly")?.trim() || "";
  if (request.method === "POST") {
    const body = (await request.json().catch(() => null)) as {
      date?: unknown;
      monthly?: unknown;
    } | null;
    if (!date && typeof body?.date === "string") date = body.date.trim();
    if (!monthly && typeof body?.monthly === "string") monthly = body.monthly.trim();
  }
  // C-M3: reject invalid calendar dates and future dates/months —
  // generating tomorrow's report would stamp today's stock/due
  // position under tomorrow's date.
  const { isValidCalendarDate, isValidMonth } = await import("@/lib/nightly-reports");
  const today = dhakaDate(new Date());
  if (monthly && (!isValidMonth(monthly) || monthly > today.slice(0, 7))) {
    return new Response("Invalid month, use YYYY-MM (not in the future)", { status: 400 });
  }
  if (!date) date = today;
  if (!isValidCalendarDate(date) || date > today) {
    return new Response("Invalid date, use YYYY-MM-DD (not in the future)", { status: 400 });
  }

  const { adminClient } = await import("@/lib/push-server.server");
  const { admin, problem } = await adminClient();
  if (!admin) {
    console.error("[nightly-reports] server client unavailable:", problem);
    return Response.json({ error: problem ?? "Server not configured" }, { status: 500 });
  }

  try {
    if (monthly) {
      const { runMonthlyReports } = await import("@/lib/nightly-reports.server");
      const result = await runMonthlyReports(admin, monthly);
      const failed = result.branches.filter((b) => b.error).length;
      return Response.json(
        { monthly: result },
        { status: failed > 0 && failed === result.branches.length ? 502 : 200 },
      );
    }
    // Cron runs claim the delivery marker so app-open catch-up and
    // cron never generate twice; a Super Admin manual run always
    // regenerates (and refreshes the marker).
    const { claimDelivery, finishDelivery } = await import("@/lib/nightly-catchup.server");
    const claim = viaCron ? await claimDelivery(admin, "nightly_reports", date) : "claimed";
    if (claim === "skip") {
      return Response.json({ date, skipped: "already_generated" });
    }
    const { runNightlyReports } = await import("@/lib/nightly-reports.server");
    const result = await runNightlyReports(admin, date);
    if (claim === "claimed") {
      const ok = result.branches.some((b) => !b.error) || result.combinedFiles > 0;
      await finishDelivery(admin, "nightly_reports", date, ok, {
        branches: result.branches.length,
        combinedFiles: result.combinedFiles,
        via: viaCron ? "cron" : "manual",
      });
    }
    const failed = result.branches.filter((b) => b.error).length;
    return Response.json(result, {
      status: failed > 0 && failed === result.branches.length ? 502 : 200,
    });
  } catch (e) {
    console.error("[nightly-reports] run failed", (e as Error).message);
    return Response.json({ error: "Nightly report generation failed" }, { status: 502 });
  }
}
