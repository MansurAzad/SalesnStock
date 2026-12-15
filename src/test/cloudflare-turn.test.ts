import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { hasTurnServer, TURN_MISSING_LABEL_BN } from "@/lib/chat-call";
import { CLOUDFLARE_TURN_TTL_SECONDS, cloudflareIceServers } from "@/lib/cloudflare-turn.server";

const ENV = { TURN_KEY_ID: "key-123", TURN_KEY_API_TOKEN: "secret-token" };

function okFetch(body: unknown) {
  return vi.fn(async () => ({
    ok: true,
    status: 201,
    json: async () => body,
  }));
}

const CLOUDFLARE_BODY = {
  iceServers: [
    { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"] },
    {
      urls: [
        "turn:turn.cloudflare.com:3478?transport=udp",
        "turns:turn.cloudflare.com:443?transport=tcp",
      ],
      username: "short-lived-user",
      credential: "short-lived-pass",
    },
  ],
};

describe("Cloudflare TURN credentials (server)", () => {
  it("unconfigured env -> null (caller falls back to STUN/legacy TURN)", async () => {
    const fetchImpl = okFetch(CLOUDFLARE_BODY);
    expect(await cloudflareIceServers({}, fetchImpl)).toBeNull();
    expect(await cloudflareIceServers({ TURN_KEY_ID: "k" }, fetchImpl)).toBeNull();
    expect(
      await cloudflareIceServers({ TURN_KEY_ID: "  ", TURN_KEY_API_TOKEN: "t" }, fetchImpl),
    ).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("exchanges the key for short-lived credentials, keeps proven STUN first", async () => {
    const fetchImpl = okFetch(CLOUDFLARE_BODY);
    const servers = await cloudflareIceServers(ENV, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      { method: string; headers: Record<string, string>; body: string },
    ];
    expect(url).toBe(
      "https://rtc.live.cloudflare.com/v1/turn/keys/key-123/credentials/generate-ice-servers",
    );
    expect(init.method).toBe("POST");
    expect(init.headers["Authorization"]).toBe("Bearer secret-token");
    expect(JSON.parse(init.body)).toEqual({ ttl: CLOUDFLARE_TURN_TTL_SECONDS });

    expect(servers).not.toBeNull();
    // Proven Google STUN list stays first; Cloudflare TURN appended.
    expect(JSON.stringify(servers![0])).toContain("stun:stun.l.google.com");
    const turn = servers!.find((s) => JSON.stringify(s.urls).includes("turn:"));
    expect(turn?.username).toBe("short-lived-user");
    expect(turn?.credential).toBe("short-lived-pass");
    // The long-lived key/token never reach the client payload.
    expect(JSON.stringify(servers)).not.toContain("secret-token");
    expect(JSON.stringify(servers)).not.toContain("key-123");
  });

  it("HTTP rejection, network failure, and malformed bodies -> null", async () => {
    const rejected = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
    }));
    expect(await cloudflareIceServers(ENV, rejected)).toBeNull();

    const down = vi.fn(async () => {
      throw new Error("network down");
    });
    expect(await cloudflareIceServers(ENV, down)).toBeNull();

    // STUN-only / credential-less TURN responses are not usable relay config.
    expect(
      await cloudflareIceServers(
        ENV,
        okFetch({ iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }] }),
      ),
    ).toBeNull();
    expect(
      await cloudflareIceServers(
        ENV,
        okFetch({ iceServers: [{ urls: ["turn:turn.cloudflare.com:3478"] }] }),
      ),
    ).toBeNull();
    expect(await cloudflareIceServers(ENV, okFetch(null))).toBeNull();
  });

  it("TURN diagnostics: detection + plain Bangla warning naming the env vars", () => {
    expect(hasTurnServer([{ urls: ["stun:stun.l.google.com:19302"] }])).toBe(false);
    expect(
      hasTurnServer([{ urls: "turn:turn.cloudflare.com:3478", username: "u", credential: "c" }]),
    ).toBe(true);
    expect(TURN_MISSING_LABEL_BN).toContain("TURN_KEY_ID");
    expect(TURN_MISSING_LABEL_BN).toContain("TURN_KEY_API_TOKEN");
  });

  it("receive path: realtime rejoin + polling fallback + sticky call push", () => {
    const provider = readFileSync("src/components/ChatCallProvider.tsx", "utf8");
    expect(provider).toContain("rejoining");
    expect(provider).toContain("setInterval(() => void check(), 4_000)");
    expect(provider).toContain("TURN_MISSING_LABEL_BN");
    const sw = readFileSync("public/push-sw-v6.js", "utf8");
    expect(sw).toContain("requireInteraction: Boolean(isCall)");
  });
});
