/**
 * WhatsApp centre (0122) — queue / templates / reminders,
 * preview + approval mode, NO fake sent.
 *
 * Nothing in this module sends a message. Generation queues
 * drafts ('queued'); a person approves / rejects / edits;
 * an approved row opens a wa.me link and only the user's
 * explicit "I sent it" confirmation marks it 'manual_sent'.
 * Real API sending lives in the /api/whatsapp-send server
 * route and stays disabled until the owner sets
 * WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID in Vercel
 * environment variables (never in the database, code or
 * chat) and Super Admin enables the API switch. 'api_sent'
 * is written only by the service-role result recorder with
 * a real Meta provider message id.
 *
 * Permissions: super_admin / dealer_admin / dealer_manager
 * manage all; SR own retailers only (no approval); branch
 * manager own branch (approve own branch); sales limited to
 * own-branch customer rows + own creations, no approval.
 * The 0122 RPCs/RLS enforce the same bounds server-side.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

const db = supabase as unknown as SupabaseClient;

export const WA_MANAGE_ROLES = ["super_admin", "dealer_admin", "dealer_manager"] as const;
export const WA_USE_ROLES = [...WA_MANAGE_ROLES, "sr", "branch_manager", "sales"] as const;

export function canManageWhatsapp(roles: readonly string[]): boolean {
  return roles.some((r) => (WA_MANAGE_ROLES as readonly string[]).includes(r));
}
export function canUseWhatsapp(roles: readonly string[]): boolean {
  return roles.some((r) => (WA_USE_ROLES as readonly string[]).includes(r));
}
/** Sales is the limited role: no approval/templates/settings. */
export function isWhatsappLimited(roles: readonly string[]): boolean {
  return canUseWhatsapp(roles) && !canManageWhatsapp(roles) && roles.includes("sales");
}

export const WA_KINDS = [
  "retailer_due",
  "collection_receipt",
  "invoice",
  "customer_due",
  "claim_policy",
  "price_list",
  "order_delivery",
  "warranty_status",
] as const;
export type WaKind = (typeof WA_KINDS)[number];

export const WA_KIND_LABELS: Record<string, string> = {
  retailer_due: "Retailer due reminder",
  collection_receipt: "Collection receipt",
  invoice: "Invoice",
  customer_due: "Customer due reminder",
  claim_policy: "Claim / policy update",
  price_list: "Price list",
  order_delivery: "Order / delivery update",
  warranty_status: "Warranty status",
  custom: "Custom message",
};

export const WA_STATUSES = [
  "queued",
  "approved",
  "rejected",
  "manual_sent",
  "api_sent",
  "failed",
  "cancelled",
] as const;
export type WaStatus = (typeof WA_STATUSES)[number];

