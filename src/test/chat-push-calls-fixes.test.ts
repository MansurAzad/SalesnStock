// Chat/push/calls/PWA client fixes (H3-H5, H7, M1-M6, M8-M9 + lows):
// pure-helper coverage for the new guards. Behaviour that needs a
// browser/phone (mic tap, SW click, realtime delivery) is verified
// by the wiring + these decision functions.
import { readFileSync } from "node:fs";
import { createECDH } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  ACCEPTED_CALL_MAX_AGE_MS,
  iceRequestDecision,
  isStaleAcceptedCall,
  type ChatCall,
} from "@/lib/chat-call";
import { compareMessages } from "@/lib/chat";
import { serviceWorkerReady, syncAppBadge } from "@/lib/push";
import { checkPushRate, claimPushSend, resetPushDedupeForTests } from "@/lib/push-server.server";
import { bufferToBase64Url, sendWebPush } from "@/lib/web-push.server";

// Pad ECDH private keys to the full 32-byte VAPID scalar: Node drops
// leading zero bytes, so ~1 in 256 generated keys is 31 bytes and
// vapidProblem rightly rejects it as the wrong shape.
function paddedPrivateKey(keys: ReturnType<typeof createECDH>): string {
  const raw = keys.getPrivateKey();
  const padded = raw.length === 32 ? raw : Buffer.concat([Buffer.alloc(32 - raw.length), raw]);
  return bufferToBase64Url(padded);
}

const T0 = Date.parse("2026-12-12T00:00:00Z");
const call = (over: Partial<ChatCall> = {}): ChatCall => ({
  id: "call-1",
  conversation_id: "conv-1",
  caller_id: "other",
  callee_id: "me",
  status: "accepted",
  kind: "audio",
  started_at: new Date(T0).toISOString(),
  answered_at: new Date(T0).toISOString(),
  ended_at: null,
  created_at: new Date(T0).toISOString(),
  ...over,
});

describe("H4 stale accepted call adoption cap", () => {
  it("resumes a recent accepted call, refuses a stuck old one", () => {
    expect(isStaleAcceptedCall(call(), T0 + 10 * 60 * 1000)).toBe(false);
    expect(isStaleAcceptedCall(call(), T0 + ACCEPTED_CALL_MAX_AGE_MS + 1)).toBe(true);
  });

  it("only applies to accepted calls and distrusts bad stamps", () => {
    expect(isStaleAcceptedCall(call({ status: "ringing" }), T0 + 10 ** 12)).toBe(false);
    expect(isStaleAcceptedCall(call({ answered_at: "not-a-date" }), T0)).toBe(true);
    expect(
      isStaleAcceptedCall(call({ answered_at: null }), T0 + ACCEPTED_CALL_MAX_AGE_MS + 1),
    ).toBe(true);
  });
});

describe("M3 ice-servers gate", () => {
  it("requires a callId and a live call", () => {
    expect(iceRequestDecision({ callId: null, call: { status: "ringing" } })).toEqual({
      ok: false,
      status: 400,
      message: "callId required",
    });
    expect(iceRequestDecision({ callId: "  ", call: null }).ok).toBe(false);
    expect(iceRequestDecision({ callId: "c1", call: null })).toEqual({
      ok: false,
      status: 404,
      message: "Call not found",
    });
    expect(iceRequestDecision({ callId: "c1", call: { status: "ended" } })).toEqual({
      ok: false,
      status: 409,
      message: "Call is not live",
    });
    expect(iceRequestDecision({ callId: "c1", call: { status: "ringing" } })).toEqual({
      ok: true,
    });
    expect(iceRequestDecision({ callId: "c1", call: { status: "accepted" } })).toEqual({
      ok: true,
    });
  });
});

