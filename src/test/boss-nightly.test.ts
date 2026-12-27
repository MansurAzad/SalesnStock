import { afterEach, describe, expect, it, vi } from "vitest";
import {
  branchDailySummaryText,
  cronScheduleMatchesDhakaTime,
  DEFAULT_NIGHTLY_SETTINGS,
  DEFAULT_NIGHTLY_TIME,
  formatBdt,
  isEmailChannelReady,
  isTelegramChannelReady,
  nightlyDeliveryErrorHttpStatus,
  nightlyDeliveryErrorText,
  nightlyFileName,
  nightlyTimeMatches,
  NIGHTLY_CRON_SCHEDULE,
  parseNightlySettings,
  renderBranchDailySummarySvg,
  telegramCaption,
  utcCronForDhakaTime,
  type BranchDailySummary,
} from "@/lib/boss-nightly";
import { sendNightlyEmail, sendNightlyTelegram } from "@/lib/boss-nightly.server";
import {
  renderBranchDailySummaryPdf,
  renderBranchDailySummaryPng,
} from "@/lib/boss-nightly-render.server";
import { fontkitTrieBytes, loadFontkit } from "@/lib/nightly-text.server";

const summary: BranchDailySummary = {
  branchId: "branch-1",
  branchName: "Vivo Mouchak",
  brand: "Vivo",
  isDealerHouse: false,
  date: "2026-12-05",
  salesCount: 3,
  totalSales: 65997,
  cashCollected: 18363,
  partnerReceivable: 47634,
  expenses: 1200,
  profit: 5400,
  inStockCount: 248,
  inStockValue: 4120000,
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("nightly settings defaults and parsing", () => {
  it("missing settings row gives the defaults: 22:00 Dhaka, everything off", () => {
    expect(parseNightlySettings(null)).toEqual(DEFAULT_NIGHTLY_SETTINGS);
    expect(parseNightlySettings(undefined)).toEqual(DEFAULT_NIGHTLY_SETTINGS);
    expect(DEFAULT_NIGHTLY_TIME).toBe("22:00");
  });

  it("parses a fully configured row", () => {
    expect(
      parseNightlySettings({
        nightly_time: "21:30",
        nightly_email: "boss@example.com",
        nightly_telegram_chat_id: "123456789",
        nightly_email_enabled: true,
        nightly_telegram_enabled: true,
      }),
    ).toEqual({
      time: "21:30",
      email: "boss@example.com",
      telegramChatId: "123456789",
      emailEnabled: true,
      telegramEnabled: true,
    });
  });

  it("falls back to 22:00 on a broken time value", () => {
    expect(parseNightlySettings({ nightly_time: "25:99" }).time).toBe("22:00");
    expect(parseNightlySettings({ nightly_time: "9pm" }).time).toBe("22:00");
  });

  it("a toggle on without a destination stays off (no half-configured channel)", () => {
    const settings = parseNightlySettings({
      nightly_email: "not-an-email",
      nightly_email_enabled: true,
      nightly_telegram_enabled: true,
    });
    expect(settings.email).toBeNull();
    expect(isEmailChannelReady(settings)).toBe(false);
    expect(isTelegramChannelReady(settings, true)).toBe(false);
  });

  it("Telegram needs a bot token at runtime, not just settings", () => {
    const settings = parseNightlySettings({
      nightly_telegram_chat_id: "123",
      nightly_telegram_enabled: true,
    });
    expect(isTelegramChannelReady(settings, false)).toBe(false);
    expect(isTelegramChannelReady(settings, true)).toBe(true);
  });
});

describe("SVG renderer (pure, dependency-free)", () => {
  it("renders the branch, date and every figure", () => {
    const svg = renderBranchDailySummarySvg(summary);
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg).toContain("Vivo Mouchak");
    expect(svg).toContain("2026-12-05");
    expect(svg).toContain("৳65,997");
    expect(svg).toContain("৳18,363");
    expect(svg).toContain("৳47,634");
    expect(svg).toContain("248 pcs");
    expect(svg).toContain("Gross profit today (before expenses)");
  });

  it("escapes branch names so the SVG stays valid", () => {
    const svg = renderBranchDailySummarySvg({ ...summary, branchName: "A<B> & Sons" });
    expect(svg).toContain("A&lt;B&gt; &amp; Sons");
    expect(svg).not.toContain("A<B>");
  });

  it("dealer house is labelled as the dealer house, not a brand shop", () => {
    const svg = renderBranchDailySummarySvg({
      ...summary,
      branchName: "Dealer House Konabari",
      brand: null,
      isDealerHouse: true,
    });
    expect(svg).toContain("Dealer House");
  });

  it("plain-text caption carries the same figures", () => {
    const text = branchDailySummaryText(summary);
    expect(text).toContain("Daily summary — Vivo Mouchak (2026-12-05)");
    expect(text).toContain("Partner owes us (pending cases): ৳47,634");
  });

  it("Telegram caption never exceeds the 1024-character limit", () => {
    expect(telegramCaption(summary).length).toBeLessThanOrEqual(1024);
    expect(
      telegramCaption({ ...summary, branchName: "X".repeat(2000) }).length,
    ).toBeLessThanOrEqual(1024);
  });

  it("file names are safe and dated", () => {
    expect(nightlyFileName(summary, "png")).toBe("daily-summary-vivo-mouchak-2026-12-05.png");
    expect(nightlyFileName(summary, "svg")).toBe("daily-summary-vivo-mouchak-2026-12-05.svg");
  });

  it("formats BDT amounts with the taka sign", () => {
    expect(formatBdt(129997)).toBe("৳129,997");
    expect(formatBdt(0)).toBe("৳0");
  });
});

