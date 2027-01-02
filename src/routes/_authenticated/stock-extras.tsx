import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Download, Printer, Search } from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/BranchPicker";
import { useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import {
  assignStockBin,
  canImportStockExtras,
  canUseStockExtras,
  fetchStock8Centre,
  importApply,
  importPreview,
  importRollback,
  parseImportText,
  runStocktake,
  searchStockBin,
  simSpareAdjust,
  simSparePurchase,
  simSpareReturn,
  simSpareSale,
  simSpareTransfer,
  stock8Summary,
  upsertStockBin,
  IMPORT_KINDS,
  IMPORT_TEMPLATES,
  type BinSearchRow,
  type ImportBatch,
  type ImportKind,
  type SimSpareItem,
} from "@/lib/stock-extras";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export const Route = createFileRoute("/_authenticated/stock-extras")({
  head: () => ({ meta: [{ title: "SIM, spare, bins & import — Dealer ERP" }] }),
  component: StockExtrasPage,
});

const METHODS = ["cash", "bkash", "nagad", "bank", "cheque", "rocket", "card", "online"];
const taka = (n: number | null | undefined) =>
  n === null || n === undefined ? "—" : `৳${Number(n).toLocaleString("en-IN")}`;

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Label className="text-xs">{label}</Label>
      {children}
    </div>
  );
}

