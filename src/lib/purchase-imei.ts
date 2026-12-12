import { isValidImei } from "@/lib/imei";

export type PurchaseImeiRow = {
  imei: string;
  imei2: string;
  cost: number;
};

export function parsePurchaseImeiRows(text: string, defaultCost: number): PurchaseImeiRow[] {
  return text
    .split(/\n/)
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row) => {
      const [imei = "", second = "", third = ""] = row.split(/[,\t;]/).map((part) => part.trim());
      const secondIsImeiFormat = /^\d{15,16}$/.test(second);
      const secondIsValidImei = isValidImei(second);
      const secondIsCost = second !== "" && !secondIsImeiFormat && Number.isFinite(Number(second));
      const imei2 =
        secondIsValidImei || secondIsImeiFormat
          ? second
          : !secondIsCost && second !== ""
            ? second
            : "";
      const costText = third || (secondIsCost ? second : "");
      return {
        imei,
        imei2,
        cost: costText ? Number(costText) : defaultCost,
      };
    });
}

/**
 * Validate parsed purchase rows before they reach the server: both IMEIs
 * must be Luhn-valid, and no code may repeat anywhere in the paste — as
 * another row's IMEI, as an IMEI2, or as its own row's IMEI2. Comparison
 * uses the first 15 digits so 15- and 16-digit forms of the same phone
 * still collide. Returns human-readable problems (empty = valid).
 */
export function validatePurchaseImeiRows(rows: readonly PurchaseImeiRow[]): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const key = (code: string) => code.replace(/\s/g, "").slice(0, 15);
  for (const row of rows) {
    if (!isValidImei(row.imei)) problems.push(`Invalid IMEI: ${row.imei || "(blank)"}`);
    if (row.imei2 && !isValidImei(row.imei2)) problems.push(`Invalid IMEI2: ${row.imei2}`);
    for (const code of [row.imei, row.imei2]) {
      if (!code) continue;
      const k = key(code);
      if (seen.has(k)) {
        problems.push(`Duplicate IMEI in this purchase: ${code}`);
      } else {
        seen.set(k, code);
      }
    }
  }
  return problems;
}
