import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deliverDueReminder,
  normalizeBangladeshMobilePhone,
  type DueReminderDelivery,
} from "@/lib/due-reminder-provider.server";
import { authenticateReminderCron } from "@/integrations/supabase/reminder-cron-auth.server";

const reminder: DueReminderDelivery = {
  attempt_id: "attempt-1",
  reminder_id: "reminder-1",
  channel: "sms",
  recipient: "01712345678",
  installment_seq: 2,
  due_date: "2026-07-14",
  amount_due: 1250,
  event_type: "overdue_3d",
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("due reminder providers", () => {
  it("authenticates scheduled worker requests with the current or rotating secret", () => {
    vi.stubEnv("CRON_SECRET", "current-secret");
    vi.stubEnv("CRON_SECRET_PREVIOUS", "previous-secret");

    expect(
      authenticateReminderCron(
        new Request("https://example.test/api/due-reminders", {
          headers: { authorization: "Bearer current-secret" },
        }),
      ),
    ).toBeNull();
    expect(
      authenticateReminderCron(
        new Request("https://example.test/api/due-reminders", {
          headers: { authorization: "Bearer previous-secret" },
        }),
      ),
    ).toBeNull();
    expect(
      authenticateReminderCron(
        new Request("https://example.test/api/due-reminders", {
          headers: { authorization: "Bearer invalid-secret" },
        }),
      )?.status,
    ).toBe(401);
  });

  it("normalizes Bangladesh mobile numbers and rejects unsupported formats", () => {
    expect(normalizeBangladeshMobilePhone("01712 345 678")).toBe("+8801712345678");
    expect(normalizeBangladeshMobilePhone("+880 1712-345678")).toBe("+8801712345678");
    expect(normalizeBangladeshMobilePhone("8801712345678")).toBe("+8801712345678");
    expect(normalizeBangladeshMobilePhone("01912345678")).toBe("+8801912345678");
    expect(normalizeBangladeshMobilePhone("12345")).toBeNull();
    expect(normalizeBangladeshMobilePhone("+1 202 555 0199")).toBeNull();
  });

  it("sends SMS to the normalized number through Twilio", async () => {
    vi.stubEnv("TWILIO_ACCOUNT_SID", "AC123");
    vi.stubEnv("TWILIO_AUTH_TOKEN", "test-token");
    vi.stubEnv("TWILIO_FROM_NUMBER", "+15551234567");
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ sid: "SM123" }, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await deliverDueReminder(reminder);

    expect(result).toEqual({ success: true, providerMessageId: "SM123" });
    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URLSearchParams(String(options.body)).get("To")).toBe("+8801712345678");
    expect(new URLSearchParams(String(options.body)).get("From")).toBe("+15551234567");
  });

  it("marks provider rate limits as retryable", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "bot-token");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("rate limited", { status: 429 })),
    );

    const result = await deliverDueReminder({
      ...reminder,
      channel: "telegram",
      recipient: "-100123",
    });

    expect(result).toEqual({
      success: false,
      retryable: true,
      errorCode: "telegram_http_429",
    });
  });

  it("records Telegram message IDs and treats API-level errors as failed deliveries", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "bot-token");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 45 } }))
      .mockResolvedValueOnce(Response.json({ ok: false, error_code: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    const sent = await deliverDueReminder({
      ...reminder,
      channel: "telegram",
      recipient: "-100123",
    });
    const failed = await deliverDueReminder({
      ...reminder,
      channel: "telegram",
      recipient: "-100123",
    });

    expect(sent).toEqual({ success: true, providerMessageId: "45" });
    expect(failed).toEqual({
      success: false,
      retryable: false,
      errorCode: "telegram_http_400",
    });
  });

  it("sends email through Resend and records its message ID", async () => {
    vi.stubEnv("RESEND_API_KEY", "resend-token");
    vi.stubEnv("REMINDER_EMAIL_FROM", "SalesnStock <reminders@example.com>");
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ id: "email-1" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await deliverDueReminder({
      ...reminder,
      channel: "email",
      recipient: "customer@example.com",
    });

    expect(result).toEqual({ success: true, providerMessageId: "email-1" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.resend.com/emails");
  });

  it("does not contact a provider when its credentials are missing", async () => {
    vi.stubEnv("TWILIO_ACCOUNT_SID", "");
    vi.stubEnv("TWILIO_AUTH_TOKEN", "");
    vi.stubEnv("TWILIO_FROM_NUMBER", "");
    vi.stubEnv("TWILIO_MESSAGING_SERVICE_SID", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await deliverDueReminder(reminder);

    expect(result).toEqual({
      success: false,
      retryable: false,
      errorCode: "sms_not_configured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
