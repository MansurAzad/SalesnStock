import {
  createDecipheriv,
  createECDH,
  createHmac,
  createPublicKey,
  randomBytes,
  verify,
} from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { buildChatPushPayload, chatPushPreview } from "@/lib/push-content";
import {
  resolvePushUiState,
  subscriptionToRow,
  syncAppBadge,
  urlBase64ToUint8Array,
} from "@/lib/push";
import {
  base64UrlToBuffer,
  bufferToBase64Url,
  encryptPushPayload,
  sendWebPush,
  vapidAuthorizationHeader,
} from "@/lib/web-push.server";

describe("chat push payload", () => {
  it("direct text: sender is the title, preview is the body", () => {
    const payload = buildChatPushPayload({
      conversationId: "conv-1",
      conversationKind: "direct",
      conversationTitle: null,
      senderName: "Rahim",
      message: { kind: "text", body: "  Stock   eseche  " },
      badgeCount: 3,
    });
    expect(payload.title).toBe("Rahim");
    expect(payload.body).toBe("Stock eseche");
    expect(payload.tag).toBe("chat-conv-1");
    expect(payload.url).toBe("/?chat=conv-1");
    expect(payload.badgeCount).toBe(3);
  });

  it("group voice: group is the title, sender prefixes a voice label", () => {
    const payload = buildChatPushPayload({
      conversationId: "g1",
      conversationKind: "group",
      conversationTitle: "TECNO Team",
      senderName: "Karim",
      message: { kind: "voice", voice_seconds: 65 },
      badgeCount: 0,
    });
    expect(payload.title).toBe("TECNO Team");
    expect(payload.body).toContain("Karim:");
    expect(payload.body).toContain("ভয়েস মেসেজ (1:05)");
  });

  it("image/file previews never leak a storage path", () => {
    expect(chatPushPreview({ kind: "image" })).toContain("ছবি");
    expect(chatPushPreview({ kind: "file", file_name: "price-list.pdf" })).toContain(
      "price-list.pdf",
    );
    expect(chatPushPreview({ kind: "file" })).toContain("ফাইল");
  });

  it("long text is truncated", () => {
    const preview = chatPushPreview({ kind: "text", body: "x".repeat(500) });
    expect(preview.length).toBeLessThanOrEqual(120);
    expect(preview.endsWith("…")).toBe(true);
  });
});

describe("push UI state", () => {
  const base = {
    supported: true,
    configured: true,
    permission: "default" as const,
    hasSubscription: false,
    dismissedAtMs: null,
    nowMs: 1_000_000_000_000,
  };
  it("unsupported / unconfigured / blocked / enabled", () => {
    expect(resolvePushUiState({ ...base, supported: false })).toBe("unsupported");
    expect(resolvePushUiState({ ...base, configured: false })).toBe("unconfigured");
    expect(resolvePushUiState({ ...base, permission: "denied" })).toBe("blocked");
    expect(resolvePushUiState({ ...base, permission: "granted", hasSubscription: true })).toBe(
      "enabled",
    );
    expect(resolvePushUiState({ ...base, permission: "granted" })).toBe("prompt");
  });

  it("dismissal silences the prompt for 30 days only", () => {
    const day = 24 * 60 * 60 * 1000;
    expect(resolvePushUiState({ ...base, dismissedAtMs: base.nowMs - day })).toBe("dismissed");
    expect(resolvePushUiState({ ...base, dismissedAtMs: base.nowMs - 31 * day })).toBe("prompt");
  });
});

describe("subscription row shaping", () => {
  it("maps endpoint + keys, truncates user agent", () => {
    const row = subscriptionToRow(
      "user-1",
      { endpoint: "https://push.example/abc", keys: { p256dh: "P", auth: "A" } },
      "x".repeat(500),
    );
    expect(row).toMatchObject({ user_id: "user-1", endpoint: "https://push.example/abc" });
    expect(row?.user_agent).toHaveLength(300);
  });

  it("rejects incomplete subscriptions", () => {
    expect(subscriptionToRow("u", { endpoint: "https://x" }, "")).toBeNull();
    expect(
      subscriptionToRow("", { endpoint: "https://x", keys: { p256dh: "P", auth: "A" } }, ""),
    ).toBeNull();
  });

  it("urlBase64ToUint8Array round-trips", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252]);
    const encoded = bufferToBase64Url(Buffer.from(bytes));
    expect([...urlBase64ToUint8Array(encoded)]).toEqual([...bytes]);
  });
});

