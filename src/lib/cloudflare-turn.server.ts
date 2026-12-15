/**
 * Cloudflare Realtime TURN (server-only).
 *
 * The TURN key (TURN_KEY_ID + TURN_KEY_API_TOKEN, set in Vercel env)
 * never leaves the server: for each live call we exchange it for
 * short-lived ICE credentials from Cloudflare and hand only those to
 * the two call participants (the /api/ice-servers route already gates
 * on a live call the requester is a party to).
 *
 * Every failure path returns null so the caller falls back to the
 * previous behaviour (legacy static TURN env, else STUN-only) — a
 * Cloudflare hiccup or a missing/wrong key must never break the
 * audio/video calls that work today. Secrets are never logged.
 */
import {
  DEFAULT_ICE_SERVERS,
  hasTurnServer,
  shapeIceServers,
  type IceServerConfig,
} from "@/lib/chat-call";

/** Credential lifetime: comfortably longer than any staff call. */
export const CLOUDFLARE_TURN_TTL_SECONDS = 4 * 60 * 60;

const CLOUDFLARE_TURN_TIMEOUT_MS = 3500;

export interface CloudflareTurnEnv {
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}

type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Fetch short-lived Cloudflare ICE servers. Returns DEFAULT STUN +
 * Cloudflare STUN/TURN entries, or null when unconfigured, unreachable,
 * rejected, or malformed (no usable TURN entry with credentials).
 */
export async function cloudflareIceServers(
  env: CloudflareTurnEnv,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<IceServerConfig[] | null> {
  const keyId = env.TURN_KEY_ID?.trim();
  const apiToken = env.TURN_KEY_API_TOKEN?.trim();
  if (!keyId || !apiToken) return null;

  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: CLOUDFLARE_TURN_TTL_SECONDS }),
        signal: AbortSignal.timeout(CLOUDFLARE_TURN_TIMEOUT_MS),
      },
    );
  } catch {
    console.error("[ice-servers] Cloudflare TURN request failed (network/timeout)");
    return null;
  }
  if (!res.ok) {
    // Status only — never log the key, token, or response body.
    console.error(`[ice-servers] Cloudflare TURN rejected credentials request: HTTP ${res.status}`);
    return null;
  }

  const shaped = shapeIceServers(await res.json().catch(() => null));
  if (!hasTurnServer(shaped)) {
    console.error("[ice-servers] Cloudflare TURN response had no usable TURN entry");
    return null;
  }
  // Keep our proven multi-STUN list first, then Cloudflare's entries
  // (its STUN + TURN on 3478/5349/443/80 for blocked-port networks).
  return [...DEFAULT_ICE_SERVERS, ...shaped];
}
