# Boss nightly summary

Every night, each branch's daily summary is rendered as an image and
delivered to the boss. The dealer house summary also carries the full
Dealer House section (0110: retailer due/overdue, supplier
payable/overdue, SR commission/target, brand policy
receivable/claim overdue/expected, as of the report date) in the
image, PDF, Telegram caption and email. Three channels, each enabled
only when configured:

| Channel | What the boss gets | Works with no setup? |
| --- | --- | --- |
| In-app download | A real PNG, saved to the phone's storage/gallery | Yes |
| Telegram bot | The summary image as a file + a text caption | Needs bot token + chat id |
| Email | Figures as an HTML table + the image attached | Needs recipient + Resend key |

## What already works without anything from the user

Open any branch's daily screen on the boss dashboard and tap the download
action (wired by Worker 1 — one call:
`await downloadBranchDailySummaryPng(summary)` from
`@/lib/boss-nightly`). It renders the summary to a PNG on the device and
downloads `daily-summary-<branch>-<date>.png`. No settings, no server, no
secrets needed. The image is built dependency-free: a pure SVG string
(`renderBranchDailySummarySvg`) drawn onto a canvas at 2x.

## Scheduling mechanism — Vercel Cron

This repo already runs one scheduled job this way (`/api/due-reminders`,
`0 3 * * *` in `vercel.json`, authenticated by the `CRON_SECRET` Bearer
token). The nightly job follows the exact same pattern instead of adding a
new one (no pg_cron, no extra service):

- `vercel.json` — second entry: `{ "path": "/api/boss-nightly", "schedule": "0 16 * * *" }`
  (16:00 UTC = 22:00 Dhaka, the default send time).
- `src/routes/api/boss-nightly.ts` — GET handler, same `CRON_SECRET` auth
  as the due-reminder route (`authenticateReminderCron`), reads the settings
  from `app_settings`, builds one summary per active branch for the Dhaka
  day, delivers the enabled channels, returns a JSON report
  (`{ date, branches, sent, failed, results }`).
- The handler skips quietly (200 + `skipped` reason) when no channel is
  enabled, and when the configured Dhaka send time no longer matches the
  cron slot — so a settings change can never silently send at the wrong hour.

### Changing the send time

Vercel Cron schedules are fixed UTC times in `vercel.json`; the settings
time cannot move the trigger by itself. To change the time, do **both**:

1. Settings → Nightly summary → Send time (Dhaka), e.g. `21:30`.
2. `vercel.json` — move the `/api/boss-nightly` schedule to the UTC
   equivalent (Dhaka minus 6 hours, no daylight saving): `21:30` Dhaka =
   `15:30` UTC = `"30 15 * * *"`. Then redeploy.

Until both match, the route returns `skipped: "schedule_mismatch"` and
sends nothing.

### Manual run / re-send

`GET /api/boss-nightly?force=1` (with the `CRON_SECRET` Bearer token)
runs immediately, ignoring the time check. `?date=YYYY-MM-DD` re-sends a
past day. Useful for testing after setup.

### Test + verify from Settings (Super Admin + Owner)

The Nightly summary card in Settings → Nightly summary is visible only
to `super_admin` and `owner` (other HQ roles never see it; the endpoints
below enforce the same gate server-side). The owner sees ONLY this card —
every other settings card is hidden from the owner account. Everything
for the nightly summary lives in that one card:

1. **Edit + save** — send time (Dhaka), email + switch, Telegram chat id
   + switch, then "Save nightly settings" (same validation as before:
   `HH:MM` time, a valid email when email is on, a chat id when Telegram
   is on). Saving refreshes the status panel.
2. **Delivery status** — a read-only panel from
   `GET /api/boss-nightly-status` (booleans only — no token, no key, no
   address, no chat id ever leaves the server). One line per channel:
   - **Email** — Ready, or the reason it is not: switch off / no email
     address saved / email sending not set up on the server
     (`RESEND_API_KEY` + `REMINDER_EMAIL_FROM` missing).
   - **Telegram** — Ready, or: switch off / no chat id saved / bot not
     set up on the server (`TELEGRAM_BOT_TOKEN` missing).
   - **Schedule** — whether the configured Dhaka send time still matches
     the `vercel.json` cron slot (`0 16 * * *` = 16:00 UTC = 22:00 Dhaka,
     mirrored in `NIGHTLY_CRON_SCHEDULE` in `src/lib/boss-nightly.ts`).
     On mismatch the line says to move the cron entry to the UTC
     equivalent of the send time and redeploy, or set the time back.
