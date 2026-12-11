/**
 * Minimal Web Push sender (server-only) — RFC 8030 + RFC 8291
 * (aes128gcm payload encryption) + RFC 8292 (VAPID), implemented on
 * Node's built-in crypto so no extra dependency/lockfile change is
 * needed. Only ever imported from server routes.
 *
 * Keys: VAPID public key is the 65-byte uncompressed P-256 point,
 * base64url; the private key is the 32-byte scalar, base64url — the
 * exact format `npx web-push generate-vapid-keys` prints.
 */
import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign as cryptoSign,
} from "node:crypto";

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

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/**
 * Encrypt a push payload for one subscription (RFC 8291, single
 * record, aes128gcm). Returns the full request body:
 * salt(16) | record-size(4) | key-id-length(1) | sender public key(65)
 * | ciphertext.
 */
export function encryptPushPayload(
  payload: Buffer,
  subscription: Pick<PushSubscriptionKeys, "p256dh" | "auth">,
  opts: { salt?: Buffer; senderKeys?: { privateKey: Buffer; publicKey: Buffer } } = {},
): Buffer {
  const uaPublic = base64UrlToBuffer(subscription.p256dh);
  const authSecret = base64UrlToBuffer(subscription.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid p256dh key");
  }
  const ecdh = createECDH("prime256v1");
  let asPublic: Buffer;
  if (opts.senderKeys) {
    ecdh.setPrivateKey(opts.senderKeys.privateKey);
    asPublic = opts.senderKeys.publicKey;
  } else {
    asPublic = ecdh.generateKeys();
  }
  const sharedSecret = ecdh.computeSecret(uaPublic);

  // RFC 8291 §3.3: combine ECDH secret with the auth secret.
  const prkKey = hmac(authSecret, sharedSecret);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info", "utf8"),
    Buffer.from([0]),
    uaPublic,
    asPublic,
  ]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])])).subarray(0, 32);

  const salt = opts.salt ?? randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: aes128gcm", "utf8"), Buffer.from([0, 1])]),
  ).subarray(0, 16);
  const nonce = hmac(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: nonce", "utf8"), Buffer.from([0, 1])]),
  ).subarray(0, 12);

  // Single record: payload + 0x02 end-of-record delimiter (RFC 8188).
  const plaintext = Buffer.concat([payload, Buffer.from([2])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, ciphertext]);
}

/** VAPID Authorization header value for one push endpoint (RFC 8292). */
export function vapidAuthorizationHeader(endpoint: string, vapid: VapidConfig): string {
  const audience = new URL(endpoint).origin;
  const header = bufferToBase64Url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = bufferToBase64Url(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
        sub: vapid.subject,
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;
  const publicKey = base64UrlToBuffer(vapid.publicKey);
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw new Error("Invalid VAPID public key");
  }
  const key = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: vapid.privateKey,
      x: bufferToBase64Url(publicKey.subarray(1, 33)),
      y: bufferToBase64Url(publicKey.subarray(33, 65)),
    },
    format: "jwk",
  });
  const signature = cryptoSign("sha256", Buffer.from(signingInput), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${bufferToBase64Url(signature)}, k=${vapid.publicKey}`;
}

export type PushSendResult =
  { ok: true; status: number } | { ok: false; status: number; gone: boolean; error?: string };

/**
 * Send one encrypted push. `gone` (404/410) means the subscription is
 * dead and the caller should delete the stored row. Never throws for
 * an HTTP error status; network failures come back as status 0.
 */
export async function sendWebPush(
  subscription: PushSubscriptionKeys,
  payload: string,
  vapid: VapidConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<PushSendResult> {
  let body: Buffer;
  let authorization: string;
  try {
    body = encryptPushPayload(Buffer.from(payload, "utf8"), subscription);
    authorization = vapidAuthorizationHeader(subscription.endpoint, vapid);
  } catch (e) {
    return { ok: false, status: 0, gone: false, error: e instanceof Error ? e.message : "encrypt" };
  }
  try {
    const res = await fetchImpl(subscription.endpoint, {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: "86400",
        Urgency: "high",
      },
      body: new Uint8Array(body),
    });
    if (res.ok) return { ok: true, status: res.status };
    return { ok: false, status: res.status, gone: res.status === 404 || res.status === 410 };
  } catch (e) {
    return { ok: false, status: 0, gone: false, error: e instanceof Error ? e.message : "network" };
  }
}