describe("Dhaka send time ↔ UTC cron schedule", () => {
  it("22:00 Dhaka is 16:00 UTC", () => {
    expect(utcCronForDhakaTime("22:00")).toEqual({ minute: 0, hour: 16 });
  });

  it("00:30 Dhaka is 18:30 UTC the previous day", () => {
    expect(utcCronForDhakaTime("00:30")).toEqual({ minute: 30, hour: 18 });
  });

  it("rejects a broken time", () => {
    expect(utcCronForDhakaTime("24:00")).toBeNull();
    expect(utcCronForDhakaTime("")).toBeNull();
  });

  it("matches a cron run at the configured time, not 20 minutes later", () => {
    const run = new Date(Date.UTC(2026, 11, 5, 16, 0, 0));
    expect(nightlyTimeMatches(run, "22:00")).toBe(true);
    expect(nightlyTimeMatches(new Date(Date.UTC(2026, 11, 5, 16, 20, 0)), "22:00")).toBe(false);
    expect(nightlyTimeMatches(new Date(Date.UTC(2026, 11, 5, 15, 50, 0)), "22:00")).toBe(true);
  });
});

describe("cron schedule ↔ Dhaka send time (status panel)", () => {
  it("the deployed cron slot is 0 16 * * * = 22:00 Dhaka", () => {
    expect(NIGHTLY_CRON_SCHEDULE).toBe("0 16 * * *");
    expect(cronScheduleMatchesDhakaTime(NIGHTLY_CRON_SCHEDULE, "22:00")).toBe(true);
  });

  it("a changed send time no longer matches the deployed slot", () => {
    expect(cronScheduleMatchesDhakaTime(NIGHTLY_CRON_SCHEDULE, "21:30")).toBe(false);
    expect(cronScheduleMatchesDhakaTime("30 15 * * *", "21:30")).toBe(true);
    expect(cronScheduleMatchesDhakaTime("30 15 * * *", "22:00")).toBe(false);
  });

  it("rejects a broken schedule or time", () => {
    expect(cronScheduleMatchesDhakaTime("not a cron", "22:00")).toBe(false);
    expect(cronScheduleMatchesDhakaTime(NIGHTLY_CRON_SCHEDULE, "25:00")).toBe(false);
    expect(cronScheduleMatchesDhakaTime(NIGHTLY_CRON_SCHEDULE, "")).toBe(false);
  });
});

