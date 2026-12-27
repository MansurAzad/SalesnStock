/**
 * Dealer House 360 final phases — stock 360 UI: detailed IMEI stock
 * (age / supplier / shelf / condition / damage), Super Admin item edit,
 * opening-stock paste import, accessory quantity stock + movements,
 * movement ledger with SA reversal, branch×brand / supplier / ageing /
 * damage / low-stock reports (Excel + print), and stocktake.
 *
 * Self-contained on purpose: shaping helpers are component-local (no
 * dealer-final import) and every new table/RPC is reached through an
 * untyped Supabase handle, so this file compiles before the final-phase
 * migrations/types land. Assumed server contract (integration step):
 *   tables  inventory_items(+received_on,condition,shelf_location,
 *           damage_note,supplier_id), products(+sku,color,ram,storage),
 *           accessory_stock, accessory_movements, inventory_movements,
 *           stock_counts, stock_count_lines
 *   RPCs    update_inventory_item_360, import_opening_stock,
 *           record_accessory_movement, reverse_stock_movement,
 *           create_stock_count, record_stock_count_line,
 *           approve_stock_count   (all args prefixed `_`)
 * Cost is never selected directly (migration 0091): it is merged in via
 * fetchItemCosts and rendered only when canSeeCost(roles). All writes go
 * through RPCs; the role gates here only decide which buttons render.
 */
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  AlertTriangle,
  ClipboardCheck,
  Download,
  PackagePlus,
  Pencil,
  Printer,
  RotateCcw,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { taka, useProducts } from "@/lib/erp";
import { canSeeCost, fetchItemCosts, toCostMap, toCostRecord } from "@/lib/cost";
import { setGlobalBranch } from "@/lib/global-branch";
import { useT } from "@/lib/i18n";
import { downloadXlsx, type XlsxSheet } from "@/lib/xlsx";
import { enqueue, isNetworkError } from "@/lib/offline";
import {
  PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
  buildAccessorySaleOfflinePayload,
} from "@/lib/dealer-accounting-0113";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";

const db = supabase as unknown as SupabaseClient;

export type Stock360Branch = { id: string; name: string; brand?: string | null };
export type Stock360SectionProps = {
  branch: string;
  branches: Stock360Branch[];
  me: { id: string; roles: string[]; branch_id: string | null } | null;
};

type Row = Record<string, unknown>;
const s = (r: Row | null | undefined, k: string): string => {
  const v = r?.[k];
  return v === null || v === undefined ? "" : String(v);
};
const n = (v: unknown): number => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};
const todayDhaka = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
const fmtDate = (v: string) => (v ? v.slice(0, 10) : "—");

/** Whole days from received date to today (never negative). */
function ageDays(receivedOn: string, today: string): number | null {
  if (!receivedOn) return null;
  const a = Date.parse(receivedOn.slice(0, 10) + "T00:00:00Z");
  const b = Date.parse(today + "T00:00:00Z");
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.round((b - a) / 86_400_000));
}
const AGE_BUCKETS = ["0-30", "31-60", "61-90", "91-180", "180+"] as const;
function ageingBucket(days: number | null): string {
  if (days === null) return "—";
  if (days <= 30) return "0-30";
  if (days <= 60) return "31-60";
  if (days <= 90) return "61-90";
  if (days <= 180) return "91-180";
  return "180+";
}

async function fetchRows(
  table: string,
  select: string,
  orderCol: string,
  ascending = true,
  cap = 5000,
): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; from < cap; from += 1000) {
    const { data, error } = await db
      .from(table)
      .select(select)
      .order(orderCol, { ascending })
      .range(from, Math.min(from + 999, cap - 1));
    if (error) throw new Error(error.message);
    const page = (data ?? []) as unknown as Row[];
    out.push(...page);
    if (page.length < 1000) break;
  }
  return out;
}
async function rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(error.message);
  return data;
}