export const WA_STATUS_LABELS: Record<string, string> = {
  queued: "Queued — waiting approval",
  approved: "Approved — not sent yet",
  rejected: "Rejected",
  manual_sent: "Manually sent (confirmed by staff)",
  api_sent: "Sent via WhatsApp API",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** Env var NAMES for the Meta Cloud API. Values live only in
 *  Vercel environment variables — never in DB/code/chat. */
export const WA_PROVIDER_ENV_VARS = [
  "WHATSAPP_ACCESS_TOKEN",
  "WHATSAPP_PHONE_NUMBER_ID",
  "WHATSAPP_BUSINESS_ACCOUNT_ID",
  "WHATSAPP_GRAPH_API_VERSION",
] as const;

/**
 * Bangladesh mobile normalisation, mirroring
 * wa_normalize_bd_phone in 0122: 01… / +8801… / 8801… / 1…
 * all become 8801…; anything else is invalid (null).
 */
export function normalizeBdPhone(raw: string | null | undefined): string | null {
  let v = (raw ?? "").replace(/\D/g, "");
  if (v.startsWith("00")) v = v.slice(2);
  if (/^01[3-9]\d{8}$/.test(v)) return `880${v.slice(1)}`;
  if (/^8801[3-9]\d{8}$/.test(v)) return v;
  if (/^1[3-9]\d{8}$/.test(v)) return `880${v}`;
  return null;
}

export function isValidBdPhone(raw: string | null | undefined): boolean {
  return normalizeBdPhone(raw) !== null;
}

/** wa.me manual-send link. Opening it sends nothing and
 *  changes no status; staff confirm afterwards. */
export function waMeLink(phone: string | null | undefined, text: string): string | null {
  const normalized = normalizeBdPhone(phone);
  if (!normalized) return null;
  return `https://wa.me/${normalized}?text=${encodeURIComponent(text)}`;
}

/** Render {{variable}} placeholders; unknown ones stay
 *  visible so a preview never hides a missing value. */
export function renderWaTemplate(
  body: string,
  vars: Record<string, string | number | null | undefined>,
): string {
  return body.replace(/\{\{(\w+)\}\}/g, (whole, key: string) =>
    vars[key] === null || vars[key] === undefined ? whole : String(vars[key]),
  );
}

export function missingWaVariables(body: string): string[] {
  return [...new Set([...body.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!))];
}

export type WaTemplate = {
  id: string;
  kind: WaKind;
  lang: "bn" | "en";
  title: string;
  body: string;
  meta_template_name: string | null;
  active: boolean;
  updated_at: string;
};

export type WaQueueRow = {
  id: string;
  template_kind: string;
  lang: string;
  recipient_type: string;
  recipient_name: string | null;
  recipient_phone_raw: string | null;
  phone_normalized: string;
  retailer_id: string | null;
  customer_id: string | null;
  branch_id: string | null;
  sr_user_id: string | null;
  source_type: string | null;
  source_ref: string | null;
  message_body: string;
  status: WaStatus;
  scheduled_for: string;
  approved_at: string | null;
  manual_sent_at: string | null;
  provider_message_id: string | null;
  failure_reason: string | null;
  attempts: number;
  created_at: string;
  can_approve: boolean;
  wa_link: string;
};

export type WaOptOut = {
  id: string;
  phone_normalized: string;
  recipient_name: string | null;
  reason: string | null;
  created_at: string;
};

export type WaSettings = {
  api_enabled: boolean;
  business_number: string | null;
  daily_cap: number;
  per_phone_daily_cap: number;
  duplicate_window_days: number;
  company_name: string | null;
};

export type WaCentre = {
  settings: WaSettings;
  provider_env_vars: string[];
  can_manage: boolean;
  is_admin: boolean;
  is_super_admin: boolean;
  templates: WaTemplate[];
  queue: WaQueueRow[];
  summary: Record<string, number>;
  opt_outs: WaOptOut[];
  opt_out_count: number;
};

export type WaCandidate = {
  template_kind: string;
  recipient_type: string;
  recipient_name: string | null;
  phone: string | null;
  phone_normalized: string | null;
  opted_out: boolean;
  duplicate: boolean;
  source_ref: string | null;
  message_preview: string;
  variables: Record<string, string>;
};

export function shapeWaCentre(raw: unknown): WaCentre {
  const r = (raw ?? {}) as Partial<WaCentre>;
  return {
    settings: {
      api_enabled: false,
      business_number: null,
      daily_cap: 200,
      per_phone_daily_cap: 3,
      duplicate_window_days: 7,
      company_name: null,
      ...(r.settings ?? {}),
    },
    provider_env_vars: r.provider_env_vars ?? [...WA_PROVIDER_ENV_VARS],
    can_manage: Boolean(r.can_manage),
    is_admin: Boolean(r.is_admin),
    is_super_admin: Boolean(r.is_super_admin),
    templates: r.templates ?? [],
    queue: r.queue ?? [],
    summary: r.summary ?? {},
    opt_outs: r.opt_outs ?? [],
    opt_out_count: r.opt_out_count ?? 0,
  };
}

/** Queue rows a person may act on right now (approved and
 *  scheduled time reached). Never includes sent rows. */
export function waReadyToSend(rows: readonly WaQueueRow[], now = new Date()): WaQueueRow[] {
  return rows.filter(
    (r) => r.status === "approved" && new Date(r.scheduled_for).getTime() <= now.getTime(),
  );
}

export function waSummaryLine(summary: Record<string, number>): string {
  const parts = WA_STATUSES.filter((s) => (summary[s] ?? 0) > 0).map(
    (s) => `${WA_STATUS_LABELS[s]}: ${summary[s]}`,
  );
  return parts.length ? parts.join(" · ") : "Queue is empty";
}

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}