describe("delivery failure codes in plain words", () => {
  it("maps the known config failures", () => {
    expect(nightlyDeliveryErrorText("telegram_not_configured")).toBe(
      "Telegram bot token is missing on the server",
    );
    expect(nightlyDeliveryErrorText("telegram_no_chat_id")).toBe("Telegram chat id is missing");
    expect(nightlyDeliveryErrorText("email_not_configured")).toBe(
      "Email sending is not set up on the server",
    );
    expect(nightlyDeliveryErrorText("email_no_recipient")).toBe("No email address saved");
  });

  it("maps HTTP failures to a static key and keeps the status separate", () => {
    expect(nightlyDeliveryErrorText("telegram_http_403")).toBe("Telegram returned an error");
    expect(nightlyDeliveryErrorText("resend_http_500")).toBe("Email returned an error");
    expect(nightlyDeliveryErrorHttpStatus("telegram_http_403")).toBe(403);
    expect(nightlyDeliveryErrorHttpStatus("resend_http_500")).toBe(500);
    expect(nightlyDeliveryErrorHttpStatus("telegram_not_configured")).toBeNull();
  });

  it("maps network failures and falls back for unknown codes", () => {
    expect(nightlyDeliveryErrorText("telegram_network_error")).toBe(
      "Could not reach Telegram — check the connection and try again",
    );
    expect(nightlyDeliveryErrorText("resend_network_error")).toBe(
      "Could not reach the email service — check the connection and try again",
    );
    expect(nightlyDeliveryErrorText("something_new")).toBe("Delivery failed");
    expect(nightlyDeliveryErrorHttpStatus("something_new")).toBeNull();
  });
});

