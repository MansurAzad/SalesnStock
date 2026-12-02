export const SERVICE_STATUSES = [
  "received",
  "diagnosing",
  "waiting_parts",
  "repairing",
  "ready",
  "handed_over",
  "cancelled",
] as const;

export type ServiceStatus = (typeof SERVICE_STATUSES)[number];

const NEXT_STATUSES: Record<ServiceStatus, readonly ServiceStatus[]> = {
  received: ["received", "diagnosing", "cancelled"],
  diagnosing: ["diagnosing", "waiting_parts", "repairing", "ready", "cancelled"],
  waiting_parts: ["waiting_parts", "repairing", "cancelled"],
  repairing: ["repairing", "waiting_parts", "ready", "cancelled"],
  ready: ["ready", "repairing", "handed_over"],
  handed_over: [],
  cancelled: [],
};

export function nextServiceStatuses(status: string): readonly ServiceStatus[] {
  return SERVICE_STATUSES.includes(status as ServiceStatus)
    ? NEXT_STATUSES[status as ServiceStatus]
    : [];
}

import { toEnglishDigits } from "@/lib/productForm";

export function parseWarrantyMonths(value: string): number | null {
  const months = Number(toEnglishDigits(value));
  return Number.isInteger(months) && months >= 0 && months <= 120 ? months : null;
}