describe("app badge sync", () => {
  it("sets and clears, and stays silent when unsupported", async () => {
    const setAppBadge = vi.fn(async () => undefined);
    const clearAppBadge = vi.fn(async () => undefined);
    const nav = { setAppBadge, clearAppBadge } as unknown as Navigator;
    await syncAppBadge(5, nav);
    expect(setAppBadge).toHaveBeenCalledWith(5);
    await syncAppBadge(0, nav);
    expect(clearAppBadge).toHaveBeenCalled();
    await expect(syncAppBadge(3, {} as Navigator)).resolves.toBeUndefined();
    await expect(syncAppBadge(3, undefined)).resolves.toBeUndefined();
  });
});

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** Receiver-side decrypt (RFC 8291 inverse) to prove the sender math. */
function decryptPushPayload(
  body: Buffer,
  receiverPrivate: Buffer,
  receiverPublic: Buffer,
  authSecret: Buffer,
): string {
  const salt = body.subarray(0, 16);
  const idLength = body[20]!;
  const asPublic = body.subarray(21, 21 + idLength);
  const ciphertext = body.subarray(21 + idLength);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(receiverPrivate);
  const shared = ecdh.computeSecret(asPublic);
  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info"),
    Buffer.from([0]),
    receiverPublic,
    asPublic,
  ]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])])).subarray(0, 32);
  const prk = hmac(salt, ikm);
  const cek = hmac(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: aes128gcm"), Buffer.from([0, 1])]),
  ).subarray(0, 16);
  const nonce = hmac(
    prk,
    Buffer.concat([Buffer.from("Content-Encoding: nonce"), Buffer.from([0, 1])]),
  ).subarray(0, 12);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plaintext = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  // Strip the 0x02 delimiter and any zero padding after it.
  let end = plaintext.length - 1;
  while (end >= 0 && plaintext[end] === 0) end--;
  expect(plaintext[end]).toBe(2);
  return plaintext.subarray(0, end).toString("utf8");
}

describe("web push protocol", () => {
  it("encrypts a payload the receiver can decrypt (aes128gcm)", () => {
    const receiver = createECDH("prime256v1");
    const receiverPublic = receiver.generateKeys();
    const authSecret = randomBytes(16);
    const payload = JSON.stringify({ title: "Rahim", body: "ভয়েস মেসেজ" });
    const body = encryptPushPayload(Buffer.from(payload), {
      p256dh: bufferToBase64Url(receiverPublic),
      auth: bufferToBase64Url(authSecret),
    });
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(decryptPushPayload(body, receiver.getPrivateKey(), receiverPublic, authSecret)).toBe(
      payload,
    );
  });

  it("builds a verifiable VAPID authorization header", () => {
    const keys = createECDH("prime256v1");
    const publicKey = keys.generateKeys();
    const vapid = {
      publicKey: bufferToBase64Url(publicKey),
      privateKey: bufferToBase64Url(keys.getPrivateKey()),
      subject: "mailto:admin@example.com",
    };
    const header = vapidAuthorizationHeader("https://fcm.googleapis.com/fcm/send/abc", vapid);
    const match = header.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=(.+)$/);
    expect(match).not.toBeNull();
    const [, h, claims, signature, k] = match!;
    expect(k).toBe(vapid.publicKey);
    const decoded = JSON.parse(base64UrlToBuffer(claims!).toString("utf8")) as {
      aud: string;
      sub: string;
      exp: number;
    };
    expect(decoded.aud).toBe("https://fcm.googleapis.com");
    expect(decoded.sub).toBe("mailto:admin@example.com");
    expect(decoded.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    const publicJwk = {
      kty: "EC",
      crv: "P-256",
      x: bufferToBase64Url(publicKey.subarray(1, 33)),
      y: bufferToBase64Url(publicKey.subarray(33, 65)),
    };
    const ok = verify(
      "sha256",
      Buffer.from(`${h}.${claims}`),
      { key: createPublicKey({ key: publicJwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
      base64UrlToBuffer(signature!),
    );
    expect(ok).toBe(true);
  });

  it("sendWebPush reports gone subscriptions for pruning", async () => {
    const receiver = createECDH("prime256v1");
    const receiverPublic = receiver.generateKeys();
    const vapidKeys = createECDH("prime256v1");
    const vapidPublic = vapidKeys.generateKeys();
    const fetchImpl = vi.fn(async () => new Response(null, { status: 410 }));
    const result = await sendWebPush(
      {
        endpoint: "https://push.example/dead",
        p256dh: bufferToBase64Url(receiverPublic),
        auth: bufferToBase64Url(randomBytes(16)),
      },
      "{}",
      {
        publicKey: bufferToBase64Url(vapidPublic),
        privateKey: bufferToBase64Url(vapidKeys.getPrivateKey()),
        subject: "mailto:admin@example.com",
      },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toMatchObject({ ok: false, status: 410, gone: true });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)["Content-Encoding"]).toBe("aes128gcm");
  });
});
