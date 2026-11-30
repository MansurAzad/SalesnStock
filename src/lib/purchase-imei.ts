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
