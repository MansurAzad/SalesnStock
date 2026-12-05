-- 0058 — boss nightly summary settings (Phase 3)
-- Nightly delivery settings live on the single app_settings row (id = 1),
-- following the 0032 staff-access pattern. The Telegram bot token is
-- deliberately NOT a column: app_settings is readable by every signed-in
-- user ("read settings" policy), so the token stays in the
-- TELEGRAM_BOT_TOKEN env var (same as the due-reminder worker). Only the
-- chat id, email address, toggles and send time are stored here.
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS nightly_time text NOT NULL DEFAULT '22:00',
  ADD COLUMN IF NOT EXISTS nightly_email text,
  ADD COLUMN IF NOT EXISTS nightly_telegram_chat_id text,
  ADD COLUMN IF NOT EXISTS nightly_email_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS nightly_telegram_enabled boolean NOT NULL DEFAULT false;

-- Send time is a Dhaka "HH:MM" 24-hour value.
ALTER TABLE public.app_settings
  DROP CONSTRAINT IF EXISTS app_settings_nightly_time_check;
ALTER TABLE public.app_settings
  ADD CONSTRAINT app_settings_nightly_time_check
  CHECK (nightly_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