3. **Send test now** — saves the form first (an unsaved change is never
   tested; if saving fails the test does not run), then
   `POST /api/boss-nightly-test` sends **today's** summary right now
   through the enabled channels, ignoring the schedule check. The button
   is disabled while the test runs. The result shows inline, per branch
   and per channel: sent, off, or the failure in plain words
   (e.g. "Telegram bot token is missing on the server",
   "Email returned an error (HTTP 500)"). A "Last test" line under the
   card remembers when the last test ran and its sent/failed counts
   (stored on the device, `nightly-last-test` in localStorage).

## Settings keys (`app_settings`, id = 1 — migration 0058)

| Column | Default | Meaning |
| --- | --- | --- |
| `nightly_time` | `'22:00'` | Send time, Dhaka, `HH:MM` 24-hour (CHECK constraint) |
| `nightly_email` | `NULL` | Boss email address |
| `nightly_email_enabled` | `false` | Email channel toggle |
| `nightly_telegram_chat_id` | `NULL` | Telegram chat id to send to |
| `nightly_telegram_enabled` | `false` | Telegram channel toggle |

Edited in Settings → Nightly summary (HQ only). A channel only sends when
its toggle is on **and** its destination is saved; the route reports
`skipped: "no_channels_enabled"` when neither is ready.

## What the user must still supply

### 1. Send time (optional — default 22:00 Dhaka already works)

Settings → Nightly summary → Send time. If changed, move the vercel.json
cron entry too (see above).

### 2. Email address (for the email channel)

Settings → Nightly summary → "Send by email": type the boss's email
address and turn the switch on. The mail is sent through **Resend**, the
same provider the due-reminder worker already uses — the server also needs
`RESEND_API_KEY` and `REMINDER_EMAIL_FROM` in Vercel → Project Settings →
Environment Variables (both already exist if due reminders are set up;
nothing new to buy or invent).

### 3. Telegram bot token + chat id (for the Telegram channel)

The bot token is a secret and is **never** stored in the app database
(`app_settings` is readable by every signed-in user). It lives in the
`TELEGRAM_BOT_TOKEN` Vercel env var — the same var the due-reminder
worker uses, so if reminders already send Telegram messages, this is done.

Steps for the boss:

1. In Telegram, open **@BotFather**, send `/newbot`, follow the prompts
   (pick a name and a username ending in `bot`). BotFather replies with a
   token like `123456789:AAE...` — that is the bot token.
2. In Vercel → Project Settings → Environment Variables, add
   `TELEGRAM_BOT_TOKEN` = that token, then redeploy (env vars only apply
   after a deploy).
3. In Telegram, open the new bot and send it any message (e.g. `hi`) —
   a bot cannot message someone who never talked to it first.
