import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { taka, useBranches, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import {
  isButtonPhone,
  looksLikeButtonPhone,
  markingTotals,
  quantityProductLabel,
  type MarkingRow,
} from "@/lib/button-phone";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const selectCls = "h-10 w-full rounded-md border bg-background px-2 text-sm";

async function rpc(name: string, args: Record<string, unknown>) {
  const { data, error } = await supabase.rpc(name as never, args as never);
  if (error) throw error;
  return data as never;
}

/**
 * Button phone (IMEI ছাড়া) centre: mark models, see quantity
 * stock, add quantity, transfer quantity. No IMEI anywhere here.
 */
export function ButtonPhoneSection() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const { data: branches = [] } = useBranches();
  const canMark = !!me?.roles.some((r) =>
    ["super_admin", "dealer_admin", "dealer_manager"].includes(r),
  );
  const [search, setSearch] = useState("");
  const [onlyCandidates, setOnlyCandidates] = useState(false);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [branch, setBranch] = useState("");
  const [toBranch, setToBranch] = useState("");
  const [moveProduct, setMoveProduct] = useState("");
  const [moveKind, setMoveKind] = useState("in");
  const [moveQty, setMoveQty] = useState("");
  const [moveCost, setMoveCost] = useState("");

  const reportQ = useQuery({
    queryKey: ["button-phone-marking"],
    queryFn: async (): Promise<MarkingRow[]> =>
      (await rpc("button_phone_marking_report", { _ids: null })) as MarkingRow[],
  });
  const stockQ = useQuery({
    queryKey: ["button-phone-stock", branch],
    enabled: !!branch,
    queryFn: async () => {
      const { data, error } = await (
        supabase as never as {
          from: (t: string) => {
            select: (c: string) => {
              eq: (
                c: string,
                v: string,
              ) => {
                order: (c: string, o: object) => Promise<{ data: unknown; error: Error | null }>;
              };
            };
          };
        }
      )
        .from("accessory_stock")
        .select(
          "product_id,qty_on_hand,qty_damaged,products!inner(brand,model,variant,kind,tracking_mode,sale_price)",
        )
        .eq("branch_id", branch)
        .order("qty_on_hand", { ascending: false });
      if (error) throw error;
      return (data ?? []) as unknown as Array<{
        product_id: string;
        qty_on_hand: number;
        qty_damaged: number;
        products: {
          brand: string;
          model: string;
          variant: string | null;
          kind: string;
          tracking_mode: string;
          sale_price: number;
        };
      }>;
    },
  });

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (reportQ.data ?? []).filter((r) => {
      if (onlyCandidates && !looksLikeButtonPhone(r) && r.tracking_mode !== "quantity")
        return false;
      if (!q) return true;
      return `${r.brand} ${r.model} ${r.variant ?? ""}`.toLowerCase().includes(q);
    });
  }, [reportQ.data, search, onlyCandidates]);
  const selected = rows.filter((r) => checked[r.product_id]);
  const totals = markingTotals(selected);
  const buttonStock = (stockQ.data ?? []).filter((r) => isButtonPhone(r.products));

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["button-phone-marking"] });
    await qc.invalidateQueries({ queryKey: ["button-phone-stock"] });
    await qc.invalidateQueries({ queryKey: ["products"] });
    await qc.invalidateQueries({ queryKey: ["accessory-products"] });
  };

  const mark = async (mode: "quantity" | "imei") => {
    if (!selected.length) return;
    const msg =
      mode === "quantity"
        ? `${selected.length} ${t("models")} · ${totals.imeiQty} ${t("IMEI phones in stock")} (${taka(totals.imeiValue)}) → ${t("quantity stock, IMEI ছাড়া")}. ${t("Quantity and value stay the same.")}`
        : `${selected.length} ${t("models")} → IMEI`;
    if (!window.confirm(msg)) return;
    setBusy(true);
    try {
      const r = (await rpc("set_product_tracking_mode", {
        _ids: selected.map((x) => x.product_id),
        _mode: mode,
        _confirm: true,
      })) as { changed: number; converted_qty: number; converted_value: number };
      toast.success(
        `${r.changed} ${t("models")} · ${r.converted_qty} ${t("pcs")} · ${taka(r.converted_value)}`,
      );
      setChecked({});
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const move = async () => {
    if (!branch || !moveProduct || Number(moveQty) <= 0) return;
    setBusy(true);
    try {
      if (moveKind === "in" || moveKind === "opening") {
        await rpc("record_accessory_movement", {
          _product_id: moveProduct,
          _branch_id: branch,
          _kind: moveKind,
          _qty: Number(moveQty),
          _unit_cost: moveCost ? Number(moveCost) : null,
          _sale_price: null,
          _to_branch_id: null,
          _reference: null,
          _reason: "Button phone (IMEI ছাড়া)",
        });
      } else {
        await rpc("record_accessory_movement", {
          _product_id: moveProduct,
          _branch_id: branch,
          _kind: moveKind,
          _qty: Number(moveQty),
          _to_branch_id: moveKind === "transfer" ? toBranch || null : null,
          _moved_on: null,
          _note: "Button phone (IMEI ছাড়া)",
          _payment_method: "cash",
          _reference: null,
          _cheque_no: null,
          _cheque_date: null,
        });
      }
      toast.success(t("Button phone quantity recorded"));
      setMoveQty("");
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-3 sm:p-4">
        <div>
          <h3 className="font-semibold">{t("Button phone (IMEI ছাড়া)")}</h3>
          <p className="text-sm text-muted-foreground">
            {t(
              "Mark button-phone models once. After that they are added, given to SRs, sold and returned by quantity only — no IMEI scan anywhere. Smartphone IMEI flow is unchanged.",
            )}
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            className="bg-card sm:max-w-sm"
            placeholder={t("Search brand or model")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={onlyCandidates} onCheckedChange={(v) => setOnlyCandidates(!!v)} />
            {t("Likely button phones only")}
          </label>
        </div>
        {reportQ.isLoading ? <p className="text-sm">{t("Loading…")}</p> : null}
        {reportQ.error ? (
          <p className="text-sm text-destructive">
            {reportQ.error instanceof Error ? reportQ.error.message : String(reportQ.error)}
          </p>
        ) : null}
        <div className="max-h-[50dvh] overflow-y-auto">
          {rows.map((r) => (
            <label key={r.product_id} className="flex items-start gap-2 border-b py-2 text-sm">
              <Checkbox
                disabled={!canMark}
                checked={!!checked[r.product_id]}
                onCheckedChange={(v) => setChecked({ ...checked, [r.product_id]: !!v })}
              />
              <span className="flex-1">
                {r.brand} {r.model} {r.variant ?? ""} · {taka(r.sale_price)}
                {r.tracking_mode === "quantity" ? (
                  <Badge className="ml-2">{t("Button phone (IMEI ছাড়া)")}</Badge>
                ) : null}
                <span className="block text-muted-foreground">
                  IMEI {t("stock")} {r.imei_in_stock_qty} {t("pcs")} · {taka(r.imei_in_stock_value)}{" "}
                  · {t("Quantity stock")} {r.quantity_stock_qty} · SR {r.sr_custody_qty}
                </span>
              </span>
            </label>
          ))}
        </div>
        {canMark ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-muted-foreground">
              {selected.length} {t("models selected")} · {totals.imeiQty} {t("pcs")} ·{" "}
              {taka(totals.imeiValue)}
            </span>
            <Button disabled={busy || !selected.length} onClick={() => mark("quantity")}>
              {t("Mark as button phone (IMEI ছাড়া)")}
            </Button>
            <Button
              variant="outline"
              disabled={busy || !selected.length}
              onClick={() => mark("imei")}
            >
              {t("Back to IMEI")}
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t("Only Super Admin / Dealer Admin / Dealer Manager can mark models.")}
          </p>
        )}
      </Card>

      <Card className="space-y-3 p-3 sm:p-4">
        <h3 className="font-semibold">{t("Button phone quantity stock")}</h3>
        <div className="grid gap-2 sm:grid-cols-3">
          <div>
            <Label>{t("Branch")}</Label>
            <select
              className={selectCls}
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
            >
              <option value="">{t("Select branch")}</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <Label>{t("Button phone model")}</Label>
            <select
              className={selectCls}
              value={moveProduct}
              onChange={(e) => setMoveProduct(e.target.value)}
            >
              <option value="">{t("Select model")}</option>
              {(reportQ.data ?? [])
                .filter((r) => r.tracking_mode === "quantity")
                .map((r) => (
                  <option key={r.product_id} value={r.product_id}>
                    {quantityProductLabel(r)}
                  </option>
                ))}
            </select>
          </div>
          <div>
            <Label>{t("What happened")}</Label>
            <select
              className={selectCls}
              value={moveKind}
              onChange={(e) => setMoveKind(e.target.value)}
            >
              <option value="in">{t("Add quantity (in)")}</option>
              <option value="opening">{t("Opening quantity")}</option>
              <option value="transfer">{t("Transfer to another branch")}</option>
              <option value="damage">{t("Damaged")}</option>
              <option value="restore">{t("Restored from damaged")}</option>
              <option value="adjust">{t("Count correction (+/-)")}</option>
            </select>
          </div>
          {moveKind === "transfer" ? (
            <div>
              <Label>{t("To branch")}</Label>
              <select
                className={selectCls}
                value={toBranch}
                onChange={(e) => setToBranch(e.target.value)}
              >
                <option value="">{t("Select branch")}</option>
                {branches
                  .filter((b) => b.id !== branch)
                  .map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
              </select>
            </div>
          ) : null}
          <div>
            <Label>{t("Quantity")}</Label>
            <Input
              inputMode="numeric"
              value={moveQty}
              onChange={(e) => setMoveQty(e.target.value)}
            />
          </div>
          <div>
            <Label>{t("Cost per piece (optional)")}</Label>
            <Input
              inputMode="decimal"
              value={moveCost}
              onChange={(e) => setMoveCost(e.target.value)}
            />
          </div>
        </div>
        <Button disabled={busy || !branch || !moveProduct || !moveQty} onClick={move}>
          {t("Record quantity")}
        </Button>
        {branch ? (
          buttonStock.length ? (
            <div className="text-sm">
              {buttonStock.map((r) => (
                <div key={r.product_id} className="flex justify-between border-b py-2">
                  <span>{quantityProductLabel(r.products)}</span>
                  <span>
                    {r.qty_on_hand} {t("pcs")} · {taka(r.qty_on_hand * r.products.sale_price)}
                    {r.qty_damaged ? ` · ${t("damaged")} ${r.qty_damaged}` : ""}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {t("No button phone quantity stock in this branch yet.")}
            </p>
          )
        ) : null}
      </Card>
    </div>
  );
}
