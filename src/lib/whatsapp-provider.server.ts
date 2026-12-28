/**
 * WhatsApp Business Platform (Meta Cloud API) provider —
 * server only, DISABLED until configured.
 *
 * Credentials come ONLY from Vercel environment variables:
 *   WHATSAPP_ACCESS_TOKEN          (secret, Meta app token)
 *   WHATSAPP_PHONE_NUMBER_ID       (Meta phone number id)
 *   WHATSAPP_BUSINESS_ACCOUNT_ID   (optional, WABA id)
 *   WHATSAPP_GRAPH_API_VERSION     (optional, default v21.0)
 * They are never stored in the database, in code or in chat,
 * and this module never returns their values — only whether
 * they exist. Without them, sendWhatsAppApiMessage refuses
 * and the queue row stays 'approved' (never fake-sent).
 *
 * A successful Meta response carries messages[0].id; only
 * that id lets wa_record_api_result mark the row 'api_sent'.
 * Text messages work inside Meta's 24-hour customer service
 * window; outside it Meta requires an approved template
 * message (template meta_template_name is stored per
 * template for that future step).
 */

export type WaProviderConfig = {
  configured: boolean;
  missing: string[];
};

export function whatsappProviderConfig(
  env: Record<string, string | undefined> = process.env,
): WaProviderConfig {
  const missing: string[] = [];
  if (!env["WHATSAPP_ACCESS_TOKEN"]?.trim()) missing.push("WHATSAPP_ACCESS_TOKEN");
  if (!env["WHATSAPP_PHONE_NUMBER_ID"]?.trim()) missing.push("WHATSAPP_PHONE_NUMBER_ID");
  return { configured: missing.length === 0, missing };
}

export type WaApiSendResult =
  | { success: true; providerMessageId: string }
  | { success: false; configured: boolean; error: string };

export async function sendWhatsAppApiMessage(input: {
  toPhoneNormalized: string;
  body: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}): Promise<WaApiSendResult> {
  const env = input.env ?? process.env;
  const config = whatsappProviderConfig(env);
  if (!config.configured) {
    return {
      success: false,
      configured: false,
      error: `WhatsApp API is not configured (missing ${config.missing.join(", ")} in Vercel environment variables)`,
    };
  }
  const version = env["WHATSAPP_GRAPH_API_VERSION"]?.trim() || "v21.0";
  const phoneNumberId = env["WHATSAPP_PHONE_NUMBER_ID"]!.trim();
  const fetchFn = input.fetchFn ?? fetch;
  try {
    const res = await fetchFn(`https://graph.facebook.com/${version}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env["WHATSAPP_ACCESS_TOKEN"]!.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: input.toPhoneNormalized,
        type: "text",
        text: { preview_url: false, body: input.body },
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      messages?: { id?: string }[];
      error?: { message?: string; code?: number };
    };
    const id = data.messages?.[0]?.id;
    if (res.ok && id) return { success: true, providerMessageId: id };
    return {
      success: false,
      configured: true,
      error: data.error?.message ?? `Meta Cloud API error (HTTP ${res.status}) with no message id`,
    };
  } catch (e) {
    return {
      success: false,
      configured: true,
      error: e instanceof Error ? e.message : "Meta Cloud API request failed",
    };
  }
}