describe("M4 push dedupe + rate", () => {
  it("claims a message/call once per window", () => {
    resetPushDedupeForTests();
    expect(claimPushSend("msg:m1", 60_000, T0)).toBe(true);
    expect(claimPushSend("msg:m1", 60_000, T0 + 1_000)).toBe(false);
    expect(claimPushSend("msg:m2", 60_000, T0 + 1_000)).toBe(true);
    expect(claimPushSend("msg:m1", 60_000, T0 + 61_000)).toBe(true);
  });

  it("rate-limits per sender inside the window", () => {
    resetPushDedupeForTests();
    expect(checkPushRate("s:u1", 2, 60_000, T0)).toBe(true);
    expect(checkPushRate("s:u1", 2, 60_000, T0 + 1)).toBe(true);
    expect(checkPushRate("s:u1", 2, 60_000, T0 + 2)).toBe(false);
    expect(checkPushRate("s:u2", 2, 60_000, T0 + 2)).toBe(true);
    expect(checkPushRate("s:u1", 2, 60_000, T0 + 61_000)).toBe(true);
  });
});

describe("M8 prune 401/403 subscriptions", () => {
  const keys = createECDH("prime256v1");
  const vapid = {
    publicKey: bufferToBase64Url(keys.generateKeys()),
    privateKey: paddedPrivateKey(keys),
    subject: "mailto:admin@example.com",
  };
  const sub = { endpoint: "https://push.example/x", p256dh: "P", auth: "A" };

  it.each([401, 403, 404, 410])("status %i is gone (prune the row)", async (status) => {
    const result = await sendWebPush(sub, "{}", vapid, async () => {
      throw Object.assign(new Error("nope"), { statusCode: status });
    });
    expect(result).toMatchObject({ ok: false, status, gone: true });
  });

  it("a transient 500 is not gone", async () => {
    const result = await sendWebPush(sub, "{}", vapid, async () => {
      throw Object.assign(new Error("boom"), { statusCode: 500 });
    });
    expect(result).toMatchObject({ ok: false, status: 500, gone: false });
  });
});

describe("M8 serviceWorker.ready timeout", () => {
  it("resolves the registration when it arrives in time", async () => {
    const registration = { scope: "/" } as ServiceWorkerRegistration;
    await expect(serviceWorkerReady(Promise.resolve(registration), 1_000)).resolves.toBe(
      registration,
    );
  });

  it("resolves null instead of hanging forever", async () => {
    await expect(serviceWorkerReady(new Promise(() => {}), 10)).resolves.toBeNull();
    await expect(serviceWorkerReady(Promise.reject(new Error("x")), 1_000)).resolves.toBeNull();
  });
});

describe("M9 badge sequencing", () => {
  it("a superseded count never lands after a newer one", async () => {
    const calls: string[] = [];
    const nav = {
      setAppBadge: vi.fn(async (count?: number) => {
        calls.push(`set:${count}`);
      }),
      clearAppBadge: vi.fn(async () => {
        calls.push("clear");
      }),
    } as unknown as Navigator;
    // Latest-wins: the superseded set:5 is skipped entirely and
    // the clear is the only (final) badge state applied.
    await Promise.all([syncAppBadge(5, nav), syncAppBadge(0, nav)]);
    expect(calls).toEqual(["clear"]);
    // Sequential awaited calls still apply in order.
    await syncAppBadge(3, nav);
    expect(calls).toEqual(["clear", "set:3"]);
  });
});

describe("fetchMessages (created_at, id) tiebreaker", () => {
  it("orders same-timestamp messages by id", () => {
    const at = "2026-12-12T10:00:00Z";
    const rows = [
      { created_at: at, id: "b" },
      { created_at: at, id: "a" },
      { created_at: "2026-12-12T09:00:00Z", id: "z" },
    ];
    expect([...rows].sort(compareMessages).map((r) => r.id)).toEqual(["z", "a", "b"]);
  });
});

describe("service worker guards (H3/M8)", () => {
  const pushSw = readFileSync("public/push-sw-v6.js", "utf8");
  const widgetSw = readFileSync("public/widget-sw-v1.js", "utf8");

  it("notification click validates the payload URL origin", () => {
    expect(pushSw).toContain("base.origin !== self.location.origin");
  });

  it("widget worker handles sign-out clearing", () => {
    expect(widgetSw).toContain('"widget-clear"');
    expect(widgetSw).toContain("caches");
  });
});