describe("nightly senders", () => {
  it("Telegram refuses to send without a bot token or a chat id", async () => {
    await expect(
      sendNightlyTelegram(summary, { token: undefined, chatId: "123" }),
    ).resolves.toEqual({
      success: false,
      retryable: false,
      errorCode: "telegram_not_configured",
    });
    await expect(
      sendNightlyTelegram(summary, { token: "bot-token", chatId: null }),
    ).resolves.toEqual({
      success: false,
      retryable: false,
      errorCode: "telegram_no_chat_id",
    });
  });

  it("Telegram sends a PNG photo with caption, then the PDF document", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ ok: true, result: { message_id: 42 } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendNightlyTelegram(summary, { token: "bot-token", chatId: "123" });
    expect(result).toEqual({ success: true, providerMessageId: "42" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/botbot-token/sendPhoto");
    const body = options.body as FormData;
    expect(body.get("chat_id")).toBe("123");
    expect(String(body.get("caption"))).toContain("Vivo Mouchak");
    const photo = body.get("photo") as File;
    expect(photo.name).toBe("daily-summary-vivo-mouchak-2026-12-05.png");
    expect(photo.type).toBe("image/png");
    expect(photo.size).toBeGreaterThan(1000);
    const [pdfUrl, pdfOptions] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(pdfUrl).toBe("https://api.telegram.org/botbot-token/sendDocument");
    const pdfBody = pdfOptions.body as FormData;
    const pdf = pdfBody.get("document") as File;
    expect(pdf.name).toBe("daily-summary-vivo-mouchak-2026-12-05.pdf");
    expect(pdf.type).toBe("application/pdf");
    expect(pdf.size).toBeGreaterThan(1000);
  }, 30000);

  it("Telegram surfaces a failed PDF send as a warning, not silence", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 7 } }))
      .mockResolvedValueOnce(new Response("err", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await sendNightlyTelegram(summary, { token: "bot-token", chatId: "123" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.warnings).toEqual(["PDF send failed: telegram_http_500"]);
    }
  }, 30000);

  it("Telegram marks a 500 as retryable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("err", { status: 500 })));
    const result = await sendNightlyTelegram(summary, { token: "bot-token", chatId: "123" });
    expect(result).toEqual({ success: false, retryable: true, errorCode: "telegram_http_500" });
  });

  it("email refuses to send without a Resend key or a recipient", async () => {
    await expect(
      sendNightlyEmail(summary, { apiKey: undefined, from: "a@b.com", to: "boss@x.com" }),
    ).resolves.toEqual({
      success: false,
      retryable: false,
      errorCode: "email_not_configured",
    });
    await expect(
      sendNightlyEmail(summary, { apiKey: "re_key", from: "a@b.com", to: null }),
    ).resolves.toEqual({
      success: false,
      retryable: false,
      errorCode: "email_no_recipient",
    });
  });

  it("email sends via Resend with PNG + PDF attached", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ id: "email-1" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendNightlyEmail(summary, {
      apiKey: "re_key",
      from: "SalesnStock <noreply@example.com>",
      to: "boss@example.com",
    });
    expect(result).toEqual({ success: true, providerMessageId: "email-1" });
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    const body = JSON.parse(String(options.body)) as {
      to: string[];
      subject: string;
      attachments: { filename: string; content: string }[];
    };
    expect(body.to).toEqual(["boss@example.com"]);
    expect(body.subject).toContain("Vivo Mouchak");
    expect(body.attachments.map((a) => a.filename)).toEqual([
      "daily-summary-vivo-mouchak-2026-12-05.png",
      "daily-summary-vivo-mouchak-2026-12-05.pdf",
    ]);
    // PNG magic bytes + PDF header prove real rendered files, not SVG.
    expect(Buffer.from(body.attachments[0]?.content ?? "", "base64").subarray(0, 4)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    expect(Buffer.from(body.attachments[1]?.content ?? "", "base64").toString("utf8", 0, 5)).toBe(
      "%PDF-",
    );
  }, 30000);
});

describe("summary file rendering (fontless-server proof)", () => {
  // Regression 2026-12-12: SVG @font-face text rendered as tofu on
  // Vercel and the PDF died on fontkit's __dirname .trie read.
  const banglaSummary: BranchDailySummary = {
    ...summary,
    branchName: "টেকনো শোরুম Konabari",
    brand: "TECNO",
  };

  it("renders a 1080px PNG with Pango text layers (no SVG text)", async () => {
    const png = await renderBranchDailySummaryPng(banglaSummary);
    expect(Buffer.from(png.subarray(0, 4))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    // IHDR width/height
    expect(Buffer.from(png.subarray(16, 20)).readUInt32BE(0)).toBe(1080);
    expect(Buffer.from(png.subarray(20, 24)).readUInt32BE(0)).toBe(210 + 8 * 92 + 90);
    expect(png.length).toBeGreaterThan(5000);
  }, 30000);

  it("renders a valid one-page PDF with Bangla + ৳ figures", async () => {
    const pdf = await renderBranchDailySummaryPdf(banglaSummary);
    expect(Buffer.from(pdf.subarray(0, 5)).toString()).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(5000);
  }, 30000);

  it("embeds fontkit's .trie shaping tables at their real sizes", () => {
    const tries = fontkitTrieBytes();
    expect(tries["data.trie"]?.length).toBe(526);
    expect(tries["indic.trie"]?.length).toBe(3959);
    expect(tries["use.trie"]?.length).toBe(3606);
  });

  it("loads fontkit through the __dirname shim", async () => {
    const fontkit = await loadFontkit();
    expect(typeof fontkit.create).toBe("function");
    // The shim must not leak into the process globals.
    expect((globalThis as { __dirname?: string }).__dirname).toBeUndefined();
  });
});