function escapeHtml(v: string): string {
  return v
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function openPrintWindow(title: string, body: string): boolean {
  const w = window.open("", "_blank", "width=900,height=900");
  if (!w) return false;
  w.document.write(
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
      `<style>body{font-family:system-ui,sans-serif;margin:24px;color:#111}` +
      `table{width:100%;border-collapse:collapse;margin:8px 0 20px}` +
      `td,th{border:1px solid #ccc;padding:5px 7px;text-align:left;font-size:13px}` +
      `.r{text-align:right}h2{margin:18px 0 4px}</style></head><body>${body}</body></html>`,
  );
  w.document.close();
  setTimeout(() => w.print(), 250);
  return true;
}
const htmlTable = (head: string[], rows: (string | number)[][]) =>
  `<table><thead><tr>${head.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>` +
  `<tbody>${rows
    .map(
      (r) =>
        `<tr>${r
          .map(
            (c) => `<td class="${typeof c === "number" ? "r" : ""}">${escapeHtml(String(c))}</td>`,
          )
          .join("")}</tr>`,
    )
    .join("")}</tbody></table>`;

const ITEM_SELECT =
  "id,imei,imei2,branch_id,product_id,status,supplier,supplier_id,received_on,condition," +
  "shelf_location,damage_note,created_at," +
  "products(brand,model,variant,sku,color,ram,storage,sale_price,kind,min_stock)";
const ACCESSORY_KINDS = ["in", "out", "sale", "transfer", "damage", "restore", "adjust"] as const;
const ITEM_STATUSES = ["in_stock", "sold", "damaged", "returned", "transferred", "reserved"];
const CONDITIONS = ["new", "good", "used", "damaged", "dead"];

type Item = {
  raw: Row;
  id: string;
  imei: string;
  imei2: string;
  branchId: string;
  productId: string;
  status: string;
  supplierName: string;
  receivedOn: string;
  condition: string;
  shelf: string;
  damageNote: string;
  brand: string;
  label: string;
  variantBits: string;
  salePrice: number;
  kind: string;
  age: number | null;
};

export function Stock360Section({ branch, branches, me }: Stock360SectionProps) {
  const { t } = useT();
  const qc = useQueryClient();
  const roles = me?.roles ?? [];
  const superAdmin = roles.includes("super_admin");
  const canCount = roles.some((r) => ["super_admin", "dealer_admin", "dealer_manager"].includes(r));
  const showCost = canSeeCost(roles);
  const today = todayDhaka();

  const [selBranch, setSelBranch] = useState(branch || "all");
  useEffect(() => setSelBranch(branch || "all"), [branch]);
  const [search, setSearch] = useState("");
  const [statusF, setStatusF] = useState("in_stock");
  const [conditionF, setConditionF] = useState("all");
  const [brandF, setBrandF] = useState("all");
  const [busy, setBusy] = useState("");
  const [editItem, setEditItem] = useState<Item | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [accMoveOpen, setAccMoveOpen] = useState(false);
  const [reverseOf, setReverseOf] = useState<{ id: string; source: string } | null>(null);
  const [countCreateOpen, setCountCreateOpen] = useState(false);
  const [editPaymentOf, setEditPaymentOf] = useState<{
    id: string;
    paymentMethod: string;
    paymentReference: string;
    chequeNo: string;
    chequeDate: string;
  } | null>(null);
  const [selCount, setSelCount] = useState("");

  const productsQ = useProducts();
  const itemsQ = useQuery({
    queryKey: ["stock360-items"],
    queryFn: () => fetchRows("inventory_items", ITEM_SELECT, "created_at", false),
    retry: false,
  });
  const suppliersQ = useQuery({
    queryKey: ["stock360-suppliers"],
    queryFn: () => fetchRows("suppliers", "id,name", "name"),
    retry: false,
  });
  const accStockQ = useQuery({
    queryKey: ["stock360-accessory-stock"],
    queryFn: () =>
      fetchRows(
        "accessory_stock",
        "id,product_id,branch_id,qty_on_hand,qty,qty_damaged,created_at,updated_at",
        "created_at",
        false,
      ),
    retry: false,
  });
  const accMoveQ = useQuery({
    queryKey: ["stock360-accessory-movements"],
    queryFn: () =>
      fetchRows(
        "accessory_movements",
        "id,product_id,branch_id,movement_type,qty_delta,qty,damaged_delta,sale_price,reference,reason,note,moved_on,transaction_id,transfer_group,reverses_id,reversed_by,reversed_at,created_by,created_at,payment_method,payment_status,cheque_no,cheque_date",
        "created_at",
        false,
        1000,
      ),
    retry: false,
  });
  const movementsQ = useQuery({
    queryKey: ["stock360-movements"],
    queryFn: () => fetchRows("inventory_movements", "*", "moved_at", false, 1000),
    retry: false,
  });
  const countsQ = useQuery({
    queryKey: ["stock360-counts"],
    queryFn: () => fetchRows("stock_counts", "*", "created_at", false, 200),
    retry: false,
  });
  const countLinesQ = useQuery({
    queryKey: ["stock360-count-lines"],
    queryFn: () => fetchRows("stock_count_lines", "*", "created_at", false, 5000),
    retry: false,
  });

  const branchName = useMemo(() => new Map(branches.map((b) => [b.id, b.name])), [branches]);
  const supplierNameById = useMemo(
    () => new Map((suppliersQ.data ?? []).map((r) => [s(r, "id"), s(r, "name")])),
    [suppliersQ.data],
  );
  const productById = useMemo(
    () => new Map((productsQ.data ?? []).map((p) => [p.id, p])),
    [productsQ.data],
  );
  const productLabelOf = (id: string) => {
    const p = productById.get(id);
    return p ? `${p.brand} ${p.model}${p.variant ? " " + p.variant : ""}` : id.slice(0, 8) || "—";
  };

  const allItems: Item[] = useMemo(
    () =>
      (itemsQ.data ?? []).map((raw) => {
        const p = (raw["products"] ?? {}) as Row;
        const receivedOn = s(raw, "received_on") || s(raw, "created_at");
        const bits = [s(p, "sku"), s(p, "color"), s(p, "ram"), s(p, "storage")]
          .filter(Boolean)
          .join(" · ");
        return {
          raw,
          id: s(raw, "id"),
          imei: s(raw, "imei"),
          imei2: s(raw, "imei2"),
          branchId: s(raw, "branch_id"),
          productId: s(raw, "product_id"),
          status: s(raw, "status"),
          supplierName: supplierNameById.get(s(raw, "supplier_id")) || s(raw, "supplier") || "—",
          receivedOn,
          condition: s(raw, "condition"),
          shelf: s(raw, "shelf_location"),
          damageNote: s(raw, "damage_note"),
          brand: s(p, "brand") || "—",
          label: [s(p, "brand"), s(p, "model"), s(p, "variant")].filter(Boolean).join(" ") || "—",
          variantBits: bits,
          salePrice: n(p["sale_price"]),
          kind: s(p, "kind"),
          age: ageDays(receivedOn, today),
        };
      }),
    [itemsQ.data, supplierNameById, today],
  );
  const scoped = useMemo(
    () => (selBranch === "all" ? allItems : allItems.filter((i) => i.branchId === selBranch)),
    [allItems, selBranch],
  );
  const inStock = useMemo(() => scoped.filter((i) => i.status === "in_stock"), [scoped]);

  const costsQ = useQuery({
    queryKey: [
      "stock360-costs",
      scoped
        .map((i) => i.id)
        .sort()
        .join(","),
    ],
    enabled: showCost && scoped.length > 0,
    // Persisted-cache safe: store a plain record, rebuild the Map in
    // select (a persisted Map degrades to {} and crashes .get on reload).
    queryFn: async () => toCostRecord(await fetchItemCosts(scoped.map((i) => i.id))),
    select: toCostMap,
    retry: false,
  });
  const costOf = (id: string) => costsQ.data?.get(id);

  const brands = useMemo(() => [...new Set(scoped.map((i) => i.brand))].sort(), [scoped]);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return scoped.filter(
      (i) =>
        (statusF === "all" || i.status === statusF) &&
        (conditionF === "all" || i.condition === conditionF) &&
        (brandF === "all" || i.brand === brandF) &&
        (!q ||
          [i.imei, i.imei2, i.label, i.variantBits, i.supplierName, i.shelf]
            .join(" ")
            .toLowerCase()
            .includes(q)),
    );
  }, [scoped, search, statusF, conditionF, brandF]);

  // ---- reports (component-local shaping) ----
  const matrix = useMemo(() => {
    const rows = new Map<string, Map<string, number>>();
    for (const i of inStock) {
      const b = branchName.get(i.branchId) ?? i.branchId.slice(0, 8);
      if (!rows.has(b)) rows.set(b, new Map());
      const m = rows.get(b)!;
      m.set(i.brand, (m.get(i.brand) ?? 0) + 1);
    }
    return [...rows.entries()]
      .map(([branchLabel, m]) => ({
        branchLabel,
        cells: brands.map((br) => m.get(br) ?? 0),
        total: [...m.values()].reduce((a, x) => a + x, 0),
      }))
      .sort((a, b) => b.total - a.total);
  }, [inStock, branchName, brands]);

  const supplierWise = useMemo(() => {
    const m = new Map<string, { count: number; value: number; cost: number }>();
    for (const i of inStock) {
      const r = m.get(i.supplierName) ?? { count: 0, value: 0, cost: 0 };
      r.count += 1;
      r.value += i.salePrice;
      r.cost += costOf(i.id) ?? 0;
      m.set(i.supplierName, r);
    }
    return [...m.entries()]
      .map(([supplier, r]) => ({ supplier, ...r }))
      .sort((a, b) => b.count - a.count);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inStock, costsQ.data]);

  const ageing = useMemo(
    () =>
      AGE_BUCKETS.map((bucket) => {
        const rows = inStock.filter((i) => ageingBucket(i.age) === bucket);
        return {
          bucket,
          count: rows.length,
          value: rows.reduce((a, i) => a + i.salePrice, 0),
        };
      }),
    [inStock],
  );
  const damage = useMemo(
    () => scoped.filter((i) => i.condition === "damaged" || i.status === "damaged" || i.damageNote),
    [scoped],
  );

  const accStock = useMemo(
    () =>
      (accStockQ.data ?? [])
        .map((r) => ({
          raw: r,
          id: s(r, "id"),
          productId: s(r, "product_id"),
          branchId: s(r, "branch_id"),
          qty: n(r["qty"] ?? r["quantity"] ?? r["on_hand"]),
        }))
        .filter((r) => selBranch === "all" || r.branchId === selBranch),
    [accStockQ.data, selBranch],
  );

  const lowStock = useMemo(() => {
    const counts = new Map<string, number>();
    for (const i of inStock) counts.set(i.productId, (counts.get(i.productId) ?? 0) + 1);
    for (const a of accStock) counts.set(a.productId, (counts.get(a.productId) ?? 0) + a.qty);
    return (productsQ.data ?? [])
      .filter((p) => p.min_stock > 0)
      .map((p) => ({
        product: `${p.brand} ${p.model}${p.variant ? " " + p.variant : ""}`,
        kind: p.kind,
        onHand: counts.get(p.id) ?? 0,
        min: p.min_stock,
      }))
      .filter((r) => r.onHand < r.min)
      .sort((a, b) => a.onHand - a.min - (b.onHand - b.min));
  }, [productsQ.data, inStock, accStock]);

  const ledger = useMemo(() => {
    const norm = (rows: Row[] | undefined, source: string) =>
      (rows ?? []).map((r) => ({
        id: s(r, "id"),
        source,
        at: s(r, "moved_at") || s(r, "created_at"),
        branchId: s(r, "branch_id"),
        kind: s(r, "movement_type") || s(r, "kind") || s(r, "type"),
        qty: n(r["qty"] ?? r["quantity"]),
        ref: s(r, "imei") || productLabelOf(s(r, "product_id")) || s(r, "item_id").slice(0, 8),
        note: s(r, "note") || s(r, "reason"),
        paymentMethod: s(r, "payment_method"),
        paymentStatus: s(r, "payment_status"),
        paymentReference: s(r, "reference") || s(r, "cheque_no"),
        chequeNo: s(r, "cheque_no"),
        chequeDate: s(r, "cheque_date"),
        reversed: Boolean(r["reversed_at"] || r["reversed"]),
      }));
    return [...norm(movementsQ.data, "inventory"), ...norm(accMoveQ.data, "accessory")]
      .filter((r) => selBranch === "all" || !r.branchId || r.branchId === selBranch)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 300);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [movementsQ.data, accMoveQ.data, selBranch, productById]);

  const counts = countsQ.data ?? [];
  const countLines = (countLinesQ.data ?? []).filter(
    (r) => !selCount || s(r, "count_id") === selCount,
  );

  const errors = [itemsQ, accStockQ, accMoveQ, movementsQ, countsQ, countLinesQ]
    .map((q) => q.error)
    .filter(Boolean) as Error[];

  async function run(key: string, action: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try {
      await action();
      toast.success(t(ok));
      await qc.invalidateQueries({
        predicate: (q) => String(q.queryKey[0]).startsWith("stock360"),
      });
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy("");
    }
  }

  function reportSheets(): XlsxSheet[] {
    return [
      {
        name: "Branch x Brand",
        headerRow: 1,
        rows: [
          [t("Branch"), ...brands, t("Total")],
          ...matrix.map((r) => [r.branchLabel, ...r.cells, r.total]),
        ],
      },
      {
        name: "Supplier wise",
        headerRow: 1,
        rows: [
          [t("Supplier"), t("Phones"), t("Sale value"), ...(showCost ? [t("Cost value")] : [])],
          ...supplierWise.map((r) => [r.supplier, r.count, r.value, ...(showCost ? [r.cost] : [])]),
        ],
      },
      {
        name: "Ageing",
        headerRow: 1,
        rows: [
          [t("Age (days)"), t("Phones"), t("Sale value")],
          ...ageing.map((r) => [r.bucket, r.count, r.value]),
        ],
      },
      {
        name: "Damage register",
        headerRow: 1,
        rows: [
          [t("IMEI"), t("Product"), t("Branch"), t("Condition"), t("Damage note"), t("Received")],
          ...damage.map((i) => [
            i.imei,
            i.label,
            branchName.get(i.branchId) ?? "",
            i.condition,
            i.damageNote,
            fmtDate(i.receivedOn),
          ]),
        ],
      },
      {
        name: "Low stock",
        headerRow: 1,
        rows: [
          [t("Product"), t("Kind"), t("On hand"), t("Minimum stock")],
          ...lowStock.map((r) => [r.product, r.kind, r.onHand, r.min]),
        ],
      },
      {
        name: "Detailed stock",
        headerRow: 1,
        rows: [
          [
            t("IMEI"),
            t("IMEI 2"),
            t("Product"),
            t("Branch"),
            t("Status"),
            t("Condition"),
            t("Shelf"),
            t("Supplier"),
            t("Received"),
            t("Age (days)"),
            t("Sale price"),
            ...(showCost ? [t("Cost")] : []),
          ],
          ...filtered.map((i) => [
            i.imei,
            i.imei2,
            i.label,
            branchName.get(i.branchId) ?? "",
            i.status,
            i.condition,
            i.shelf,
            i.supplierName,
            fmtDate(i.receivedOn),
            i.age ?? "",
            i.salePrice,
            ...(showCost ? [costOf(i.id) ?? ""] : []),
          ]),
        ],
      },
    ];
  }
  function printReports() {
    const body =
      `<h1>${escapeHtml(t("Stock reports"))} — ${escapeHtml(today)}</h1>` +
      `<h2>${escapeHtml(t("Branch × brand"))}</h2>` +
      htmlTable(
        [t("Branch"), ...brands, t("Total")],
        matrix.map((r) => [r.branchLabel, ...r.cells, r.total]),
      ) +
      `<h2>${escapeHtml(t("Supplier-wise stock"))}</h2>` +
      htmlTable(
        [t("Supplier"), t("Phones"), t("Sale value")],
        supplierWise.map((r) => [r.supplier, r.count, r.value]),
      ) +
      `<h2>${escapeHtml(t("Ageing"))}</h2>` +
      htmlTable(
        [t("Age (days)"), t("Phones"), t("Sale value")],
        ageing.map((r) => [r.bucket, r.count, r.value]),
      ) +
      `<h2>${escapeHtml(t("Damage register"))}</h2>` +
      htmlTable(
        [t("IMEI"), t("Product"), t("Branch"), t("Damage note")],
        damage.map((i) => [i.imei, i.label, branchName.get(i.branchId) ?? "", i.damageNote]),
      ) +
      `<h2>${escapeHtml(t("Low stock"))}</h2>` +
      htmlTable(
        [t("Product"), t("On hand"), t("Minimum stock")],
        lowStock.map((r) => [r.product, r.onHand, r.min]),
      );
    if (!openPrintWindow(t("Stock reports"), body)) toast.error(t("Allow pop-ups to print"));
  }

  const summary: [string, string][] = [
    [t("Phones in stock"), String(inStock.length)],
    [t("Sale value"), taka(inStock.reduce((a, i) => a + i.salePrice, 0))],
    ...(showCost
      ? [
          [t("Cost value"), taka(inStock.reduce((a, i) => a + (costOf(i.id) ?? 0), 0))] as [
            string,
            string,
          ],
        ]
      : []),
    [t("Damaged"), String(damage.length)],
    [t("Older than 90 days"), String(inStock.filter((i) => (i.age ?? 0) > 90).length)],
    [t("Accessory units"), String(accStock.reduce((a, r) => a + r.qty, 0))],
    [t("Low-stock products"), String(lowStock.length)],
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={selBranch}
          onValueChange={(v) => {
            if (
              roles.some((r) =>
                [
                  "super_admin",
                  "dealer_admin",
                  "dealer_manager",
                  "owner",
                  "accountant",
                  "auditor",
                ].includes(r),
              )
            )
              setGlobalBranch(v);
            setSelBranch(v);
          }}
        >
          <SelectTrigger className="w-56">
            <SelectValue placeholder={t("Branch")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("All branches")}</SelectItem>
            {branches.map((b) => (
              <SelectItem key={b.id} value={b.id}>
                {b.name}
                {b.brand ? ` (${b.brand})` : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {superAdmin && (
          <Button variant="outline" onClick={() => setImportOpen(true)}>
            <PackagePlus className="mr-1 h-4 w-4" /> {t("Opening stock import")}
          </Button>
        )}
        <Button
          variant="outline"
          onClick={() => downloadXlsx(reportSheets(), `stock-360-${today}.xlsx`)}
        >
          <Download className="mr-1 h-4 w-4" /> {t("Excel")}
        </Button>
        <Button variant="outline" onClick={printReports}>
          <Printer className="mr-1 h-4 w-4" /> {t("Print")}
        </Button>
      </div>

      {errors.length > 0 && (
        <Card className="border-amber-400/60 p-3 text-sm">
          <span className="flex items-center gap-2 font-medium">
            <AlertTriangle className="h-4 w-4" /> {t("Some stock data could not be loaded")}
          </span>
          <span className="text-muted-foreground">{errors[0]?.message}</span>
        </Card>
      )}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {summary.map(([label, value]) => (
          <Card key={label} className="p-3">
            <div className="text-xs text-muted-foreground">{label}</div>
            <div className="text-lg font-bold">{value}</div>
          </Card>
        ))}
      </div>

      {/* Detailed stock */}
      <Card className="space-y-3 p-3 sm:p-4">
        <h3 className="font-semibold">{t("Detailed stock")}</h3>
        <div className="flex flex-wrap gap-2">
          <Input
            className="min-w-44 flex-1"
            placeholder={t("Search IMEI, model, supplier, shelf…")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Select value={statusF} onValueChange={setStatusF}>
            <SelectTrigger className="w-36">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("All statuses")}</SelectItem>
              {ITEM_STATUSES.map((x) => (
                <SelectItem key={x} value={x}>
                  {t(x)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={conditionF} onValueChange={setConditionF}>
            <SelectTrigger className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("All conditions")}</SelectItem>
              {CONDITIONS.map((x) => (
                <SelectItem key={x} value={x}>
                  {t(x)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={brandF} onValueChange={setBrandF}>
            <SelectTrigger className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("All brands")}</SelectItem>
              {brands.map((x) => (
                <SelectItem key={x} value={x}>
                  {x}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {itemsQ.isLoading ? (
          <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
        ) : filtered.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No stock found")}</p>
        ) : (
          <>
            <div className="space-y-2 sm:hidden">
              {filtered.slice(0, 100).map((i) => (
                <div key={i.id} className="rounded-md border p-2 text-sm">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-medium">{i.label}</div>
                      <div className="text-muted-foreground">
                        {i.imei}
                        {i.imei2 ? ` / ${i.imei2}` : ""}
                      </div>
                    </div>
                    <Badge variant="outline">{t(i.status)}</Badge>
                  </div>
                  <div className="mt-1 text-muted-foreground">
                    {branchName.get(i.branchId) ?? "—"} · {i.supplierName} · {t("Age")}:{" "}
                    {i.age === null ? "—" : `${i.age} ${t("days")}`}
                    {i.shelf ? ` · ${t("Shelf")} ${i.shelf}` : ""}
                    {i.condition ? ` · ${t(i.condition)}` : ""}
                  </div>
                  <div className="mt-1 flex items-center justify-between">
                    <span>
                      {taka(i.salePrice)}
                      {showCost && costOf(i.id) !== undefined
                        ? ` · ${t("Cost")} ${taka(costOf(i.id))}`
                        : ""}
                    </span>
                    {superAdmin && (
                      <Button size="sm" variant="ghost" onClick={() => setEditItem(i)}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden overflow-x-auto sm:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("Product")}</TableHead>
                    <TableHead>{t("IMEI")}</TableHead>
                    <TableHead>{t("Branch")}</TableHead>
                    <TableHead>{t("Status")}</TableHead>
                    <TableHead>{t("Supplier")}</TableHead>
                    <TableHead>{t("Received")}</TableHead>
                    <TableHead className="text-right">{t("Age (days)")}</TableHead>
                    <TableHead>{t("Shelf")}</TableHead>
                    <TableHead className="text-right">{t("Sale price")}</TableHead>
                    {showCost && <TableHead className="text-right">{t("Cost")}</TableHead>}
                    {superAdmin && <TableHead />}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.slice(0, 200).map((i) => (
                    <TableRow key={i.id}>
                      <TableCell>
                        {i.label}
                        {i.variantBits && (
                          <div className="text-xs text-muted-foreground">{i.variantBits}</div>
                        )}
                        {i.damageNote && (
                          <div className="text-xs text-destructive">{i.damageNote}</div>
                        )}
                      </TableCell>
                      <TableCell>
                        {i.imei}
                        {i.imei2 ? (
                          <div className="text-xs text-muted-foreground">{i.imei2}</div>
                        ) : null}
                      </TableCell>
                      <TableCell>{branchName.get(i.branchId) ?? "—"}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{t(i.status)}</Badge>
                      </TableCell>
                      <TableCell>{i.supplierName}</TableCell>
                      <TableCell>{fmtDate(i.receivedOn)}</TableCell>
                      <TableCell className="text-right">{i.age ?? "—"}</TableCell>
                      <TableCell>{i.shelf || "—"}</TableCell>
                      <TableCell className="text-right">{taka(i.salePrice)}</TableCell>
                      {showCost && (
                        <TableCell className="text-right">
                          {costOf(i.id) === undefined ? "—" : taka(costOf(i.id))}
                        </TableCell>
                      )}
                      {superAdmin && (
                        <TableCell>
                          <Button size="sm" variant="ghost" onClick={() => setEditItem(i)}>
                            <Pencil className="h-4 w-4" />
                          </Button>
                        </TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            {filtered.length > 200 && (
              <p className="text-xs text-muted-foreground">
                {t("Showing first 200 — narrow the search or download Excel for all")}
              </p>
            )}
          </>
        )}
      </Card>

      {/* Reports */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="space-y-2 p-3 sm:p-4">
          <h3 className="font-semibold">{t("Branch × brand")}</h3>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Branch")}</TableHead>
                  {brands.map((b) => (
                    <TableHead key={b} className="text-right">
                      {b}
                    </TableHead>
                  ))}
                  <TableHead className="text-right">{t("Total")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {matrix.map((r) => (
                  <TableRow key={r.branchLabel}>
                    <TableCell>{r.branchLabel}</TableCell>
                    {r.cells.map((c, idx) => (
                      <TableCell key={idx} className="text-right">
                        {c || "—"}
                      </TableCell>
                    ))}
                    <TableCell className="text-right font-medium">{r.total}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Card>
        <Card className="space-y-2 p-3 sm:p-4">
          <h3 className="font-semibold">{t("Supplier-wise stock")}</h3>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Supplier")}</TableHead>
                  <TableHead className="text-right">{t("Phones")}</TableHead>
                  <TableHead className="text-right">{t("Sale value")}</TableHead>
                  {showCost && <TableHead className="text-right">{t("Cost value")}</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {supplierWise.map((r) => (
                  <TableRow key={r.supplier}>
                    <TableCell>{r.supplier}</TableCell>
                    <TableCell className="text-right">{r.count}</TableCell>
                    <TableCell className="text-right">{taka(r.value)}</TableCell>
                    {showCost && <TableCell className="text-right">{taka(r.cost)}</TableCell>}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Card>
        <Card className="space-y-2 p-3 sm:p-4">
          <h3 className="font-semibold">{t("Ageing")}</h3>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Age (days)")}</TableHead>
                  <TableHead className="text-right">{t("Phones")}</TableHead>
                  <TableHead className="text-right">{t("Sale value")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {ageing.map((r) => (
                  <TableRow key={r.bucket}>
                    <TableCell>{r.bucket}</TableCell>
                    <TableCell className="text-right">{r.count}</TableCell>
                    <TableCell className="text-right">{taka(r.value)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Card>
        <Card className="space-y-2 p-3 sm:p-4">
          <h3 className="font-semibold">{t("Low stock")}</h3>
          {lowStock.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("Nothing below minimum stock")}</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("Product")}</TableHead>
                    <TableHead className="text-right">{t("On hand")}</TableHead>
                    <TableHead className="text-right">{t("Minimum stock")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {lowStock.slice(0, 50).map((r, idx) => (
                    <TableRow key={idx}>
                      <TableCell>{r.product}</TableCell>
                      <TableCell className="text-right font-medium text-destructive">
                        {r.onHand}
                      </TableCell>
                      <TableCell className="text-right">{r.min}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </Card>
      </div>

      <Card className="space-y-2 p-3 sm:p-4">
        <h3 className="font-semibold">{t("Damage register")}</h3>
        {damage.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No damaged stock")}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Product")}</TableHead>
                  <TableHead>{t("IMEI")}</TableHead>
                  <TableHead>{t("Branch")}</TableHead>
                  <TableHead>{t("Condition")}</TableHead>
                  <TableHead>{t("Damage note")}</TableHead>
                  <TableHead>{t("Received")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {damage.slice(0, 100).map((i) => (
                  <TableRow key={i.id}>
                    <TableCell>{i.label}</TableCell>
                    <TableCell>{i.imei}</TableCell>
                    <TableCell>{branchName.get(i.branchId) ?? "—"}</TableCell>
                    <TableCell>{i.condition ? t(i.condition) : t(i.status)}</TableCell>
                    <TableCell>{i.damageNote || "—"}</TableCell>
                    <TableCell>{fmtDate(i.receivedOn)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      {/* Accessory quantity stock */}
      <Card className="space-y-3 p-3 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{t("Accessory stock (quantity)")}</h3>
          <Button size="sm" variant="outline" onClick={() => setAccMoveOpen(true)}>
            {t("Record movement")}
          </Button>
        </div>
        {accStock.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No accessory stock")}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Product")}</TableHead>
                  <TableHead>{t("Branch")}</TableHead>
                  <TableHead className="text-right">{t("Quantity")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {accStock.map((r) => (
                  <TableRow key={r.id || r.productId + r.branchId}>
                    <TableCell>{productLabelOf(r.productId)}</TableCell>
                    <TableCell>{branchName.get(r.branchId) ?? "—"}</TableCell>
                    <TableCell className="text-right font-medium">{r.qty}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      {/* Movement ledger */}
      <Card className="space-y-2 p-3 sm:p-4">
        <h3 className="font-semibold">{t("Stock movement ledger")}</h3>
        {ledger.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No movements")}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("Date")}</TableHead>
                  <TableHead>{t("Type")}</TableHead>
                  <TableHead>{t("Item / product")}</TableHead>
                  <TableHead>{t("Branch")}</TableHead>
                  <TableHead className="text-right">{t("Qty")}</TableHead>
                  <TableHead>{t("Payment method")}</TableHead>
                  <TableHead>{t("Note")}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {ledger.map((r) => (
                  <TableRow key={r.source + r.id}>
                    <TableCell>{fmtDate(r.at)}</TableCell>
                    <TableCell>
                      <Badge variant="outline">{t(r.kind || r.source)}</Badge>
                      {r.reversed && (
                        <Badge variant="destructive" className="ml-1">
                          {t("Reversed")}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>{r.ref}</TableCell>
                    <TableCell>{branchName.get(r.branchId) ?? "—"}</TableCell>
                    <TableCell className="text-right">{r.qty}</TableCell>
                    <TableCell>
                      {r.paymentMethod ? (
                        <>
                          <Badge variant="secondary">
                            {t(PAYMENT_METHOD_LABELS[r.paymentMethod] ?? r.paymentMethod)}
                          </Badge>
                          {r.paymentStatus && r.paymentStatus !== "cleared" && (
                            <Badge variant="outline" className="ml-1">
                              {t(r.paymentStatus)}
                            </Badge>
                          )}
                          {r.paymentReference && (
                            <span className="ml-1 text-xs text-muted-foreground">
                              {r.paymentReference}
                            </span>
                          )}
                        </>
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell>{r.note || "—"}</TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {r.source === "accessory" &&
                          r.kind === "sale" &&
                          r.paymentMethod === "cheque" &&
                          r.paymentStatus === "pending" &&
                          !r.reversed && (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busy !== ""}
                                onClick={() =>
                                  void run(
                                    "acc-cheque",
                                    () =>
                                      rpc("set_accessory_cheque_status", {
                                        _movement: r.id,
                                        _status: "cleared",
                                        _reason: null,
                                      }),
                                    "Cheque cleared",
                                  )
                                }
                              >
                                {t("Cheque cleared")}
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busy !== ""}
                                onClick={() => {
                                  const reason = window.prompt(t("Reason the cheque bounced"));
                                  if (!reason?.trim()) return;
                                  void run(
                                    "acc-cheque",
                                    () =>
                                      rpc("set_accessory_cheque_status", {
                                        _movement: r.id,
                                        _status: "bounced",
                                        _reason: reason.trim(),
                                      }),
                                    "Cheque bounced",
                                  );
                                }}
                              >
                                {t("Cheque bounced")}
                              </Button>
                            </>
                          )}
                        {superAdmin &&
                          r.source === "accessory" &&
                          r.kind === "sale" &&
                          !r.reversed &&
                          r.paymentStatus !== "bounced" && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy !== ""}
                              onClick={() => setEditPaymentOf(r)}
                            >
                              <Pencil className="mr-1 h-4 w-4" /> {t("Edit payment")}
                            </Button>
                          )}
                        {superAdmin && !r.reversed && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setReverseOf({ id: r.id, source: r.source })}
                          >
                            <RotateCcw className="mr-1 h-4 w-4" /> {t("Reverse")}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      {/* Stocktake */}
      <Card className="space-y-3 p-3 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{t("Stocktake")}</h3>
          {canCount && (
            <Button size="sm" variant="outline" onClick={() => setCountCreateOpen(true)}>
              <ClipboardCheck className="mr-1 h-4 w-4" /> {t("New stocktake")}
            </Button>
          )}
        </div>
        {counts.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("No stocktake yet")}</p>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              <Select value={selCount || s(counts[0], "id")} onValueChange={setSelCount}>
                <SelectTrigger className="w-72">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {counts.map((c) => (
                    <SelectItem key={s(c, "id")} value={s(c, "id")}>
                      {fmtDate(s(c, "created_at"))} · {branchName.get(s(c, "branch_id")) ?? "—"} ·{" "}
                      {t(s(c, "status") || "open")}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {canCount && (
                <Button
                  size="sm"
                  disabled={busy === "approve-count"}
                  onClick={() =>
                    void run(
                      "approve-count",
                      () =>
                        rpc("approve_stock_count", {
                          _count_id: selCount || s(counts[0], "id"),
                        }),
                      "Stocktake approved",
                    )
                  }
                >
                  {t("Approve stocktake")}
                </Button>
              )}
            </div>
            <CountLineForm
              items={scoped}
              busy={busy === "count-line"}
              onSave={(args) =>
                run(
                  "count-line",
                  () =>
                    rpc("record_stock_count_line", {
                      _count_id: selCount || s(counts[0], "id"),
                      ...args,
                    }),
                  "Count line saved",
                )
              }
            />
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("IMEI / product")}</TableHead>
                    <TableHead className="text-right">{t("Expected")}</TableHead>
                    <TableHead className="text-right">{t("Counted")}</TableHead>
                    <TableHead className="text-right">{t("Variance")}</TableHead>
                    <TableHead>{t("Note")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {countLines.map((r) => {
                    const exp = n(r["expected_qty"]);
                    const got = n(r["counted_qty"]);
                    return (
                      <TableRow key={s(r, "id")}>
                        <TableCell>{s(r, "imei") || productLabelOf(s(r, "product_id"))}</TableCell>
                        <TableCell className="text-right">{exp}</TableCell>
                        <TableCell className="text-right">{got}</TableCell>
                        <TableCell
                          className={`text-right font-medium ${got - exp !== 0 ? "text-destructive" : ""}`}
                        >
                          {got - exp}
                        </TableCell>
                        <TableCell>{s(r, "note") || "—"}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </Card>

      {editItem && (
        <EditItemDialog
          item={editItem}
          branches={branches}
          products={productsQ.data ?? []}
          suppliers={(suppliersQ.data ?? []).map((r) => ({ id: s(r, "id"), name: s(r, "name") }))}
          cost={costOf(editItem.id)}
          showCost={showCost}
          busy={busy === "edit-item"}
          onClose={() => setEditItem(null)}
          onSave={async (args) => {
            const ok = await run(
              "edit-item",
              () => rpc("update_inventory_item_360", { _item_id: editItem.id, ...args }),
              "Item updated",
            );
            if (ok) setEditItem(null);
          }}
        />
      )}
      {importOpen && (
        <OpeningImportDialog
          branches={branches}
          defaultBranch={selBranch === "all" ? (me?.branch_id ?? branches[0]?.id ?? "") : selBranch}
          products={productsQ.data ?? []}
          suppliers={(suppliersQ.data ?? []).map((r) => ({ id: s(r, "id"), name: s(r, "name") }))}
          today={today}
          busy={busy === "import"}
          onClose={() => setImportOpen(false)}
          onSave={async (args) => {
            const ok = await run(
              "import",
              () => rpc("import_opening_stock", args),
              "Opening stock imported",
            );
            if (ok) setImportOpen(false);
          }}
        />
      )}
      {accMoveOpen && (
        <AccessoryMovementDialog
          branches={branches}
          defaultBranch={selBranch === "all" ? (me?.branch_id ?? branches[0]?.id ?? "") : selBranch}
          products={productsQ.data ?? []}
          today={today}
          busy={busy === "acc-move"}
          onClose={() => setAccMoveOpen(false)}
          onSave={async (args) => {
            const queueOffline = async () => {
              await enqueue(
                "accessory_sale",
                buildAccessorySaleOfflinePayload({
                  productId: String(args["_product_id"]),
                  branchId: String(args["_branch_id"]),
                  qty: Number(args["_qty"]),
                  movedOn: (args["_moved_on"] as string | null) ?? null,
                  note: (args["_note"] as string | null) ?? null,
                  method: String(args["_payment_method"] ?? "cash"),
                  reference: (args["_reference"] as string | null) ?? null,
                  chequeNo: (args["_cheque_no"] as string | null) ?? null,
                  chequeDate: (args["_cheque_date"] as string | null) ?? null,
                }),
                `Accessory sale x${String(args["_qty"])} (${String(args["_payment_method"] ?? "cash")})`,
                me?.id,
              );
              toast.success(
                t(
                  "Offline — accessory sale saved on this device and will sync when internet returns",
                ),
              );
              setAccMoveOpen(false);
            };
            if (args["_kind"] === "sale" && !navigator.onLine) {
              await queueOffline();
              return;
            }
            setBusy("acc-move");
            try {
              await rpc("record_accessory_movement", args);
              toast.success(t("Accessory movement recorded"));
              await qc.invalidateQueries({
                predicate: (q) => String(q.queryKey[0]).startsWith("stock360"),
              });
              setAccMoveOpen(false);
            } catch (e) {
              // Genuine transport failure only — a server rejection
              // (stock, permission, method) is surfaced, never queued.
              if (args["_kind"] === "sale" && isNetworkError(e)) {
                await queueOffline();
              } else {
                toast.error(e instanceof Error ? e.message : String(e));
              }
            } finally {
              setBusy("");
            }
          }}
        />
      )}
      {editPaymentOf && (
        <AccessoryPaymentEditDialog
          movement={editPaymentOf}
          busy={busy === "acc-pay-edit"}
          onClose={() => setEditPaymentOf(null)}
          onSave={async (args) => {
            const ok = await run(
              "acc-pay-edit",
              () => rpc("update_accessory_sale_payment", args),
              "Payment updated",
            );
            if (ok) setEditPaymentOf(null);
          }}
        />
      )}
      {reverseOf && (
        <ReasonDialog
          title={t("Reverse movement")}
          busy={busy === "reverse"}
          onClose={() => setReverseOf(null)}
          onSave={async (reason) => {
            const ok = await run(
              "reverse",
              () =>
                rpc("reverse_stock_movement", {
                  _movement_id: reverseOf.id,
                  _source: reverseOf.source,
                  _reason: reason,
                }),
              "Movement reversed",
            );
            if (ok) setReverseOf(null);
          }}
        />
      )}
      {countCreateOpen && (
        <StocktakeCreateDialog
          branches={branches}
          defaultBranch={selBranch === "all" ? (me?.branch_id ?? branches[0]?.id ?? "") : selBranch}
          busy={busy === "count-create"}
          onClose={() => setCountCreateOpen(false)}
          onSave={async (args) => {
            const ok = await run(
              "count-create",
              async () => {
                const id = await rpc("create_stock_count", args);
                if (typeof id === "string") setSelCount(id);
              },
              "Stocktake created",
            );
            if (ok) setCountCreateOpen(false);
          }}
        />
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Label>{label}</Label>
      {children}
    </div>
  );
}
function ProductSelect({
  products,
  value,
  onChange,
  accessoryOnly = false,
}: {
  products: { id: string; brand: string; model: string; variant: string | null; kind: string }[];
  value: string;
  onChange: (v: string) => void;
  accessoryOnly?: boolean;
}) {
  const { t } = useT();
  const list = accessoryOnly
    ? [...products].sort((a, b) => (a.kind === "accessory" ? -1 : b.kind === "accessory" ? 1 : 0))
    : products;
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger>
        <SelectValue placeholder={t("Select product")} />
      </SelectTrigger>
      <SelectContent>
        {list.map((p) => (
          <SelectItem key={p.id} value={p.id}>
            {p.brand} {p.model}
            {p.variant ? ` ${p.variant}` : ""} ({t(p.kind)})
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
function BranchSelect({
  branches,
  value,
  onChange,
}: {
  branches: Stock360Branch[];
  value: string;
  onChange: (v: string) => void;
}) {
  const { t } = useT();
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger>
        <SelectValue placeholder={t("Select branch")} />
      </SelectTrigger>
      <SelectContent>
        {branches.map((b) => (
          <SelectItem key={b.id} value={b.id}>
            {b.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function EditItemDialog(props: {
  item: Item;
  branches: Stock360Branch[];
  products: { id: string; brand: string; model: string; variant: string | null; kind: string }[];
  suppliers: { id: string; name: string }[];
  cost: number | undefined;
  showCost: boolean;
  busy: boolean;
  onClose: () => void;
  onSave: (args: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useT();
  const i = props.item;
  const [f, setF] = useState({
    imei: i.imei,
    imei2: i.imei2,
    productId: i.productId,
    branchId: i.branchId,
    status: i.status,
    condition: i.condition || "new",
    shelf: i.shelf,
    receivedOn: fmtDate(i.receivedOn) === "—" ? "" : fmtDate(i.receivedOn),
    supplierId: s(i.raw, "supplier_id"),
    damageNote: i.damageNote,
    cost: props.cost === undefined ? "" : String(props.cost),
    reason: "",
  });
  const set = (k: keyof typeof f) => (v: string) => setF((x) => ({ ...x, [k]: v }));
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("Edit stock item")}</DialogTitle>
          <DialogDescription>{i.label}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("IMEI")}>
            <Input value={f.imei} onChange={(e) => set("imei")(e.target.value)} />
          </Field>
          <Field label={t("IMEI 2")}>
            <Input value={f.imei2} onChange={(e) => set("imei2")(e.target.value)} />
          </Field>
          <Field label={t("Product")}>
            <ProductSelect
              products={props.products}
              value={f.productId}
              onChange={set("productId")}
            />
          </Field>
          <Field label={t("Branch")}>
            <BranchSelect branches={props.branches} value={f.branchId} onChange={set("branchId")} />
          </Field>
          <Field label={t("Status")}>
            <Select value={f.status} onValueChange={set("status")}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ITEM_STATUSES.map((x) => (
                  <SelectItem key={x} value={x}>
                    {t(x)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label={t("Condition")}>
            <Select value={f.condition} onValueChange={set("condition")}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CONDITIONS.map((x) => (
                  <SelectItem key={x} value={x}>
                    {t(x)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label={t("Shelf location")}>
            <Input value={f.shelf} onChange={(e) => set("shelf")(e.target.value)} />
          </Field>
          <Field label={t("Received date")}>
            <Input
              type="date"
              value={f.receivedOn}
              onChange={(e) => set("receivedOn")(e.target.value)}
            />
          </Field>
          <Field label={t("Supplier")}>
            <Select
              value={f.supplierId || "none"}
              onValueChange={(v) => set("supplierId")(v === "none" ? "" : v)}
            >
              <SelectTrigger>
                <SelectValue placeholder={t("Select supplier")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t("No supplier")}</SelectItem>
                {props.suppliers.map((x) => (
                  <SelectItem key={x.id} value={x.id}>
                    {x.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {props.showCost && (
            <Field label={t("Cost")}>
              <Input
                type="number"
                min="0"
                value={f.cost}
                onChange={(e) => set("cost")(e.target.value)}
              />
            </Field>
          )}
          <div className="sm:col-span-2">
            <Field label={t("Damage note")}>
              <Textarea value={f.damageNote} onChange={(e) => set("damageNote")(e.target.value)} />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label={t("Reason (required)")}>
              <Textarea value={f.reason} onChange={(e) => set("reason")(e.target.value)} />
            </Field>
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={props.busy || !f.reason.trim() || !f.imei.trim()}
            onClick={() =>
              void props.onSave({
                _imei: f.imei.trim(),
                _imei2: f.imei2.trim() || null,
                _product_id: f.productId,
                _branch_id: f.branchId,
                _status: f.status,
                _condition: f.condition,
                _shelf_location: f.shelf.trim() || null,
                _received_on: f.receivedOn || null,
                _supplier_id: f.supplierId || null,
                _damage_note: f.damageNote.trim() || null,
                _purchase_price: props.showCost && f.cost !== "" ? n(f.cost) : null,
                _reason: f.reason.trim(),
              })
            }
          >
            {t("Save")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Parse pasted opening stock: plain IMEI lines for the chosen product,
 *  `imei,imei2,cost` lines, or CSV with a product_id header/column. */
function parseOpeningImport(text: string, defaultProductId: string) {
  const rows: {
    product_id: string;
    imei: string;
    imei2: string | null;
    purchase_price: number | null;
  }[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let header: string[] | null = null;
  lines.forEach((line, idx) => {
    const cells = line.split(/[,\t;]/).map((c) => c.trim());
    const lower = cells.map((c) => c.toLowerCase());
    if (lower.includes("imei") || lower.includes("product_id")) {
      header = lower;
      return;
    }
    let productId = defaultProductId;
    let imei = "";
    let imei2 = "";
    let cost: number | null = null;
    if (header) {
      const at = (name: string) => cells[header!.indexOf(name)] ?? "";
      productId = at("product_id") || defaultProductId;
      imei = at("imei");
      imei2 = at("imei2");
      cost = at("cost") || at("purchase_price") ? n(at("cost") || at("purchase_price")) : null;
    } else if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(cells[0] ?? "")) {
      [productId, imei, imei2] = [cells[0] ?? "", cells[1] ?? "", cells[2] ?? ""];
      cost = cells[3] ? n(cells[3]) : null;
    } else {
      [imei, imei2] = [cells[0] ?? "", cells[1] ?? ""];
      cost = cells[2] ? n(cells[2]) : null;
    }
    if (!productId) errors.push(`Line ${idx + 1}: product missing`);
    else if (!imei) errors.push(`Line ${idx + 1}: IMEI missing`);
    else if (seen.has(imei)) errors.push(`Line ${idx + 1}: duplicate IMEI ${imei}`);
    else {
      seen.add(imei);
      rows.push({ product_id: productId, imei, imei2: imei2 || null, purchase_price: cost });
    }
  });
  return { rows, errors };
}

function OpeningImportDialog(props: {
  branches: Stock360Branch[];
  defaultBranch: string;
  products: { id: string; brand: string; model: string; variant: string | null; kind: string }[];
  suppliers: { id: string; name: string }[];
  today: string;
  busy: boolean;
  onClose: () => void;
  onSave: (args: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useT();
  const [branchId, setBranchId] = useState(props.defaultBranch);
  const [productId, setProductId] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const [receivedOn, setReceivedOn] = useState(props.today);
  const [cost, setCost] = useState("");
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const parsed = useMemo(() => parseOpeningImport(text, productId), [text, productId]);
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("Opening stock import")}</DialogTitle>
          <DialogDescription>
            {t(
              "Paste one IMEI per line for the chosen product, imei,imei2,cost lines, or CSV with product_id,imei columns.",
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("Branch")}>
            <BranchSelect branches={props.branches} value={branchId} onChange={setBranchId} />
          </Field>
          <Field label={t("Product (for plain IMEI lines)")}>
            <ProductSelect products={props.products} value={productId} onChange={setProductId} />
          </Field>
          <Field label={t("Supplier")}>
            <Select
              value={supplierId || "none"}
              onValueChange={(v) => setSupplierId(v === "none" ? "" : v)}
            >
              <SelectTrigger>
                <SelectValue placeholder={t("Select supplier")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t("No supplier")}</SelectItem>
                {props.suppliers.map((x) => (
                  <SelectItem key={x.id} value={x.id}>
                    {x.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label={t("Received date")}>
            <Input type="date" value={receivedOn} onChange={(e) => setReceivedOn(e.target.value)} />
          </Field>
          <Field label={t("Default cost (optional)")}>
            <Input type="number" min="0" value={cost} onChange={(e) => setCost(e.target.value)} />
          </Field>
        </div>
        <Field label={t("IMEI list / CSV")}>
          <Textarea
            rows={8}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={"356789123456789\n356789123456790"}
          />
        </Field>
        <p className="text-sm text-muted-foreground">
          {parsed.rows.length} {t("phones ready")}
          {parsed.errors.length > 0 && (
            <span className="text-destructive"> · {parsed.errors.slice(0, 3).join("; ")}</span>
          )}
        </p>
        <Field label={t("Reason (required)")}>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={
              props.busy ||
              !branchId ||
              parsed.rows.length === 0 ||
              parsed.errors.length > 0 ||
              !reason.trim()
            }
            onClick={() =>
              void props.onSave({
                _branch_id: branchId,
                _supplier_id: supplierId || null,
                _received_on: receivedOn || null,
                _rows: parsed.rows.map((r) => ({
                  ...r,
                  purchase_price: r.purchase_price ?? (cost === "" ? null : n(cost)),
                })),
                _reason: reason.trim(),
              })
            }
          >
            {t("Import")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function AccessoryMovementDialog(props: {
  branches: Stock360Branch[];
  defaultBranch: string;
  products: { id: string; brand: string; model: string; variant: string | null; kind: string }[];
  today: string;
  busy: boolean;
  onClose: () => void;
  onSave: (args: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useT();
  const [f, setF] = useState({
    productId: "",
    branchId: props.defaultBranch,
    kind: "in",
    qty: "",
    toBranchId: "",
    date: props.today,
    note: "",
    method: "cash",
    reference: "",
    chequeNo: "",
    chequeDate: "",
  });
  const set = (k: keyof typeof f) => (v: string) => setF((x) => ({ ...x, [k]: v }));
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("Accessory movement")}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("Product")}>
            <ProductSelect
              products={props.products}
              value={f.productId}
              onChange={set("productId")}
              accessoryOnly
            />
          </Field>
          <Field label={t("Branch")}>
            <BranchSelect branches={props.branches} value={f.branchId} onChange={set("branchId")} />
          </Field>
          <Field label={t("Movement type")}>
            <Select value={f.kind} onValueChange={set("kind")}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ACCESSORY_KINDS.map((x) => (
                  <SelectItem key={x} value={x}>
                    {t(x)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label={t("Quantity")}>
            <Input
              type="number"
              min="1"
              value={f.qty}
              onChange={(e) => set("qty")(e.target.value)}
            />
          </Field>
          {f.kind === "transfer" && (
            <Field label={t("To branch")}>
              <BranchSelect
                branches={props.branches}
                value={f.toBranchId}
                onChange={set("toBranchId")}
              />
            </Field>
          )}
          <Field label={t("Date")}>
            <Input type="date" value={f.date} onChange={(e) => set("date")(e.target.value)} />
          </Field>
          {f.kind === "sale" && (
            <>
              <Field label={t("Payment method")}>
                <Select value={f.method} onValueChange={set("method")}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PAYMENT_METHODS.map((m) => (
                      <SelectItem key={m} value={m}>
                        {t(PAYMENT_METHOD_LABELS[m] ?? m)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label={t("Reference (bKash / bank / card no.)")}>
                <Input
                  value={f.reference}
                  onChange={(e) => set("reference")(e.target.value)}
                  placeholder={t("Transaction ID / reference")}
                />
              </Field>
              {f.method === "cheque" && (
                <>
                  <Field label={t("Cheque number")}>
                    <Input value={f.chequeNo} onChange={(e) => set("chequeNo")(e.target.value)} />
                  </Field>
                  <Field label={t("Cheque date")}>
                    <Input
                      type="date"
                      value={f.chequeDate}
                      onChange={(e) => set("chequeDate")(e.target.value)}
                    />
                  </Field>
                </>
              )}
              <p className="text-xs text-muted-foreground sm:col-span-2">
                {t(
                  "Only cash counts in Daily Cash. bKash / Nagad / bank / card money goes to its own account.",
                )}
              </p>
            </>
          )}
          <div className="sm:col-span-2">
            <Field label={t("Note")}>
              <Textarea value={f.note} onChange={(e) => set("note")(e.target.value)} />
            </Field>
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={
              props.busy ||
              !f.productId ||
              !f.branchId ||
              n(f.qty) <= 0 ||
              (f.kind === "transfer" && !f.toBranchId)
            }
            onClick={() =>
              void props.onSave({
                _product_id: f.productId,
                _branch_id: f.branchId,
                _kind: f.kind,
                _qty: n(f.qty),
                _to_branch_id: f.kind === "transfer" ? f.toBranchId : null,
                _moved_on: f.date || null,
                _note: f.note.trim() || null,
                _payment_method: f.kind === "sale" ? f.method : "cash",
                _reference: f.kind === "sale" ? f.reference.trim() || null : null,
                _cheque_no:
                  f.kind === "sale" && f.method === "cheque" ? f.chequeNo.trim() || null : null,
                _cheque_date:
                  f.kind === "sale" && f.method === "cheque" ? f.chequeDate || null : null,
              })
            }
          >
            {t("Save")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function AccessoryPaymentEditDialog(props: {
  movement: {
    id: string;
    paymentMethod: string;
    paymentReference: string;
    chequeNo: string;
    chequeDate: string;
  };
  busy: boolean;
  onClose: () => void;
  onSave: (args: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useT();
  const [f, setF] = useState({
    method: props.movement.paymentMethod || "cash",
    reference: props.movement.paymentReference || "",
    chequeNo: props.movement.chequeNo || "",
    chequeDate: props.movement.chequeDate ? props.movement.chequeDate.slice(0, 10) : "",
    reason: "",
  });
  const set = (k: keyof typeof f) => (v: string) => setF((x) => ({ ...x, [k]: v }));
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("Edit payment")}</DialogTitle>
          <DialogDescription>
            {t("Correct the payment method of this accessory sale. Daily Cash follows the method.")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("Payment method")}>
            <Select value={f.method} onValueChange={set("method")}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PAYMENT_METHODS.map((m) => (
                  <SelectItem key={m} value={m}>
                    {t(PAYMENT_METHOD_LABELS[m] ?? m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label={t("Reference (bKash / bank / card no.)")}>
            <Input value={f.reference} onChange={(e) => set("reference")(e.target.value)} />
          </Field>
          {f.method === "cheque" && (
            <>
              <Field label={t("Cheque number")}>
                <Input value={f.chequeNo} onChange={(e) => set("chequeNo")(e.target.value)} />
              </Field>
              <Field label={t("Cheque date")}>
                <Input
                  type="date"
                  value={f.chequeDate}
                  onChange={(e) => set("chequeDate")(e.target.value)}
                />
              </Field>
            </>
          )}
          <div className="sm:col-span-2">
            <Field label={t("Reason (required)")}>
              <Textarea value={f.reason} onChange={(e) => set("reason")(e.target.value)} />
            </Field>
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={props.busy || !f.reason.trim()}
            onClick={() =>
              void props.onSave({
                _movement: props.movement.id,
                _method: f.method,
                _reference: f.reference.trim() || null,
                _cheque_no: f.method === "cheque" ? f.chequeNo.trim() || null : null,
                _cheque_date: f.method === "cheque" ? f.chequeDate || null : null,
                _reason: f.reason.trim(),
              })
            }
          >
            {t("Save")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ReasonDialog(props: {
  title: string;
  busy: boolean;
  onClose: () => void;
  onSave: (reason: string) => Promise<void>;
}) {
  const { t } = useT();
  const [reason, setReason] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
        </DialogHeader>
        <Field label={t("Reason (required)")}>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={props.busy || !reason.trim()}
            onClick={() => void props.onSave(reason.trim())}
          >
            {t("Confirm")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function StocktakeCreateDialog(props: {
  branches: Stock360Branch[];
  defaultBranch: string;
  busy: boolean;
  onClose: () => void;
  onSave: (args: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useT();
  const [branchId, setBranchId] = useState(props.defaultBranch);
  const [note, setNote] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && props.onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("New stocktake")}</DialogTitle>
        </DialogHeader>
        <Field label={t("Branch")}>
          <BranchSelect branches={props.branches} value={branchId} onChange={setBranchId} />
        </Field>
        <Field label={t("Note")}>
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onClose}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={props.busy || !branchId}
            onClick={() => void props.onSave({ _branch_id: branchId, _note: note.trim() || null })}
          >
            {t("Create")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CountLineForm(props: {
  items: Item[];
  busy: boolean;
  onSave: (args: Record<string, unknown>) => Promise<boolean>;
}) {
  const { t } = useT();
  const [imei, setImei] = useState("");
  const [counted, setCounted] = useState("1");
  const [note, setNote] = useState("");
  const match = props.items.find((i) => i.imei === imei.trim() || i.imei2 === imei.trim());
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="min-w-44 flex-1">
        <Field label={t("Count by IMEI")}>
          <Input
            value={imei}
            onChange={(e) => setImei(e.target.value)}
            placeholder={t("Scan or type IMEI")}
          />
        </Field>
      </div>
      <div className="w-28">
        <Field label={t("Counted qty")}>
          <Input
            type="number"
            min="0"
            value={counted}
            onChange={(e) => setCounted(e.target.value)}
          />
        </Field>
      </div>
      <div className="min-w-36 flex-1">
        <Field label={t("Note")}>
          <Input value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      <Button
        size="sm"
        disabled={props.busy || !imei.trim()}
        onClick={async () => {
          const ok = await props.onSave({
            _item_id: match?.id ?? null,
            _product_id: match?.productId ?? null,
            _imei: imei.trim(),
            _expected_qty: match && match.status === "in_stock" ? 1 : 0,
            _counted_qty: n(counted),
            _note: note.trim() || null,
          });
          if (ok) {
            setImei("");
            setNote("");
          }
        }}
      >
        {t("Add count line")}
      </Button>
      {imei.trim() && (
        <span className="w-full text-xs text-muted-foreground">
          {match ? `${match.label} · ${t(match.status)}` : t("IMEI not found in stock")}
        </span>
      )}
    </div>
  );
}
