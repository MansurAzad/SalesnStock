import { describe, expect, it } from "vitest";

import {
  CONTENT_SECURITY_POLICY,
  SECURITY_HEADERS,
  withSecurityHeaders,
} from "@/lib/security-headers";
import { assertChatFileAllowed } from "@/lib/chat";
import vercelJson from "../../vercel.json";
import migRaw from "../../drizzle/migrations/0125_security_bucket_hardening.sql?raw";

describe("security headers", () => {
  it("locks framing, objects, base URI and form targets", () => {
    expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
    expect(CONTENT_SECURITY_POLICY).toContain("object-src 'none'");
    expect(CONTENT_SECURITY_POLICY).toContain("base-uri 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("form-action 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("default-src 'self'");
  });

  it("still allows Supabase, fonts, TURN and the PWA worker", () => {
    expect(CONTENT_SECURITY_POLICY).toContain("https://*.supabase.co");
    expect(CONTENT_SECURITY_POLICY).toContain("wss://*.supabase.co");
    expect(CONTENT_SECURITY_POLICY).toContain("https://fonts.gstatic.com");
    expect(CONTENT_SECURITY_POLICY).toContain("https://rtc.live.cloudflare.com");
    expect(CONTENT_SECURITY_POLICY).toContain("worker-src 'self' blob:");
    expect(CONTENT_SECURITY_POLICY).toContain("media-src 'self' blob:");
  });

  it("keeps camera, microphone and geolocation for this app only", () => {
    const policy = SECURITY_HEADERS["Permissions-Policy"]!;
    expect(policy).toContain("camera=(self)");
    expect(policy).toContain("microphone=(self)");
    expect(policy).toContain("geolocation=(self)");
    expect(policy).toContain("payment=()");
  });

  it("applies headers without dropping status or existing headers", async () => {
    const res = withSecurityHeaders(
      new Response("ok", { status: 201, headers: { "x-keep": "1" } }),
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("x-keep")).toBe("1");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(await res.text()).toBe("ok");
  });

  it("vercel.json serves the same headers for static files", () => {
    const rules = (
      vercelJson as { headers?: { source: string; headers: { key: string; value: string }[] }[] }
    ).headers;
    expect(rules).toHaveLength(1);
    const served = Object.fromEntries(rules![0]!.headers.map((h) => [h.key, h.value]));
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(served[name]).toBe(value);
    }
  });
});

describe("chat upload type guard", () => {
  it("blocks web pages, scripts and executables", () => {
    for (const name of ["evil.html", "x.svg", "run.exe", "a.js", "b.apk", "c.php"]) {
      expect(() => assertChatFileAllowed({ name, type: "" })).toThrow(/cannot be sent/);
    }
    expect(() => assertChatFileAllowed({ name: "photo", type: "text/html" })).toThrow(
      /cannot be sent/,
    );
    expect(() => assertChatFileAllowed({ name: "pic", type: "image/svg+xml" })).toThrow(
      /cannot be sent/,
    );
  });

  it("allows photos, PDFs, documents and zip", () => {
    for (const [name, type] of [
      ["photo.jpg", "image/jpeg"],
      ["invoice.pdf", "application/pdf"],
      ["sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["backup.zip", "application/zip"],
      ["note.txt", "text/plain"],
    ] as const) {
      expect(() => assertChatFileAllowed({ name, type })).not.toThrow();
    }
  });
});

describe("0125 bucket hardening migration", () => {
  it("makes avatars private again and caps chat buckets", () => {
    expect(migRaw).toContain("'avatars', 'avatars', false, 2097152");
    expect(migRaw).toContain("'chat-media', 'chat-media', false, 20971520");
    expect(migRaw).toContain("'chat-voice', 'chat-voice', false, 20971520");
    expect(migRaw).toContain("ON CONFLICT (id) DO UPDATE");
    expect(migRaw).not.toContain("text/html");
    expect(migRaw).not.toContain("image/svg+xml");
  });

  it("touches no table data, policy or money path", () => {
    expect(migRaw).not.toMatch(/DROP TABLE|DELETE FROM|UPDATE public\.|CREATE POLICY/i);
  });
});
