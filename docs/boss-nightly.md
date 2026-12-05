# Boss nightly summary

Every night, each branch's daily summary is rendered as an image and
delivered to the boss. Three channels, each enabled only when configured:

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

### Test + verify from Settings (Super Admin only)

The Nightly summary card in Settings → Nightly summary is visible only
to `super_admin` (other HQ roles never see it; the endpoints below enforce
the same gate server-side). Everything for the nightly summary lives in
that one card:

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

## Known limitation — Telegram / email get an SVG, not a PNG

The server has no canvas, and this repo has no image-rendering library
(no `html-to-image`, `canvas`, `sharp` — deliberately not added: a native
dependency for one nightly image is not worth the build weight). So:

- **In-app download: real PNG** (canvas rasterises the SVG on the device).
- **Telegram: the SVG sent as a document** (`sendDocument`) with a text
  caption. It opens as an image on the phone and can be saved to the
  gallery; it is not a photo in the chat.
- **Email: the SVG attached**, with the figures also rendered as an HTML
  table in the body (readable in every mail client).

If the boss later wants true PNGs in Telegram/email, the follow-up is to
add `@resvg/resvg-js` (WASM, no native build) and rasterise the same SVG
string server-side — the renderer and route are already structured for it
(one function swap in `boss-nightly.server.ts`).

## Figures in the image

Same definitions as the daily screens and the Insights facts: completed
sales only (returned excluded); cash collected = sum of `paid` (cash +
down payments); partner receivable = sum of `total − paid` on installment
sales; expenses = approved only; profit = sale price minus purchase cost;
stock = current in-stock count and cost value. The image is labelled with
the Dhaka date and notes that sales after the send time appear in the next
night's summary.

## Files

- `src/lib/boss-nightly.ts` — pure: summary type, settings parse/defaults,
  channel-ready logic, SVG renderer, text caption, PNG download.
- `src/lib/boss-nightly.server.ts` — DB fetch + Telegram `sendDocument` +
  Resend email senders.
- `src/routes/api/boss-nightly.ts` — Vercel Cron GET route.
- `src/lib/nightly-admin-auth.server.ts` — super_admin session auth for
  the Settings endpoints (Bearer session token → `auth.getUser` →
  `user_roles`; never trusts a client role claim).
- `src/routes/api/boss-nightly-status.ts` — GET readiness (booleans only).
- `src/routes/api/boss-nightly-test.ts` — POST test send (today, force).
- `src/routes/_authenticated/settings.tsx` — Nightly summary card
  (super_admin only: status panel + save + test send + last test).
- `drizzle/migrations/0058_boss_nightly_settings.sql` — settings columns.
- `src/test/boss-nightly.test.ts` — pure-part tests.
- `src/test/boss-nightly-admin.test.ts` — status/test endpoint tests.
