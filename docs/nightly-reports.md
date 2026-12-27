# Nightly 11pm branch reports

Every night at **23:00 Asia/Dhaka**, the server builds detailed reports
for every active branch (dealer house + each brand shop) and one combined
all-branches set:

| Who | Files |
| --- | --- |
| Brand-shop branch manager | Own branch only: 1 PDF + 4 PNG images (sales, stock, expense, due) — no dealer totals |
| Dealer-house branch manager / dealer manager | Dealer house PDF + 5 images (the four above + dealer house image) with the **safe** Dealer House section: retailer due/overdue/ageing, supplier payable/advance/overdue, SR commission/target/collection — **no policy figures** (policy centre excludes dealer manager) |
| Super Admin / Owner / Dealer House Admin | Combined PDF + 6 images (summary + sales/stock/expense/due + dealer house), plus every branch's files; combined carries the **full** Dealer House section including brand policy receivable/ageing/claim overdue/expected |

Definitions: sales + expense are that Dhaka day; stock + due are the
current position at generation time. Stock never includes IMEI numbers.
Branch files never include purchase cost or profit (cost-price masking);
only the combined files show cost. The Dealer House section (0110) is
as of the report date from the retailer/supplier/SR/policy ledgers with
the full-accounting definitions; the same section rides the monthly
PDFs as of month end, and the full variant rides the 22:00 boss
Telegram/email dealer-house summary. If the dealer fetch fails, files
still generate with a stamped "হিসাব আনা যায়নি" warning.

## How it runs

- `vercel.json` cron `{ "path": "/api/nightly-reports/run", "schedule": "0 17 * * *" }`
  (17:00 UTC = 23:00 Dhaka), authenticated with the existing `CRON_SECRET`
  Bearer token — same pattern as `/api/due-reminders` and `/api/boss-nightly`.
- A Super Admin can also run it manually: **Nightly reports → এখনই তৈরি করুন**
  (or the section on the Owner dashboard). Optional date; regenerating a
  date overwrites that date's files.
- Files go to the private Supabase Storage bucket `nightly-reports`
  (migration `0086_nightly_reports.sql` creates it; if it is missing after
  applying, create it in Dashboard → Storage, name `nightly-reports`,
  Private, then re-run 0086). One `nightly_reports` row per file; RLS:
  super_admin/owner/dealer_admin all, dealer_manager dealer-house
  branch files only, branch_manager own branch only, no client writes
  (migration 0110 must be applied before dealer images can store).
- After generation each branch's managers get a push notification
  ("আজকের রিপোর্ট তৈরি") deep-linking to `/nightly-reports?date=…&save=1`.
  This reuses the chat push setup (VAPID env + `push_subscriptions`);
  managers must have notifications enabled on their phone.

## Saving to the phone ("রিপোর্ট ফোনে অটো-সেভ")

Honest platform limit: **a PWA cannot write to the phone's storage while
it is closed.** Files are ready at 23:00; they reach the phone when the
app is opened (or the notification is tapped) with the auto-save
permission on:

- Browsers with the File System Access API (desktop Chrome/Edge, some
  Android Chrome): pick a folder once (Settings or the reports page);
  pending files then save there automatically on app open/foreground.
- Other phones (most Android PWAs, iOS): one-tap **সব সেভ করুন** on the
  reports page downloads the PDF + images to Downloads.

Saved files are remembered on-device, so nothing saves twice; a
regenerated report saves again.

## Server environment

No new env vars. It uses the existing `CRON_SECRET`,
`SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`, and the chat-push VAPID
keys (`VITE_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`).

Rendering: PDF via pdf-lib + Hind Siliguri (OFL, `src/assets/fonts/`),
PNG via sharp (librsvg/Pango — resvg mangles Bengali shaping, verified
2026-12-12). Both are server-only.

## Monthly reports

On the **last night of each month**, the same 23:00 run also generates
monthly reports: per branch one monthly PDF (month sales register,
purchases, expenses, deposits/cash summary, month-end dues and stock —
no IMEI), delivered to that branch's manager exactly like the nightly
files (push + auto-save + in-app **Monthly** tab). Super Admin gets a
combined monthly PDF (grand summary + a section per showroom) and every
branch's monthly PDF separately, and is pushed when the combined file is
ready. A Super Admin can also generate any chosen month anytime:
**Nightly reports → Monthly → মাসিক রিপোর্ট তৈরি করুন**. Regenerating a
month overwrites that month's files (`period_type='monthly'`,
`report_date` = the month's last day).