4. Find your numeric chat id: open
   `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in a browser and
   look for `"chat":{"id": 123456789, ...}` in the message you just sent.
   (Or message @userinfobot, which replies with your id.)
5. Settings → Nightly summary → "Send by Telegram": paste the chat id
   number and turn the switch on.

## Delivery format — PNG photo + PDF document

Telegram Android does not preview SVG documents (the boss received a
blank .svg on 2026-12-12), so the summary is rendered server-side to
real files by `src/lib/boss-nightly-render.server.ts` (lazy-loaded
from the send path only). Text is rendered with sharp's Pango API
against the embedded Hind Siliguri font file
(`src/lib/nightly-text.server.ts`) — SVG `<text>` with a base64
`@font-face` renders as tofu boxes on the fontless Vercel runtime
(2026-12-12), so only shapes go through SVG. The PDF is pdf-lib +
fontkit, loaded through the same module's `__dirname`/`.trie` shim
(the bundled fontkit throws on Vercel without it, which silently
dropped the PDF the same day).

- **Telegram: PNG photo** (`sendPhoto`, text caption) followed by the
  **PDF document** (`sendDocument`).
- **Email: PNG + PDF attached**, figures also in the body as an HTML
  table.
- **In-app download: real PNG** (canvas rasterises the SVG on the device).
- If PNG/PDF rendering ever fails, delivery falls back to the old SVG
  document/attachment so a summary always arrives — and the failure
  is reported as a warning in the Settings test result (and logged),
  never silently swallowed.

## Figures in the image

Same definitions as the daily screens and the Insights facts: completed
sales only (returned excluded); cash collected = sum of `paid` (cash +
down payments); partner receivable = sum of `total − paid` on installment
sales; expenses = approved only; profit = sale price minus purchase cost;
stock = current in-stock count and cost value. The image is labelled with
the Dhaka date and notes that sales after the send time appear in the next
night's summary.

## The Owner account (role `owner` — migrations 0059/0060)

The boss's own login is `owner@firoza.com`, role `owner` — **not** Super
Admin. The owner account follows five conditions:

1. A separate login, labelled Boss/Owner.
2. **Read-only** — view only, no create/edit/delete anywhere.
3. **No clutter** — the boss dashboard only.
4. Daily per-branch live screens + the monthly deck (+ the yearly deck).
5. Sees **all** branches.

### How to add the account (exact steps)

The Users page cannot create an Auth user — there is no invite/create
flow in the app. So the account is created by signing up first, then
assigned the role by a Super Admin:

1. Apply migrations **0059 and 0060 in that order** in the Supabase SQL
   Editor (each file is one transaction; 0059 must be committed before
   0060 runs — the two cannot be pasted as one statement).
2. Open the live app and **sign up** at `/auth` as `owner@firoza.com`
   with a password (use "New staff member? Create an account"). The
   account is created with no role and cannot see anything yet.
3. Sign in as the Super Admin, open **Users**, find
   `owner@firoza.com`, set the role to **Owner** and the branch to
   **None** (the owner must have no branch — the form refuses a branch
   for this role). Save.
4. Sign out and sign in as `owner@firoza.com`. The owner lands straight
   on the fullscreen boss dashboard.

Only a Super Admin can grant, change or revoke the owner role (enforced
in `admin_set_user` / `admin_revoke_user_access`, migration 0060); a
Dealer House Admin who tries gets "Only super admin can grant owner".

### What the owner sees

- **Fullscreen, always.** On `/boss` the layout renders no sidebar, top
  bar or bottom nav for the owner — the boss screens are the whole app.
  The only way out is on the boss screens themselves: a settings icon
  (→ the Nightly summary card) and a sign-out button, top right. On
  `/settings` the owner keeps the normal layout, but sees only the
  Nightly summary card.
- **Only the boss screens.** `ROLE_MENU_DEFAULTS["owner"]` is `["boss"]`
  and `canAccessMenu` lets the owner into `boss` + `settings` only — no
  other menu, no matter what extra-menu grants exist. The owner is in no
  write-side list anywhere: `can_write_hq`, `can_operate_branch` and
  `can_approve_branch` all exclude `owner` (migration 0060), so the
  owner cannot write anything. The owner's ONE write path is
  `set_nightly_settings` — saving their own nightly delivery settings
  (super_admin or owner only, five `nightly_*` columns only).
- **All branches, live.** `is_hq()` includes the owner unconditionally,
  so every read that flows through it (branch access, money-read RLS,
  reporting RPCs) shows the owner all branches.

### Moving between the screens — all four directions

One showroom at a time, three accounts screens per showroom:

| Move | How |
| --- | --- |
| Showroom → / ← Showroom | Swipe **left / right** (the branch carousel), or the branch dots, or ArrowLeft / ArrowRight |
| Daily → Monthly → Yearly | Swipe **up / down**, or the Daily / Monthly / Yearly tabs, or the up/down chevron buttons, or ArrowUp / ArrowDown |

The vertical swipe is active in the owner fullscreen only — in the
normal layout (other roles) a vertical swipe scrolls the page, so the
tabs are the way to change screen there. A vertical swipe that starts
on content which can still scroll in that direction scrolls instead of
switching the screen; only a swipe from a scroll edge switches it. The
deck's own slide-swipe is off inside the navigator (the dots still
change slides), so a horizontal swipe always means "next showroom".

### Yearly accounts

Beside the daily screens and the monthly 6-slide deck, every showroom
has a **yearly 6-slide deck** — the monthly deck's mirror at year
granularity, with a year picker (current year back 6 years; any past
year with data is viewable):

1. **Year summary** — total sales, purchases, cash collected, expenses,
   net profit provisional vs confirmed (same labelled split as the daily
   profit).
2. **Sales detail** — sales by month (bar chart), cash / partner / kisti
   split, top-selling models.
3. **Purchase & stock** — phones received / sold, year-end stock (pcs +
   value at current cost), slow stock (on shelf 60+ days).
4. **Cash flow** — opening (from Jan 1) → cash in → cash out → closing
   cash, plus money in/out across all methods and HQ deposits.
5. **Dues** — customer dues, partner receivables (collected vs pending),
   supplier dues, as of Dec 31.
6. **Expenses & P&L** — expenses by category, full P&L (revenue − COGS
   − expenses = net profit, provisional vs confirmed).

Same definitions and same labelled approximations as the monthly deck:
customer dues for a past year use the live `paid_amount` (no
per-payment history); slow stock excludes phones sold after year-end;
year-end stock value is at current product cost. An empty year shows
honest zeros, never a blank.

## Files

- `src/lib/boss-nightly.ts` — pure: summary type, settings parse/defaults,
  channel-ready logic, SVG renderer, text caption, PNG download.
- `src/lib/boss-nightly.server.ts` — DB fetch + Telegram `sendDocument` +
  Resend email senders.
- `src/routes/api/boss-nightly.ts` — Vercel Cron GET route.
- `src/lib/nightly-admin-auth.server.ts` — super_admin + owner session
  auth for the Settings endpoints (Bearer session token → `auth.getUser`
  → `user_roles`; never trusts a client role claim).
- `src/routes/api/boss-nightly-status.ts` — GET readiness (booleans only).
- `src/routes/api/boss-nightly-test.ts` — POST test send (today, force).
- `src/routes/_authenticated/settings.tsx` — Nightly summary card
  (super_admin + owner: status panel + save + test send + last test;
  the owner sees only this card).
- `src/routes/_authenticated/boss.tsx` — boss navigator: one showroom +
  one period (daily/monthly/yearly), period tabs + chevrons + keyboard,
  four-direction swipe in the owner fullscreen, owner menu (nightly
  settings + sign out).
- `src/routes/_authenticated/route.tsx` — owner fullscreen early-return
  on `/boss` (no sidebar/top bar/bottom nav for the owner only).
- `src/routes/auth.tsx` + `src/routes/index.tsx` — after sign-in (and
  from `/`) the owner lands on `/boss`, everyone else on `/dashboard`.
- `src/lib/boss-yearly.ts` — year helpers + yearly aggregation (reuses
  the monthly aggregation generalised to a year).
- `src/lib/boss-swipe.ts` — swipe classification + period stepping +
  the scroll-vs-swipe edge rule.
- `src/components/boss/YearlyDeck.tsx` — the yearly 6-slide deck.
- `src/components/boss/deck-shared.tsx` — Slide / Row / BarList shared
  by the monthly and yearly decks.
- `src/lib/erp.ts` — `BOSS_ROLES` + `ROLE_MENU_DEFAULTS` + `roleLabel` +
  `isHqUser` + `canAccessMenu` owner entries (owner: boss + settings
  only, no write access).
- `drizzle/migrations/0059_owner_role_enum.sql` — `app_role` gains
  `'owner'` (its own file: PostgreSQL forbids using a new enum value in
  the same transaction that added it).
- `drizzle/migrations/0060_owner_role_functions.sql` — `is_hq` owner leg,
  `admin_set_user` / `admin_revoke_user_access` owner guards,
  `set_nightly_settings` RPC (the owner's only write path).
- `src/test/owner-role.test.ts` — owner gating (menu, read-only, HQ-read).
- `src/test/boss-yearly.test.ts` — year helpers + yearly aggregation.
- `src/test/boss-swipe.test.ts` — swipe classification + period stepping
  + scroll-edge rule.
- `src/test/boss-gating.test.ts` — five boss roles incl. owner.
- `src/test/boss-nightly-admin.test.ts` — nightly gate allows owner +
  super_admin, denies dealer_admin/accountant.
- `drizzle/migrations/0058_boss_nightly_settings.sql` — settings columns.
- `src/test/boss-nightly.test.ts` — pure-part tests.
- `src/test/boss-nightly-admin.test.ts` — status/test endpoint tests.
