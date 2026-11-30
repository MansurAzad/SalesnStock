import { Buffer } from "node:buffer";

export type DueReminderDelivery = {
  attempt_id: string;
  reminder_id: string;
  channel: "sms" | "telegram" | "email";
  recipient: string;
  installment_seq: number;
  due_date: string;
  amount_due: number;
  event_type: string;
};

export type DueReminderChannel = DueReminderDelivery["channel"];

export function isDueReminderChannel(channel: string): channel is DueReminderChannel {
  return channel === "sms" || channel === "telegram" || channel === "email";
}

export type DueReminderDeliveryResult =
  | { success: true; providerMessageId: string | null }
  | { success: false; retryable: boolean; errorCode: string };

function providerFailure(provider: string, status: number): DueReminderDeliveryResult {
  return {
    success: false,
    retryable: status === 429 || status >= 500,
    errorCode: `${provider}_http_${status}`,
  };
}

function eventText(eventType: string, dueDate: string): string {
  switch (eventType) {
    case "before_due":
      return `will be due on ${dueDate}`;
    case "due_today":
      return "is due today";
    default:
      return `was due on ${dueDate}`;
  }
}

function reminderMessage(reminder: DueReminderDelivery): string {
  const amount = new Intl.NumberFormat("en-BD", { maximumFractionDigits: 2 }).format(
    reminder.amount_due,
  );
  return `Installment reminder: BDT ${amount} for installment ${reminder.installment_seq} ${eventText(reminder.event_type, reminder.due_date)}. If you have already paid, please disregard this message.`;
}

export function normalizeBangladeshMobilePhone(phone: string): string | null {
  const input = phone.trim();
  if (!input || /[^+\d\s().-]/.test(input) || (input.match(/\+/g) ?? []).length > 1) {
    return null;
  }

  const compact = input.replace(/[\s().-]/g, "");
  const digits = compact.replace(/^\+/, "");
  if (/^01[3-9]\d{8}$/.test(digits)) {
    return `+88${digits}`;
  }
  if (/^8801[3-9]\d{8}$/.test(digits)) {
    return `+${digits}`;
  }
  return null;
}

async function postJson(
  provider: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<DueReminderDeliveryResult> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) return providerFailure(provider, response.status);

    const result = (await response.json().catch(() => null)) as {
      sid?: string;
      message_id?: number | string;
      id?: string;
      ok?: boolean;
      error_code?: number;
      result?: { message_id?: number };
    } | null;
    if (result?.ok === false) {
      return providerFailure(provider, result.error_code ?? 400);
    }
    const providerMessageId =
      result?.sid ?? result?.message_id ?? result?.result?.message_id ?? result?.id;
    return {
      success: true,
      providerMessageId: providerMessageId === undefined ? null : String(providerMessageId),
    };
  } catch {
    return { success: false, retryable: true, errorCode: `${provider}_network_error` };
  }
}

async function sendSms(reminder: DueReminderDelivery): Promise<DueReminderDeliveryResult> {
  const accountSid = process.env["TWILIO_ACCOUNT_SID"];
  const authToken = process.env["TWILIO_AUTH_TOKEN"];
  const from = process.env["TWILIO_FROM_NUMBER"];
  const messagingServiceSid = process.env["TWILIO_MESSAGING_SERVICE_SID"];
  const recipient = normalizeBangladeshMobilePhone(reminder.recipient);

  if (!accountSid || !authToken || (!from && !messagingServiceSid)) {
    return { success: false, retryable: false, errorCode: "sms_not_configured" };
  }
  if (!recipient) {
    return { success: false, retryable: false, errorCode: "sms_invalid_recipient" };
  }

  const credentials = Buffer.from(`${accountSid}:${authToken}`).toString("base64");
  const form = new URLSearchParams({ To: recipient, Body: reminderMessage(reminder) });
  if (messagingServiceSid) form.set("MessagingServiceSid", messagingServiceSid);
  else if (from) form.set("From", from);

  try {
    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
        signal: AbortSignal.timeout(7000),
      },
    );
    if (!response.ok) return providerFailure("twilio", response.status);

    const result = (await response.json().catch(() => null)) as { sid?: string } | null;
    return { success: true, providerMessageId: result?.sid ?? null };
  } catch {
    return { success: false, retryable: true, errorCode: "twilio_network_error" };
  }
}

async function sendTelegram(reminder: DueReminderDelivery): Promise<DueReminderDeliveryResult> {
  const token = process.env["TELEGRAM_BOT_TOKEN"];
  if (!token) {
    return { success: false, retryable: false, errorCode: "telegram_not_configured" };
  }

  return postJson(
    "telegram",
    `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`,
    { "Content-Type": "application/json" },
    {
      chat_id: reminder.recipient,
      text: reminderMessage(reminder),
      disable_web_page_preview: true,
    },
  );
}

async function sendEmail(reminder: DueReminderDelivery): Promise<DueReminderDeliveryResult> {
  const apiKey = process.env["RESEND_API_KEY"];
  const from = process.env["REMINDER_EMAIL_FROM"];
  if (!apiKey || !from) {
    return { success: false, retryable: false, errorCode: "email_not_configured" };
  }

  return postJson(
    "resend",
    "https://api.resend.com/emails",
    { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    {
      from,
      to: [reminder.recipient],
      subject: "Installment payment reminder",
      text: reminderMessage(reminder),
    },
  );
}

export function deliverDueReminder(
  reminder: DueReminderDelivery,
): Promise<DueReminderDeliveryResult> {
  switch (reminder.channel) {
    case "sms":
      return sendSms(reminder);
    case "telegram":
      return sendTelegram(reminder);
    case "email":
      return sendEmail(reminder);
  }
}