export async function fetchWaCentre(filter: { status?: string; kind?: string }): Promise<WaCentre> {
  return shapeWaCentre(
    await rpc("wa_centre", {
      p: { status: filter.status || null, kind: filter.kind || null, limit: 300 },
    }),
  );
}

export async function previewWaGenerate(kind: WaKind, lang: "bn" | "en") {
  return rpc<{ kind: string; template_found: boolean; candidates: WaCandidate[] }>(
    "wa_preview_generate",
    { p: { kind, lang, limit: 200 } },
  );
}

export async function generateWaQueue(kind: WaKind, lang: "bn" | "en", scheduledFor?: string) {
  return rpc<{ kind: string; counts: Record<string, number>; candidates: number }>("wa_generate", {
    p: { kind, lang, limit: 200, scheduled_for: scheduledFor || null },
  });
}

export async function enqueueWaMessage(p: Record<string, unknown>) {
  return rpc<{ status: string; id?: string }>("wa_enqueue", { p });
}

export async function waQueueAction(p: Record<string, unknown>) {
  return rpc<{ id: string; status: string }>("wa_queue_action", { p });
}

export async function upsertWaTemplate(p: Record<string, unknown>) {
  return rpc<string>("wa_upsert_template", { p });
}

export async function setWaOptOut(p: Record<string, unknown>) {
  return rpc<{ phone: string; opt_out: boolean }>("wa_set_opt_out", { p });
}

export async function setWaSettings(p: Record<string, unknown>) {
  return rpc<{ api_enabled: boolean }>("wa_set_settings", { p });
}

/**
 * Ask the server route to API-send one approved row. The
 * route stays disabled (503, configured:false) until the
 * Vercel env vars exist and the API switch is on; the queue
 * row is NOT marked sent in that case.
 */
export async function requestWaApiSend(
  queueId: string,
): Promise<{ ok: boolean; configured: boolean; message: string }> {
  const { data: session } = await supabase.auth.getSession();
  const token = session.session?.access_token;
  const res = await fetch("/api/whatsapp-send", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ queue_id: queueId }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    configured?: boolean;
    message?: string;
    status?: string;
  };
  return {
    ok: res.ok,
    configured: Boolean(body.configured),
    message:
      body.message ?? (res.ok ? "Sent via WhatsApp API" : "WhatsApp API is not configured yet"),
  };
}

export function waExcelSheets(centre: WaCentre) {
  return [
    {
      name: "WhatsApp queue",
      rows: [
        ["Status", "Kind", "Recipient", "Phone", "Source", "Scheduled", "Message", "Created"],
        ...centre.queue.map((q) => [
          WA_STATUS_LABELS[q.status] ?? q.status,
          WA_KIND_LABELS[q.template_kind] ?? q.template_kind,
          q.recipient_name ?? "",
          q.phone_normalized,
          q.source_ref ?? "",
          q.scheduled_for,
          q.message_body,
          q.created_at,
        ]),
      ],
    },
    {
      name: "Opt-outs",
      rows: [
        ["Phone", "Name", "Reason", "Since"],
        ...centre.opt_outs.map((o) => [
          o.phone_normalized,
          o.recipient_name ?? "",
          o.reason ?? "",
          o.created_at,
        ]),
      ],
    },
  ];
}
