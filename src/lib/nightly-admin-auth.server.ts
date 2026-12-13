/**
 * Server-side auth for the nightly-settings admin endpoints
 * (`/api/boss-nightly-status`, `/api/boss-nightly-test`).
 *
 * Same pattern as `/api/insights`: the caller sends its Supabase session
 * as a Bearer token, the token is verified with `auth.getUser`, and the
 * role is read from `user_roles` — never from anything the client claims.
 * Only `super_admin` and `owner` may manage the nightly summary; every
 * other role, every error, and every missing token fails closed with
 * 401/403. The owner is allowed because the nightly summary is the
 * boss's own delivery — they may set their own email/chat id and
 * test-send, and nothing else (migration 0060: set_nightly_settings).
 *
 * This module is server-only (`.server.ts`): it must never be imported
 * from client code.
 */
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";

/**
 * Returns the signed-in super_admin's user id, or a 401/403 Response.
 * Stricter than authenticateNightlyAdmin: the owner is NOT admitted
 * (nightly report generation, /api/nightly-reports/run, is a Super
 * Admin operation — combined files are super_admin-only in 0086).
 */
export async function authenticateSuperAdmin(request: Request): Promise<string | Response> {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return new Response("Sign in required", { status: 401 });
  const sb = createClient<Database>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: u } = await sb.auth.getUser(token);
  if (!u.user) return new Response("Sign in required", { status: 401 });
  const { data: roleRows, error: rolesError } = await sb
    .from("user_roles")
    .select("role")
    .eq("user_id", u.user.id);
  if (rolesError || !roleRows?.some((r) => r.role === "super_admin")) {
    return new Response("Only Super Admin can do this", { status: 403 });
  }
  return u.user.id;
}

/** Returns the signed-in super_admin's or owner's user id, or a 401/403 Response. */
export async function authenticateNightlyAdmin(request: Request): Promise<string | Response> {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return new Response("Sign in required", { status: 401 });

  const sb = createClient<Database>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: u } = await sb.auth.getUser(token);
  if (!u.user) return new Response("Sign in required", { status: 401 });

  // user_roles is readable for one's own rows ("read own or hq roles",
  // 0000:209), so this query works for every signed-in user. Fail closed.
  const { data: roleRows, error: rolesError } = await sb
    .from("user_roles")
    .select("role")
    .eq("user_id", u.user.id);
  if (rolesError || !roleRows) {
    return new Response("Nightly settings are only for Super Admin and Owner", { status: 403 });
  }
  if (!roleRows.some((r) => r.role === "super_admin" || r.role === "owner")) {
    return new Response("Nightly settings are only for Super Admin and Owner", { status: 403 });
  }
  return u.user.id;
}

/**
 * Any signed-in user + their roles. Used by /api/nightly-catchup:
 * generation itself is safe for any staff trigger (files stay
 * RLS-scoped), while the Telegram summary leg additionally checks
 * the roles server-side.
 */
export async function authenticateAnyUser(
  request: Request,
): Promise<{ userId: string; roles: string[] } | Response> {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return new Response("Sign in required", { status: 401 });
  const sb = createClient<Database>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: u } = await sb.auth.getUser(token);
  if (!u.user) return new Response("Sign in required", { status: 401 });
  const { data: roleRows } = await sb.from("user_roles").select("role").eq("user_id", u.user.id);
  return { userId: u.user.id, roles: (roleRows ?? []).map((r) => r.role as string) };
}
