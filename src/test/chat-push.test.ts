import { createECDH, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { buildChatPushPayload, chatPushPreview } from "@/lib/push-content";
import {
  applicationServerKeyMatches,
  isMissingSavePushRpcError,
  pushBannerVisible,
  pushErrorGuidanceKey,
  resolvePushUiState,
  shapePushTestResult,
  subscriptionToRow,
  syncAppBadge,
  urlBase64ToUint8Array,
} from "@/lib/push";
import {
  bufferToBase64Url,
  cleanEnvValue,
  normalizeVapidSubject,
  sendWebPush,
  vapidProblem,
} from "@/lib/web-push.server";

// Node's ECDH getPrivateKey() drops leading zero bytes, so ~1 in 256
// generated scalars come back 31 bytes (rarely 30). Real VAPID keys
// from generate-vapid-keys are always the full 32-byte scalar, so
// pad test keys the same way instead of flaking on a short scalar.
function paddedPrivateKey(keys: ReturnType<typeof createECDH>): string {
  const raw = keys.getPrivateKey();
  const padded = raw.length === 32 ? raw : Buffer.concat([Buffer.alloc(32 - raw.length), raw]);
  return bufferToBase64Url(padded);
}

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

  it("banner hides once enabled and saved; shows only when action is needed", () => {
    const diag = { savedInDb: true, lastError: null } as const;
    // Always-on: enabled + saved -> nothing visible (no text/buttons).
    expect(pushBannerVisible({ ...diag, state: "enabled" })).toBe(false);
    // Granted but not saved / unknown / repair error -> visible to fix.
    expect(pushBannerVisible({ ...diag, state: "enabled", savedInDb: false })).toBe(true);
    expect(pushBannerVisible({ ...diag, state: "enabled", savedInDb: null })).toBe(true);
    expect(pushBannerVisible({ ...diag, state: "enabled", lastError: "boom" })).toBe(true);
    // Action-needed states stay visible; inert states stay hidden.
    expect(pushBannerVisible({ ...diag, state: "prompt" })).toBe(true);
    expect(pushBannerVisible({ ...diag, state: "blocked" })).toBe(true);
    expect(pushBannerVisible({ ...diag, state: "unsupported" })).toBe(false);
    expect(pushBannerVisible({ ...diag, state: "unconfigured" })).toBe(false);
    expect(pushBannerVisible({ ...diag, state: "dismissed" })).toBe(false);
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

describe("vapid config validation", () => {
  const keys = createECDH("prime256v1");
  const publicKey = bufferToBase64Url(keys.generateKeys());
  const privateKey = paddedPrivateKey(keys);

  it("accepts a generated key pair", () => {
    expect(vapidProblem({ publicKey, privateKey, subject: "mailto:admin@example.com" })).toBeNull();
  });

  it("catches swapped/truncated keys and bad subjects", () => {
    expect(
      vapidProblem({ publicKey: privateKey, privateKey, subject: "mailto:a@b.com" }),
    ).toContain("public key");
    expect(vapidProblem({ publicKey, privateKey: publicKey, subject: "mailto:a@b.com" })).toContain(
      "private key",
    );
    expect(vapidProblem({ publicKey, privateKey, subject: "admin" })).toContain("subject");
  });

  it("accepts a scalar with a leading zero byte, rejects the unpadded form", () => {
    // Deterministic version of the ~1-in-256 generated-key flake:
    // a 32-byte scalar starting with 0x00 is a valid VAPID private
    // key; the same scalar without the leading zero (31 bytes, what
    // Node ECDH returns) is not the generate-vapid-keys format.
    const scalar = Buffer.concat([Buffer.alloc(1), Buffer.alloc(31, 7)]);
    expect(
      vapidProblem({
        publicKey,
        privateKey: bufferToBase64Url(scalar),
        subject: "mailto:a@b.com",
      }),
    ).toBeNull();
    expect(
      vapidProblem({
        publicKey,
        privateKey: bufferToBase64Url(scalar.subarray(1)),
        subject: "mailto:a@b.com",
      }),
    ).toContain("private key");
  });

  it("cleans quoted env values and normalizes bare-email subjects", () => {
    expect(cleanEnvValue('  "abc" ')).toBe("abc");
    expect(cleanEnvValue("'abc'")).toBe("abc");
    expect(normalizeVapidSubject("admin@firoza.com")).toBe("mailto:admin@firoza.com");
    expect(normalizeVapidSubject("")).toBe("mailto:admin@firoza.com");
  });
});

describe("sendWebPush (web-push library)", () => {
  const receiver = createECDH("prime256v1");
  const receiverPublic = receiver.generateKeys();
  const vapidKeys = createECDH("prime256v1");
  const vapid = {
    publicKey: bufferToBase64Url(vapidKeys.generateKeys()),
    privateKey: paddedPrivateKey(vapidKeys),
    subject: "mailto:admin@example.com",
  };
  const sub = {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: bufferToBase64Url(receiverPublic),
    auth: bufferToBase64Url(randomBytes(16)),
  };

  it("reports success status", async () => {
    const result = await sendWebPush(sub, "{}", vapid, async () => ({ statusCode: 201 }));
    expect(result).toEqual({ ok: true, status: 201 });
  });

  it("reports gone subscriptions for pruning", async () => {
    const result = await sendWebPush(sub, "{}", vapid, async () => {
      throw Object.assign(new Error("gone"), { statusCode: 410, body: "unsubscribed" });
    });
    expect(result).toMatchObject({ ok: false, status: 410, gone: true });
  });

  it("surfaces 401 VAPID rejection with detail", async () => {
    const result = await sendWebPush(sub, "{}", vapid, async () => {
      throw Object.assign(new Error("unauthorized"), { statusCode: 401, body: "bad vapid" });
    });
    expect(result).toMatchObject({ ok: false, status: 401, gone: true, error: "bad vapid" });
  });

  it("refuses invalid VAPID config before sending", async () => {
    const sender = vi.fn(async () => ({ statusCode: 201 }));
    const result = await sendWebPush(sub, "{}", { ...vapid, privateKey: "AAAA" }, sender);
    expect(result.ok).toBe(false);
    expect(sender).not.toHaveBeenCalled();
  });
});

describe("subscription key matching", () => {
  it("matches only the same applicationServerKey", () => {
    const keys = createECDH("prime256v1");
    const publicKey = keys.generateKeys();
    const encoded = bufferToBase64Url(publicKey);
    expect(applicationServerKeyMatches(publicKey, encoded)).toBe(true);
    expect(applicationServerKeyMatches(new Uint8Array(publicKey), encoded)).toBe(true);
    const other = createECDH("prime256v1").generateKeys();
    expect(applicationServerKeyMatches(other, encoded)).toBe(false);
    expect(applicationServerKeyMatches(null, encoded)).toBe(false);
  });
});

describe("push test result shaping", () => {
  it("shapes a full result and defaults junk safely", () => {
    expect(
      shapePushTestResult({
        ok: true,
        configured: true,
        subscriptions: 2,
        sent: 1,
        failed: 1,
        attempts: [{ host: "fcm.googleapis.com", ok: false, status: 401, error: "bad" }],
      }),
    ).toMatchObject({ ok: true, subscriptions: 2, sent: 1, attempts: [{ status: 401 }] });
    expect(shapePushTestResult(null)).toEqual({
      ok: false,
      configured: false,
      subscriptions: 0,
      sent: 0,
      failed: 0,
      attempts: [],
    });
    expect(
      shapePushTestResult({ configured: false, missing: ["VAPID_PRIVATE_KEY"] }).missing,
    ).toEqual(["VAPID_PRIVATE_KEY"]);
  });
});

describe("save_push_subscription RPC fallback + error guidance", () => {
  it("detects the not-yet-applied RPC (PGRST202 / schema cache)", () => {
    expect(isMissingSavePushRpcError({ code: "PGRST202", message: "x" })).toBe(true);
    expect(
      isMissingSavePushRpcError({
        code: null,
        message: "Could not find the function public.save_push_subscription in the schema cache",
      }),
    ).toBe(true);
    expect(isMissingSavePushRpcError({ code: "42501", message: "Sign in required" })).toBe(false);
    expect(isMissingSavePushRpcError({ message: "network error" })).toBe(false);
  });

  it("translates the shared-browser RLS error into plain guidance", () => {
    expect(
      pushErrorGuidanceKey(
        'new row violates row-level security policy (USING expression) for table "push_subscriptions"',
      ),
    ).toContain("another account");
    expect(pushErrorGuidanceKey("network error")).toBeNull();
  });
});