function StockExtrasPage() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = me?.roles ?? [];
  const canUse = canUseStockExtras(roles);
  const canImport = canImportStockExtras(roles);
  const [branch, setBranch] = useState("all");
  const query = useQuery({
    queryKey: ["stock8-centre", branch],
    queryFn: () => fetchStock8Centre(branch === "all" ? undefined : branch),
    enabled: canUse,
  });
  const centre = query.data;
  const invalidate = () => qc.invalidateQueries({ queryKey: ["stock8-centre"] });
  const mut = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      toast.success(t("Saved"));
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const run = (fn: () => Promise<unknown>) => mut.mutate(fn);
  const summary = useMemo(() => stock8Summary(centre?.items ?? []), [centre?.items]);

  // SIM/spare form
  const [kind, setKind] = useState("spare");
  const [form, setForm] = useState<Record<string, string>>({
    qty: "1",
    method: "cash",
    low_stock_threshold: "2",
  });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const [selected, setSelected] = useState<SimSpareItem | null>(null);
  const [action, setAction] = useState<Record<string, string>>({
    qty: "1",
    method: "cash",
  });
  const setA = (k: string, v: string) => setAction((f) => ({ ...f, [k]: v }));

  // Bin form + search + stocktake
  const [binForm, setBinForm] = useState<Record<string, string>>({});
  const [searchQ, setSearchQ] = useState("");
  const [searchRows, setSearchRows] = useState<BinSearchRow[]>([]);
  const [assignBin, setAssignBin] = useState("");
  const [counted, setCounted] = useState<Record<string, string>>({});

  // Import
  const [importKind, setImportKind] = useState<ImportKind>("retailers");
  const [importText, setImportText] = useState("");
  const [batch, setBatch] = useState<ImportBatch | null>(null);
  const [mode, setMode] = useState<"skip" | "update">("skip");

  if (!canUse)
    return (
      <div className="p-4">
        <PageHeader title={t("SIM, spare, bins & import")} />
        <p className="text-sm text-muted-foreground">{t("You do not have access to this page.")}</p>
      </div>
    );

  const branches = centre?.branches ?? [];
  const defaultBranch = branch !== "all" ? branch : (me?.branch_id ?? branches[0]?.id ?? "");

  return (
    <div className="space-y-4 p-4">
      <PageHeader title={t("SIM, spare, bins & import")} />
      <div className="flex flex-wrap items-center gap-2">
        <Select value={branch} onValueChange={setBranch}>
          <SelectTrigger className="w-56">
            <SelectValue placeholder={t("All branches")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("All branches")}</SelectItem>
            {branches.map((b) => (
              <SelectItem key={b.id} value={b.id}>
                {b.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Badge variant="secondary">SIM: {summary.sims}</Badge>
        <Badge variant="secondary">
          {t("Spare units")}: {summary.spareUnits}
        </Badge>
        <Badge variant={summary.lowStock ? "destructive" : "secondary"}>
          {t("Low stock")}: {summary.lowStock}
        </Badge>
        <Badge variant="secondary">
          {t("Unassigned phones")}: {centre?.unassigned.phones ?? 0}
        </Badge>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            downloadCsv(
              (centre?.items ?? []).map((i) => ({
                kind: i.kind,
                name: i.name,
                branch: i.branch_name,
                sim_number: i.sim_number ?? "",
                serial: i.serial_no ?? "",
                qty: i.qty_on_hand,
                status: i.status,
                bin: i.bin_code ?? "",
                sale_price: i.sale_price,
              })),
              "sim-spare-stock.csv",
            )
          }
        >
          <Download className="mr-1 h-4 w-4" /> Excel/CSV
        </Button>
        <RecordExportButtons
          title="SIM and spare stock"
          rows={(centre?.items ?? []).map((i) => ({
            kind: i.kind,
            name: i.name,
            branch: i.branch_name,
            sim_number: i.sim_number ?? "",
            serial: i.serial_no ?? "",
            qty: i.qty_on_hand,
            status: i.status,
            bin: i.bin_code ?? "",
            sale_price: i.sale_price,
          }))}
        />
        <Button variant="outline" size="sm" onClick={() => window.print()}>
          <Printer className="mr-1 h-4 w-4" /> {t("Print")}
        </Button>
      </div>
      {query.error && <p className="text-sm text-destructive">{(query.error as Error).message}</p>}

      <Tabs defaultValue="items">
        <TabsList>
          <TabsTrigger value="items">{t("SIM & spare parts")}</TabsTrigger>
          <TabsTrigger value="bins">{t("Bins / shelves")}</TabsTrigger>
          {canImport && <TabsTrigger value="import">{t("Bulk import")}</TabsTrigger>}
        </TabsList>

        <TabsContent value="items" className="space-y-4">
          <Card className="space-y-3 p-4">
            <h3 className="font-semibold">{t("Purchase / opening stock")}</h3>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Field label={t("Type")}>
                <Select value={kind} onValueChange={setKind}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sim">SIM</SelectItem>
                    <SelectItem value="spare">{t("Spare part")}</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field label={t("Branch")}>
                <Select
                  value={form["branch_id"] ?? defaultBranch}
                  onValueChange={(v) => set("branch_id", v)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label={t("Name")}>
                <Input
                  value={form["name"] ?? ""}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder={kind === "sim" ? "Grameenphone SIM" : "TECNO display"}
                />
              </Field>
              {kind === "sim" ? (
                <>
                  <Field label={t("Operator")}>
                    <Input
                      value={form["operator"] ?? ""}
                      onChange={(e) => set("operator", e.target.value)}
                    />
                  </Field>
                  <Field label={t("SIM number")}>
                    <Input
                      value={form["sim_number"] ?? ""}
                      onChange={(e) => set("sim_number", e.target.value)}
                    />
                  </Field>
                  <Field label={t("Serial")}>
                    <Input
                      value={form["serial_no"] ?? ""}
                      onChange={(e) => set("serial_no", e.target.value)}
                    />
                  </Field>
                  <Field label={t("Commission (if any)")}>
                    <Input
                      inputMode="decimal"
                      value={form["commission_amount"] ?? ""}
                      onChange={(e) => set("commission_amount", e.target.value)}
                    />
                  </Field>
                </>
              ) : (
                <>
                  <Field label="SKU">
                    <Input value={form["sku"] ?? ""} onChange={(e) => set("sku", e.target.value)} />
                  </Field>
                  <Field label={t("Quantity")}>
                    <Input
                      inputMode="numeric"
                      value={form["qty"] ?? "1"}
                      onChange={(e) => set("qty", e.target.value)}
                    />
                  </Field>
                  <Field label={t("Low stock alert at")}>
                    <Input
                      inputMode="numeric"
                      value={form["low_stock_threshold"] ?? "2"}
                      onChange={(e) => set("low_stock_threshold", e.target.value)}
                    />
                  </Field>
                </>
              )}
              <Field label={t("Unit cost")}>
                <Input
                  inputMode="decimal"
                  value={form["unit_cost"] ?? ""}
                  onChange={(e) => set("unit_cost", e.target.value)}
                />
              </Field>
              <Field label={t("Sale price")}>
                <Input
                  inputMode="decimal"
                  value={form["sale_price"] ?? ""}
                  onChange={(e) => set("sale_price", e.target.value)}
                />
              </Field>
              <Field label={t("Payment method")}>
                <Select value={form["method"] ?? "cash"} onValueChange={(v) => set("method", v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {METHODS.map((m) => (
                      <SelectItem key={m} value={m}>
                        {m}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label={t("Reference")}>
                <Input
                  value={form["reference"] ?? ""}
                  onChange={(e) => set("reference", e.target.value)}
                />
              </Field>
              <Field label={t("Bin (optional)")}>
                <Select
                  value={form["bin_id"] ?? "none"}
                  onValueChange={(v) => set("bin_id", v === "none" ? "" : v)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">{t("Unassigned")}</SelectItem>
                    {(centre?.bins ?? [])
                      .filter(
                        (b) => b.branch_id === (form["branch_id"] ?? defaultBranch) && b.active,
                      )
                      .map((b) => (
                        <SelectItem key={b.id} value={b.id}>
                          {b.code} — {b.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
            <div className="flex gap-2">
              <Button
                disabled={mut.isPending}
                onClick={() =>
                  run(() =>
                    simSparePurchase({
                      ...form,
                      kind,
                      branch_id: form["branch_id"] ?? defaultBranch,
                      qty: kind === "sim" ? 1 : Number(form["qty"] || 1),
                      bin_id: form["bin_id"] || undefined,
                    }),
                  )
                }
              >
                {t("Record purchase")}
              </Button>
              <Button
                variant="outline"
                disabled={mut.isPending}
                onClick={() =>
                  run(() =>
                    simSparePurchase({
                      ...form,
                      kind,
                      opening: true,
                      branch_id: form["branch_id"] ?? defaultBranch,
                      qty: kind === "sim" ? 1 : Number(form["qty"] || 1),
                      bin_id: form["bin_id"] || undefined,
                    }),
                  )
                }
              >
                {t("Opening stock (no payment)")}
              </Button>
            </div>
          </Card>

          <Card className="overflow-x-auto p-4">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="p-2">{t("Item")}</th>
                  <th className="p-2">{t("Branch")}</th>
                  <th className="p-2">{t("Qty")}</th>
                  <th className="p-2">{t("Status")}</th>
                  <th className="p-2">{t("Bin")}</th>
                  {centre?.can_cost && <th className="p-2">{t("Cost")}</th>}
                  <th className="p-2">{t("Sale price")}</th>
                  <th className="p-2" />
                </tr>
              </thead>
              <tbody>
                {(centre?.items ?? []).map((i) => (
                  <tr key={i.id} className="border-t">
                    <td className="p-2">
                      <span className="font-medium">{i.name}</span>
                      <span className="block text-xs text-muted-foreground">
                        {i.kind === "sim"
                          ? `${i.operator ?? ""} ${i.sim_number ?? ""} ${i.serial_no ?? ""} · ${i.activation_status}`
                          : (i.sku ?? "")}
                      </span>
                      {i.low_stock && <Badge variant="destructive">{t("Low stock")}</Badge>}
                    </td>
                    <td className="p-2">{i.branch_name}</td>
                    <td className="p-2">
                      {i.qty_on_hand}
                      {i.qty_damaged > 0 && ` (${i.qty_damaged} ${t("damaged")})`}
                    </td>
                    <td className="p-2">{i.status}</td>
                    <td className="p-2">{i.bin_code ?? t("Unassigned")}</td>
                    {centre?.can_cost && <td className="p-2">{taka(i.unit_cost)}</td>}
                    <td className="p-2">{taka(i.sale_price)}</td>
                    <td className="p-2">
                      <Button size="sm" variant="outline" onClick={() => setSelected(i)}>
                        {t("Sell / move")}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          {selected && (
            <Card className="space-y-3 p-4">
              <h3 className="font-semibold">
                {selected.name} — {selected.branch_name} ({selected.qty_on_hand})
              </h3>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <Field label={t("Quantity")}>
                  <Input
                    inputMode="numeric"
                    value={action["qty"] ?? "1"}
                    onChange={(e) => setA("qty", e.target.value)}
                  />
                </Field>
                <Field label={t("Sale price")}>
                  <Input
                    inputMode="decimal"
                    placeholder={String(selected.sale_price)}
                    value={action["sale_price"] ?? ""}
                    onChange={(e) => setA("sale_price", e.target.value)}
                  />
                </Field>
                <Field label={t("Payment method")}>
                  <Select
                    value={action["method"] ?? "cash"}
                    onValueChange={(v) => setA("method", v)}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {METHODS.map((m) => (
                        <SelectItem key={m} value={m}>
                          {m}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label={t("Customer")}>
                  <Input
                    value={action["customer_name"] ?? ""}
                    onChange={(e) => setA("customer_name", e.target.value)}
                  />
                </Field>
                <Field label={t("Transfer to branch")}>
                  <Select
                    value={action["to_branch_id"] ?? ""}
                    onValueChange={(v) => setA("to_branch_id", v)}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder={t("Choose")} />
                    </SelectTrigger>
                    <SelectContent>
                      {branches
                        .filter((b) => b.id !== selected.branch_id)
                        .map((b) => (
                          <SelectItem key={b.id} value={b.id}>
                            {b.name}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label={t("Reason (adjust/damage)")}>
                  <Input
                    value={action["reason"] ?? ""}
                    onChange={(e) => setA("reason", e.target.value)}
                  />
                </Field>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={mut.isPending}
                  onClick={() =>
                    run(() =>
                      simSpareSale({
                        item_id: selected.id,
                        qty: Number(action["qty"] || 1),
                        sale_price: action["sale_price"] || undefined,
                        method: action["method"],
                        customer_name: action["customer_name"],
                        activate: selected.kind === "sim",
                        commission_received:
                          selected.kind === "sim" && selected.commission_amount > 0,
                      }),
                    )
                  }
                >
                  {t("Sell")}
                </Button>
                <Button
                  variant="outline"
                  disabled={mut.isPending || !action["to_branch_id"]}
                  onClick={() =>
                    run(() =>
                      simSpareTransfer({
                        item_id: selected.id,
                        to_branch_id: action["to_branch_id"],
                        qty: Number(action["qty"] || 1),
                      }),
                    )
                  }
                >
                  {t("Transfer")}
                </Button>
                <Button
                  variant="outline"
                  disabled={mut.isPending}
                  onClick={() =>
                    run(() =>
                      simSpareAdjust({
                        item_id: selected.id,
                        kind: "damage",
                        qty: Number(action["qty"] || 1),
                        reason: action["reason"] || "Damaged",
                      }),
                    )
                  }
                >
                  {t("Mark damaged")}
                </Button>
                <Button
                  variant="outline"
                  disabled={mut.isPending}
                  onClick={() =>
                    run(() =>
                      simSpareAdjust({
                        item_id: selected.id,
                        kind: "adjust_out",
                        qty: Number(action["qty"] || 1),
                        reason: action["reason"] || "Stock adjustment",
                      }),
                    )
                  }
                >
                  {t("Adjust out")}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {t(
                  "Returns: use the sale movement below. SIM commission is booked as income only when received at sale.",
                )}
              </p>
            </Card>
          )}

          <Card className="overflow-x-auto p-4">
            <h3 className="mb-2 font-semibold">{t("Recent movements")}</h3>
            <table className="w-full text-sm">
              <tbody>
                {(centre?.movements ?? []).slice(0, 50).map((m) => (
                  <tr key={String(m.id)} className="border-t">
                    <td className="p-2">{String(m.moved_on ?? "")}</td>
                    <td className="p-2">{String(m.item_name ?? "")}</td>
                    <td className="p-2">{String(m.movement_type)}</td>
                    <td className="p-2">{String(m.qty_delta)}</td>
                    <td className="p-2">{String(m.method ?? "")}</td>
                    <td className="p-2">
                      {m.movement_type === "sale" && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={mut.isPending}
                          onClick={() =>
                            run(() =>
                              simSpareReturn({
                                movement_id: String(m.id),
                                reason: "Customer return",
                              }),
                            )
                          }
                        >
                          {t("Return")}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </TabsContent>

        <TabsContent value="bins" className="space-y-4">
          <Card className="space-y-3 p-4">
            <h3 className="font-semibold">{t("New bin / shelf")}</h3>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Field label={t("Branch")}>
                <Select
                  value={binForm["branch_id"] ?? defaultBranch}
                  onValueChange={(v) => setBinForm((f) => ({ ...f, branch_id: v }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label={t("Code")}>
                <Input
                  value={binForm["code"] ?? ""}
                  onChange={(e) => setBinForm((f) => ({ ...f, code: e.target.value }))}
                  placeholder="A1"
                />
              </Field>
              <Field label={t("Name")}>
                <Input
                  value={binForm["name"] ?? ""}
                  onChange={(e) => setBinForm((f) => ({ ...f, name: e.target.value }))}
                  placeholder="Shelf A1"
                />
              </Field>
              <Field label={t("Zone")}>
                <Input
                  value={binForm["zone"] ?? ""}
                  onChange={(e) => setBinForm((f) => ({ ...f, zone: e.target.value }))}
                />
              </Field>
            </div>
            <Button
              disabled={mut.isPending}
              onClick={() =>
                run(() =>
                  upsertStockBin({
                    ...binForm,
                    branch_id: binForm["branch_id"] ?? defaultBranch,
                  }),
                )
              }
            >
              {t("Save bin")}
            </Button>
            <p className="text-xs text-muted-foreground">
              {t("Existing stock without a bin stays Unassigned — nothing is moved automatically.")}{" "}
              {t("Unassigned")}: {centre?.unassigned.phones ?? 0} {t("phones")},{" "}
              {centre?.unassigned.accessory_products ?? 0} {t("accessory products")},{" "}
              {centre?.unassigned.sim_spare ?? 0} SIM/spare
            </p>
          </Card>

          <Card className="overflow-x-auto p-4">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="p-2">{t("Code")}</th>
                  <th className="p-2">{t("Name")}</th>
                  <th className="p-2">{t("Branch")}</th>
                  <th className="p-2">{t("Assigned")}</th>
                </tr>
              </thead>
              <tbody>
                {(centre?.bins ?? []).map((b) => (
                  <tr key={b.id} className="border-t">
                    <td className="p-2 font-medium">{b.code}</td>
                    <td className="p-2">
                      {b.name} {b.zone ? `· ${b.zone}` : ""}
                    </td>
                    <td className="p-2">{b.branch_name}</td>
                    <td className="p-2">
                      {b.assigned_count} ({b.assigned_qty})
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <Card className="space-y-3 p-4">
            <h3 className="font-semibold">{t("Search / scan IMEI, SIM number, serial or name")}</h3>
            <div className="flex gap-2">
              <Input
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                placeholder="IMEI / SIM / model"
              />
              <Button
                onClick={async () => {
                  try {
                    setSearchRows(await searchStockBin(searchQ));
                  } catch (e) {
                    toast.error((e as Error).message);
                  }
                }}
              >
                <Search className="mr-1 h-4 w-4" /> {t("Search")}
              </Button>
              <Select value={assignBin} onValueChange={setAssignBin}>
                <SelectTrigger className="w-52">
                  <SelectValue placeholder={t("Move to bin")} />
                </SelectTrigger>
                <SelectContent>
                  {(centre?.bins ?? [])
                    .filter((b) => b.active)
                    .map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.branch_name} · {b.code}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <table className="w-full text-sm">
              <tbody>
                {searchRows.map((r, idx) => (
                  <tr key={idx} className="border-t">
                    <td className="p-2">{String(r.label ?? "")}</td>
                    <td className="p-2">{String(r.branch_name ?? "")}</td>
                    <td className="p-2">{String(r.status ?? "")}</td>
                    <td className="p-2">{r.bin_code ? String(r.bin_code) : t("Unassigned")}</td>
                    <td className="p-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!assignBin || mut.isPending}
                        onClick={() =>
                          run(() =>
                            assignStockBin({
                              entity_type: String(r.entity_type),
                              entity_id: String(r.entity_id),
                              branch_id: String(r.branch_id),
                              bin_id: assignBin,
                              qty: Number(r.qty ?? 1),
                              label: String(r.label ?? ""),
                            }),
                          )
                        }
                      >
                        {t("Assign")}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <Card className="space-y-3 p-4">
            <h3 className="font-semibold">{t("Stocktake by bin")}</h3>
            <p className="text-xs text-muted-foreground">
              {t(
                "Enter counted quantity for assigned spare/accessory lines, then apply. Phone and SIM variance is recorded for audit only.",
              )}
            </p>
            <table className="w-full text-sm">
              <tbody>
                {(centre?.assignments ?? []).slice(0, 100).map((a) => (
                  <tr key={String(a.id)} className="border-t">
                    <td className="p-2">{String(a.bin_code ?? "")}</td>
                    <td className="p-2">
                      {String(a.label ?? a.entity_type)} ({String(a.branch_name ?? "")})
                    </td>
                    <td className="p-2">
                      {t("Expected")}: {String(a.qty)}
                    </td>
                    <td className="p-2">
                      <Input
                        className="w-24"
                        inputMode="numeric"
                        placeholder={String(a.qty)}
                        value={counted[String(a.id)] ?? ""}
                        onChange={(e) =>
                          setCounted((c) => ({ ...c, [String(a.id)]: e.target.value }))
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Button
              disabled={mut.isPending}
              onClick={() => {
                const lines = (centre?.assignments ?? [])
                  .filter(
                    (a) => counted[String(a.id)] !== undefined && counted[String(a.id)] !== "",
                  )
                  .map((a) => ({
                    entity_type: String(a.entity_type),
                    entity_id: String(a.entity_id),
                    label: String(a.label ?? ""),
                    expected_qty: Number(a.qty),
                    counted_qty: Number(counted[String(a.id)]),
                    branch_id: String(a.branch_id),
                  }));
                if (!lines.length) {
                  toast.error(t("Enter at least one counted quantity"));
                  return;
                }
                run(() =>
                  runStocktake({
                    branch_id: lines[0]!.branch_id,
                    apply: true,
                    note: "Bin stocktake",
                    lines,
                  }),
                );
              }}
            >
              {t("Apply stocktake")}
            </Button>
          </Card>
        </TabsContent>

        {canImport && (
          <TabsContent value="import" className="space-y-4">
            <Card className="space-y-3 p-4">
              <h3 className="font-semibold">{t("Bulk import with preview")}</h3>
              <div className="flex flex-wrap gap-2">
                <Select
                  value={importKind}
                  onValueChange={(v) => {
                    setImportKind(v as ImportKind);
                    setBatch(null);
                  }}
                >
                  <SelectTrigger className="w-56">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {IMPORT_KINDS.map((k) => (
                      <SelectItem key={k} value={k}>
                        {t(IMPORT_TEMPLATES[k].label)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  variant="outline"
                  onClick={() =>
                    downloadCsv(
                      [IMPORT_TEMPLATES[importKind].example],
                      `${importKind}-template.csv`,
                    )
                  }
                >
                  <Download className="mr-1 h-4 w-4" /> {t("Download template")}
                </Button>
                <label className="inline-flex cursor-pointer items-center rounded-md border px-3 py-2 text-sm">
                  {t("Upload CSV")}
                  <input
                    type="file"
                    accept=".csv,.tsv,.txt"
                    className="hidden"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (f) setImportText(await f.text());
                    }}
                  />
                </label>
              </div>
              <p className="text-xs text-muted-foreground">
                {t("Columns")}: {IMPORT_TEMPLATES[importKind].headers.join(", ")}.{" "}
                {t(
                  "Preview validates every row first — nothing is saved until you apply. Imported retailers still need approval.",
                )}
              </p>
              <textarea
                className="min-h-40 w-full rounded-md border bg-background p-3 font-mono text-xs"
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={`${IMPORT_TEMPLATES[importKind].headers.join(",")}\n...`}
              />
              <Button
                disabled={mut.isPending}
                onClick={async () => {
                  const parsed = parseImportText(importText, importKind);
                  if (parsed.error) {
                    toast.error(parsed.error);
                    return;
                  }
                  try {
                    setBatch(await importPreview(importKind, parsed.rows));
                    invalidate();
                  } catch (e) {
                    toast.error((e as Error).message);
                  }
                }}
              >
                {t("Preview & validate")}
              </Button>
            </Card>

            {batch && (
              <Card className="space-y-3 overflow-x-auto p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge>
                    {batch.kind} · {batch.status}
                  </Badge>
                  <Badge variant="secondary">
                    {t("Valid")}: {batch.valid_rows}
                  </Badge>
                  <Badge variant="secondary">
                    {t("Duplicates")}: {batch.duplicate_rows}
                  </Badge>
                  <Badge variant={batch.error_rows ? "destructive" : "secondary"}>
                    {t("Errors")}: {batch.error_rows}
                  </Badge>
                  <Select value={mode} onValueChange={(v) => setMode(v as "skip" | "update")}>
                    <SelectTrigger className="w-52">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="skip">{t("Skip duplicates")}</SelectItem>
                      <SelectItem value="update">{t("Update duplicates")}</SelectItem>
                    </SelectContent>
                  </Select>
                  {batch.status === "preview" && (
                    <Button
                      disabled={mut.isPending}
                      onClick={async () => {
                        try {
                          setBatch(await importApply(batch.id, mode));
                          invalidate();
                          toast.success(t("Import applied"));
                        } catch (e) {
                          toast.error((e as Error).message);
                        }
                      }}
                    >
                      {t("Apply import")}
                    </Button>
                  )}
                  {(batch.status === "applied" || batch.status === "partial") && (
                    <Button
                      variant="destructive"
                      disabled={mut.isPending}
                      onClick={async () => {
                        try {
                          const r = await importRollback(batch.id);
                          toast.success(
                            `${t("Rolled back")}: ${r.rolled_back}, ${t("blocked")}: ${r.blocked}`,
                          );
                          setBatch({ ...batch, status: "rolled_back" });
                          invalidate();
                        } catch (e) {
                          toast.error((e as Error).message);
                        }
                      }}
                    >
                      {t("Roll back batch")}
                    </Button>
                  )}
                </div>
                <table className="w-full text-sm">
                  <tbody>
                    {batch.rows.map((r) => (
                      <tr key={r.row_no} className="border-t">
                        <td className="p-2">{r.row_no}</td>
                        <td className="p-2">
                          <Badge variant={r.status === "error" ? "destructive" : "secondary"}>
                            {r.status}
                          </Badge>
                        </td>
                        <td className="p-2 font-mono text-xs">
                          {Object.values(r.raw).filter(Boolean).join(" · ")}
                        </td>
                        <td className="p-2 text-destructive">{r.error ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            )}

            <Card className="overflow-x-auto p-4">
              <h3 className="mb-2 font-semibold">{t("Recent import batches")}</h3>
              <table className="w-full text-sm">
                <tbody>
                  {(centre?.import_batches ?? []).map((b) => (
                    <tr key={String(b.id)} className="border-t">
                      <td className="p-2">{String(b.kind)}</td>
                      <td className="p-2">{String(b.status)}</td>
                      <td className="p-2">
                        {String(b.applied_rows)}/{String(b.total_rows)}
                      </td>
                      <td className="p-2">
                        {(b.status === "applied" || b.status === "partial") && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={mut.isPending}
                            onClick={() => run(() => importRollback(String(b.id)))}
                          >
                            {t("Roll back")}
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
