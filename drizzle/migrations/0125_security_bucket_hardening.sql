-- 0125: storage bucket hardening (security audit, 2027-01-01).
--
-- Findings on the live project before this migration:
--   * 'avatars' was public = true, although migration 0084 created it
--     private and the client only ever uses 1-hour signed URLs
--     (src/lib/avatar.ts). Public means anyone with a path can read a
--     staff photo without signing in. Restore private.
--   * 'chat-media' and 'chat-voice' had no file_size_limit and no
--     allowed_mime_types (created by hand in the Dashboard, see
--     migrations 0061/0066). The client caps chat files at 20 MB and
--     blocks web-page/script/executable types (src/lib/chat.ts);
--     enforce the same ceiling server-side so a direct API upload
--     cannot bypass it.
--
-- Idempotent: safe to run twice. Guarded for bare-Postgres test DBs
-- without a storage schema (live Supabase always has one), following
-- the pattern of migrations 0084/0085/0086/0118. No table, policy,
-- money or stock behaviour changes.

DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE $sql$
      INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      VALUES ('avatars', 'avatars', false, 2097152,
              ARRAY['image/jpeg', 'image/png', 'image/webp'])
      ON CONFLICT (id) DO UPDATE
        SET public = false,
            file_size_limit = 2097152,
            allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp']
    $sql$;

    EXECUTE $sql$
      INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      VALUES ('chat-media', 'chat-media', false, 20971520,
              ARRAY[
                'image/jpeg', 'image/png', 'image/webp', 'image/gif',
                'image/heic', 'image/heif', 'image/avif', 'image/bmp',
                'video/mp4', 'video/webm', 'video/quicktime',
                'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4',
                'audio/x-m4a', 'audio/webm',
                'application/pdf',
                'application/msword',
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                'application/vnd.ms-excel',
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'application/vnd.ms-powerpoint',
                'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                'text/plain', 'text/csv',
                'application/zip', 'application/x-zip-compressed'
              ])
      ON CONFLICT (id) DO UPDATE
        SET public = false,
            file_size_limit = 20971520,
            allowed_mime_types = ARRAY[
                'image/jpeg', 'image/png', 'image/webp', 'image/gif',
                'image/heic', 'image/heif', 'image/avif', 'image/bmp',
                'video/mp4', 'video/webm', 'video/quicktime',
                'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4',
                'audio/x-m4a', 'audio/webm',
                'application/pdf',
                'application/msword',
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                'application/vnd.ms-excel',
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'application/vnd.ms-powerpoint',
                'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                'text/plain', 'text/csv',
                'application/zip', 'application/x-zip-compressed'
              ]
    $sql$;

    -- Voice notes are recorded in the browser as audio/webm (often
    -- with a codecs parameter) or audio/mp4 on Safari. The wildcard
    -- keeps every browser's audio container working while still
    -- refusing non-audio uploads; the 20 MB cap matches the client.
    EXECUTE $sql$
      INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      VALUES ('chat-voice', 'chat-voice', false, 20971520,
              ARRAY['audio/*'])
      ON CONFLICT (id) DO UPDATE
        SET public = false,
            file_size_limit = 20971520,
            allowed_mime_types = ARRAY['audio/*']
    $sql$;
  END IF;
END $$;
