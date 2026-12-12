import { taka } from "@/lib/erp";

/**
 * Windows 11 Widgets Board data ("Firoza আজকের হিসাব").
 *
 * The widget has no server endpoint and no credentials: the signed-in
 * dashboard posts the totals it already shows the user to the service
 * worker (public/widget-sw-v1.js), which caches them on the device
 * and re-renders the Adaptive Card. Where widgets are unsupported
 * (Android, iOS, macOS) this is a silent no-op.
 *
 * Privacy: anyone who can open the PC's Widgets Board can read these
 * totals. Only headline totals are sent — never customer names,
 * phone numbers or IMEI numbers.
 */
export const WIDGET_TAG = "firoza-today";

export interface WidgetTotals {
  scope: string;
  todaySales: string;
  partnerDue: string;
  kistiOverdue: string;
  updatedAt: string;
}

export function buildWidgetTotals(input: {
  scope: string;
  todaySales: number;
  partnerDue: number;
  kistiOverdue: number;
  now?: Date;
}): WidgetTotals {
  const now = input.now ?? new Date();
  const time = now.toLocaleTimeString("bn-BD", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Dhaka",
  });
  return {
    scope: input.scope,
    todaySales: taka(input.todaySales),
    partnerDue: taka(input.partnerDue),
    kistiOverdue: taka(input.kistiOverdue),
    updatedAt: `সর্বশেষ হালনাগাদ: ${time}`,
  };
}

/** Post fresh totals to the service worker; no-op without one. */
export function postWidgetTotals(totals: WidgetTotals): void {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.controller?.postMessage({
      type: "widget-data",
      tag: WIDGET_TAG,
      data: totals,
    });
  } catch {
    // Widget support is best-effort; never break the dashboard.
  }
}
