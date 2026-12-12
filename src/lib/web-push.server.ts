/**
 * Web Push sender (server-only) using the proven `web-push` package
 * (RFC 8030 + 8291 aes128gcm + 8292 VAPID). This replaced a
 * hand-rolled implementation after the first real-phone test
 * delivered nothing and failed silently — the library is the same
 * code path most production PWAs use, and its errors carry the push
 * service's HTTP status so failures are diagnosable.
 *
 * Keys: VAPID public key is the 65-byte uncompressed P-256 point,
 * base64url; the private key is the 32-byte scalar, base64url — the
 * exact format `npx web-push generate-vapid-keys` prints.
 */
import { sendNotification } from "web-push";

export interface PushSubscriptionKeys {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export function base64UrlToBuffer(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

export function bufferToBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Strip whitespace and one pair of surrounding quotes (common Vercel paste mistake). */
export function cleanEnvValue(value: string | undefined): string {
  let v = (value ?? "").trim();
  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

/**
 * Validate VAPID config shape before sending so a swapped/truncated
 * key is reported as a config error, not a mysterious push failure.
 * Returns a plain problem description, or null when usable.
 */
export function vapidProblem(vapid: VapidConfig): string | null {
  let publicKey: Buffer;
  let privateKey: Buffer;
  try {
    publicKey = base64UrlToBuffer(vapid.publicKey);
    privateKey = base64UrlToBuffer(vapid.privateKey);
  } catch {
    return "VAPID keys are not valid base64url";
  }
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    return "VAPID public key has the wrong shape (expected the long Public Key from generate-vapid-keys)";
  }
  if (privateKey.length !== 32) {
    return "VAPID private key has the wrong shape (expected the Private Key from generate-vapid-keys)";
  }
  if (!/^(mailto:|https:\/\/)/.test(vapid.subject)) {
    return "VAPID subject must start with mailto: or https://";
  }
  return null;
}

/** Accept a bare email as subject by prefixing mailto:. */
export function normalizeVapidSubject(raw: string): string {
  const subject = cleanEnvValue(raw) || "mailto:admin@firoza.com";
  if (/^[^\s@:]+@[^\s@]+$/.test(subject)) return `mailto:${subject}`;
  return subject;
}

export type PushSendResult =
  { ok: true; status: number } | { ok: false; status: number; gone: boolean; error?: string };

export interface PushSendOptions {
  /** Seconds the push service may hold the message (calls: ~45). */
  ttlSeconds?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
}

type Sender = (
  subscription: PushSubscriptionKeys,
  payload: string,
  vapid: VapidConfig,
  options?: PushSendOptions,
) => Promise<{ statusCode: number }>;

const defaultSender: Sender = async (subscription, payload, vapid, options) => {
  const res = await sendNotification(
    {
      endpoint: subscription.endpoint,
      keys: { p256dh: subscription.p256dh, auth: subscription.auth },
    },
    payload,
    {
      TTL: options?.ttlSeconds ?? 86400,
      urgency: options?.urgency ?? "high",
      vapidDetails: {
        subject: vapid.subject,
        publicKey: vapid.publicKey,
        privateKey: vapid.privateKey,
      },
    },
  );
  return { statusCode: res.statusCode };
};

/**
 * Send one encrypted push. `gone` means the subscription can never
 * succeed again and the caller should delete the stored row:
 * 404/410 (endpoint dead) and 401/403 (subscription bound to a
 * different VAPID key — M8; the device re-subscribes and re-saves
 * on next app open via ensurePushSubscription). Never throws;
 * failures carry the push service status (0 = network/config).
 */
export async function sendWebPush(
  subscription: PushSubscriptionKeys,
  payload: string,
  vapid: VapidConfig,
  sender: Sender = defaultSender,
  options?: PushSendOptions,
): Promise<PushSendResult> {
  const problem = vapidProblem(vapid);
  if (problem) return { ok: false, status: 0, gone: false, error: problem };
  try {
    const res = await sender(subscription, payload, vapid, options);
    return { ok: true, status: res.statusCode };
  } catch (e) {
    const err = e as { statusCode?: number; body?: string; message?: string };
    const status = typeof err.statusCode === "number" ? err.statusCode : 0;
    const detail = (err.body || err.message || "push send failed").slice(0, 300);
    return { ok: false, status, gone: [401, 403, 404, 410].includes(status), error: detail };
  }
}
