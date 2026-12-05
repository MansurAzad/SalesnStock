/**
 * Server-side auth for the nightly-settings admin endpoints
 * (`/api/boss-nightly-status`, `/api/boss-nightly-test`).
 *
 * Same pattern as `/api/insights`: the caller sends its Supabase session
 * as a Bearer token, the token is verified with `auth.getUser`, and the
 * role is read from `user_roles` — never from anything the client claims.
 * Only `super_admin` may manage the nightly summary; every other role,
 * every error, and every missing token fails closed with 401/403.
 *
 * This module is server-only (`.server.ts`): it must never be imported
 * from client code.
 */
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";

/** Returns the signed-in super_admin's user id, or a 401/403 Response. */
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
    return new Response("Nightly settings are only for Super Admin", { status: 403 });
  }
  if (!roleRows.some((r) => r.role === "super_admin")) {
    return new Response("Nightly settings are only for Super Admin", { status: 403 });
  }
  return u.user.id;
}
