import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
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
import { downloadCsv } from "@/lib/csv";
import { productLabel, taka, useBranches, useMe, useProducts } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { methodLabel } from "@/lib/payment-methods";
import { supabase } from "@/integrations/supabase/client";
import {
  ACCRUAL_STATUSES,
  CASHBACK_METHODS,
  EXPECTED_DAYS_OPTIONS,
  SR_ROUTES,
  POLICY_BENEFICIARIES,
  POLICY_FUNDERS,
  POLICY_SALE_TYPES,
  POLICY_TYPES,
  SETTLEMENT_METHODS,
  approveIncomeRecognition,
  canUsePolicyCentre,
  cancelPolicy,
  createPolicyClaim,
  fetchPolicyCentre,
  isPolicyAdmin,
  isSuperAdmin,
  maskAccountNumber,
  parseSlabText,
  profitWithPolicy,
  recordCashbackGiven,
  recordManualPolicyAccrual,
  recordPolicyAccrualsForSale,
  reclaimRejectedAccrual,
  recordPolicyBankReceipt,
  releasePolicyClaimRemainder,
  rejectOrWriteoffAccrual,
  reversePolicyAccrualsForSale,
  setAccrualProof,
  setPolicyActive,
  setPolicyClaimProof,
  setPolicyClaimStatus,
  settlePolicyAccrual,
  slabToText,
  statementRows,
  upsertBrandBankAccount,
  upsertPolicy,
  type PolicyAccrual,
  type PolicyClaim,
  type BrandBankAccount,
  type PolicyCentre,
  type PolicyMaster,
} from "@/lib/policy-incentive";
import { downloadXlsx } from "@/lib/xlsx";
import {
  deleteManualPolicyAccrual,
  deletePolicyClaim,
  isEditableManualAccrual,
  updateManualPolicyAccrual,
} from "@/lib/crud-integration-0105";

// Policy / Incentive / Offer / Cashback centre (0102).
// Admins (Super Admin + Dealer House Admin) manage everything;
// branch managers view/apply own-branch offers and accruals
// read-only; SRs see only their own accruals. The 0102 RPCs/RLS
// enforce the same bounds server-side.
export const Route = createFileRoute("/_authenticated/policy-incentive")({
  head: () => ({ meta: [{ title: "Policy & Incentive — Dealer ERP" }] }),
  component: PolicyIncentivePage,
});

const TABS = [
  "Overview",
  "Policies",
  "Accruals",
  "Cashback",
  "Claims",
  "Settlements",
  "Statements",
  "Profit",
] as const;
type Tab = (typeof TABS)[number];

const label = (v: string) =>
  v.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

function PolicyIncentivePage() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const [branch, setBranch] = useState("all");
  const [tab, setTab] = useState<Tab>("Overview");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const allowed = !!me && canUsePolicyCentre(me.roles);
  const admin = !!me && isPolicyAdmin(me.roles);
  const superAdmin = !!me && isSuperAdmin(me.roles);
  const isSrOnly =
    !!me && me.roles.includes("sr") && !admin &&
    !me.roles.includes("branch_manager");

  const { data, isLoading, error } = useQuery({
    queryKey: ["policy-centre", branch, from, to],
    enabled: allowed,
    queryFn: () =>
      fetchPolicyCentre(branch === "all" ? null : branch, from || null, to || null),
  });

  function refresh() {
    qc.invalidateQueries({ queryKey: ["policy-centre"] });
  }

  if (me && !allowed) {
    return (
      <Card className="mx-auto mt-16 max-w-md p-8 text-center">
        <h2 className="text-xl font-semibold">{t("Policy & Incentive")}</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t(
            "Policy & Incentive is for Super Admin, Dealer House Admin, branch managers (own branch) and SRs (own accruals) only.",
          )}
        </p>
      </Card>
    );
  }

  const tabs = TABS.filter((x) => {
    if (isSrOnly) return x === "Overview" || x === "Accruals" || x === "Statements";
    if (!admin && (x === "Claims" || x === "Profit")) return false;
    return true;
  });

  return (
    <div>
      <PageHeader title={t("Policy & Incentive")}>
        {!isSrOnly && (
          <BranchPicker value={branch} onChange={setBranch} allowAll={admin} />
        )}
        <Button variant="outline" onClick={() => window.print()}>
          {t("Print")}
        </Button>
      </PageHeader>

      <div className="print:hidden mb-4 flex flex-wrap gap-1">
        {tabs.map((x) => (
          <button
            key={x}
            onClick={() => setTab(x)}
            aria-pressed={tab === x}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${
              tab === x
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground"
            }`}
          >
            {t(x)}
          </button>
        ))}
      </div>

      {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {error && (
        <p className="text-sm text-destructive">
          {(error as Error).message}
        </p>
      )}
      {data && tab === "Overview" && (
        <Overview data={data} admin={admin} t={t} />
      )}
      {data && tab === "Policies" && (
        <Policies data={data} admin={admin} refresh={refresh} t={t} />
      )}
      {data && tab === "Accruals" && (
        <Accruals data={data} admin={admin} superAdmin={superAdmin} refresh={refresh} t={t} />
      )}
      {data && tab === "Cashback" && (
        <Cashback data={data} admin={admin} refresh={refresh} t={t} />
      )}
      {data && tab === "Claims" && admin && (
        <Claims data={data} superAdmin={superAdmin} refresh={refresh} t={t} />
      )}
      {data && tab === "Settlements" && (
        <Settlements data={data} t={t} />
      )}
      {data && tab === "Statements" && <Statements data={data} t={t} />}
      {data && tab === "Profit" && admin && (
        <Profit
          data={data}
          from={from}
          to={to}
          setFrom={setFrom}
          setTo={setTo}
          t={t}
        />
      )}
    </div>
  );
}

type T = (s: string) => string;

function Stat({ title, value, hint }: { title: string; value: string; hint?: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-muted-foreground">{title}</div>
      <div className="mt-1 text-xl font-semibold tabular">{value}</div>
      {hint && <div className="mt-1 text-xs text-muted-foreground">{hint}</div>}
    </Card>
  );
}

function Overview({ data, admin, t }: { data: PolicyCentre; admin: boolean; t: T }) {
  const s = data.summary;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat title={t("Brand receivable")} value={taka(s.brand_receivable)} hint={`${s.pending_count} open`} />
        <Stat title={t("Cashback outstanding")} value={taka(s.cashback_outstanding)} />
        <Stat
          title={t("SR / salesman payable")}
          value={taka(s.sr_payable)}
          hint={
            s.sr_payable_unfunded > 0
              ? `+ ${taka(s.sr_payable_unfunded)} waiting for brand money`
              : "Brand money received, ready to pay"
          }
        />
        <Stat title={t("Retailer payable")} value={taka(s.retailer_payable)} />
        {admin && (
          <Stat title={t("Received this month")} value={taka(s.received_this_month)} />
        )}
        {admin && (
          <Stat
            title={t("Overdue claims")}
            value={`${s.overdue_claims} · ${taka(s.overdue_claim_amount)}`}
            hint="Brand payment past expected date"
          />
        )}
        {admin && (
          <Stat
            title={t("Income recognised")}
            value={taka(s.income_recognized)}
            hint="Bank money arrived + Super Admin approved"
          />
        )}
        {admin && (
          <Stat
            title={t("Income pending approval")}
            value={taka(s.income_pending_approval)}
            hint="Received, not yet recognised as income"
          />
        )}
        <Stat
          title="SR direct from brand (pending)"
          value={taka(s.sr_direct_pending)}
          hint="Brand pays SR directly — not dealer cash"
        />
        {s.flagged_count > 0 && (
          <Stat
            title="Flagged accruals"
            value={String(s.flagged_count)}
            hint="Policy cancelled — write off or chase"
          />
        )}
        <Stat title={t("Written off")} value={taka(s.written_off_total)} />
        <Stat title={t("Rejected")} value={taka(s.rejected_total)} />
      </div>
      <Card className="p-4">
        <h3 className="mb-3 font-semibold">{t("Ageing (brand receivable)")}</h3>
        <div className="grid gap-3 sm:grid-cols-4">
          <Stat title="0–30 days" value={taka(s.ageing.d0_30)} />
          <Stat title="31–60 days" value={taka(s.ageing.d31_60)} />
          <Stat title="61–90 days" value={taka(s.ageing.d61_90)} />
          <Stat title="90+ days" value={taka(s.ageing.d90_plus)} />
        </div>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-4">
          <h3 className="mb-2 font-semibold">By brand</h3>
          {s.by_brand.length === 0 && (
            <p className="text-sm text-muted-foreground">No open brand receivable.</p>
          )}
          {s.by_brand.map((b) => (
            <div key={b.brand} className="flex justify-between border-b py-2 text-sm last:border-0">
              <span>{b.brand} · {b.accruals}</span>
              <span className="font-medium tabular">{taka(b.receivable)}</span>
            </div>
          ))}
        </Card>
        <Card className="p-4">
          <h3 className="mb-2 font-semibold">By {t("Beneficiary").toLowerCase()}</h3>
          {s.by_beneficiary.map((b) => (
            <div key={b.beneficiary} className="flex justify-between border-b py-2 text-sm last:border-0">
              <span>{label(b.beneficiary)} · {b.accruals}</span>
              <span className="font-medium tabular">{taka(b.open_amount)}</span>
            </div>
          ))}
        </Card>
      </div>
      {data.policies.some(
        (p) =>
          p.active &&
          ((p.ends_on && p.ends_on >= data.today) ||
            (p.claim_deadline && p.claim_deadline <= data.today) ||
            p.cancelled_at),
      ) && (
        <Card className="border-warning/50 bg-warning/10 p-4">
          <h3 className="mb-2 font-semibold">Expiry warnings</h3>
          {data.policies
            .filter(
              (p) =>
                p.active &&
                p.ends_on &&
                p.ends_on >= data.today &&
                (Date.parse(p.ends_on) - Date.parse(data.today)) /
                  86_400_000 <=
                  7,
            )
            .map((p) => (
              <div key={`end-${p.id}`} className="py-1 text-sm">
                {p.brand} · {p.name} ends {p.ends_on}
              </div>
            ))}
          {data.policies
            .filter(
              (p) => p.active && p.claim_deadline && p.claim_deadline < data.today,
            )
            .map((p) => (
              <div key={`dl-${p.id}`} className="py-1 text-sm text-destructive">
                {p.brand} · {p.name} claim deadline passed {p.claim_deadline}
              </div>
            ))}
        </Card>
      )}
      {data.policies.some(
        (p) => p.active && p.claim_deadline && p.claim_deadline >= data.today,
      ) && (
        <Card className="p-4">
          <h3 className="mb-2 font-semibold">Claim deadlines</h3>
          {data.policies
            .filter((p) => p.active && p.claim_deadline)
            .sort((a, b) => (a.claim_deadline ?? "").localeCompare(b.claim_deadline ?? ""))
            .map((p) => (
              <div key={p.id} className="flex justify-between border-b py-2 text-sm last:border-0">
                <span>{p.brand} · {p.name}</span>
                <span className={p.claim_deadline! < data.today ? "font-medium text-destructive" : ""}>
                  {p.claim_deadline}
                </span>
              </div>
            ))}
        </Card>
      )}
    </div>
  );
}

function Field({
  label: text,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <Label className="text-xs">{text}</Label>
      {children}
    </div>
  );
}

function SimpleSelect({
  value,
  onChange,
  options,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  placeholder?: string;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

type PolicyForm = {
  id: string | null;
  name: string;
  brand: string;
  productId: string;
  model: string;
  branchId: string;
  startsOn: string;
  endsOn: string;
  policyType: string;
  beneficiary: string;
  funder: string;
  fixedAmount: string;
  percent: string;
  slabText: string;
  minQty: string;
  stacking: boolean;
  active: boolean;
  claimDeadline: string;
  saleTypes: string;
  note: string;
  expectedDays: string;
  srRoute: string;
};

const emptyPolicyForm: PolicyForm = {
  id: null,
  name: "",
  brand: "",
  productId: "",
  model: "",
  branchId: "",
  startsOn: "",
  endsOn: "",
  policyType: "per_imei",
  beneficiary: "dealer_house",
  funder: "brand",
  fixedAmount: "0",
  percent: "0",
  slabText: "",
  minQty: "1",
  stacking: true,
  active: true,
  claimDeadline: "",
  saleTypes: "all",
  note: "",
  expectedDays: "30",
  srRoute: "via_dealer_house",
};

function Policies({
  data,
  admin,
  refresh,
  t,
}: {
  data: PolicyCentre;
  admin: boolean;
  refresh: () => void;
  t: T;
}) {
  const { data: branches = [] } = useBranches();
  const { data: products = [] } = useProducts();
  const [form, setForm] = useState<PolicyForm | null>(null);
  const brands = useMemo(
    () => [...new Set(products.map((p) => p.brand))].sort(),
    [products],
  );

  const save = useMutation({
    mutationFn: async (f: PolicyForm) => {
      const slab = f.policyType === "slab" ? parseSlabText(f.slabText) : null;
      if (f.policyType === "slab" && !slab)
        throw new Error(
          "Slab tiers: one per line — min qty, fixed, percent, bonus",
        );
      return upsertPolicy({
        id: f.id,
        name: f.name,
        brand: f.brand,
        productId: f.productId || null,
        model: f.model,
        branchId: f.branchId || null,
        startsOn: f.startsOn,
        endsOn: f.endsOn,
        policyType: f.policyType,
        beneficiary: f.beneficiary,
        funder: f.funder,
        fixedAmount: Number(f.fixedAmount) || 0,
        percent: Number(f.percent) || 0,
        slab,
        minQty: Number(f.minQty) || 1,
        stacking: f.stacking,
        active: f.active,
        claimDeadline: f.claimDeadline,
        saleTypes: [f.saleTypes],
        note: f.note,
        expectedDays: Number(f.expectedDays) || 30,
        srRoute: f.srRoute,
      });
    },
    onSuccess: () => {
      toast.success(t("Policy saved"));
      setForm(null);
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const cancel = useMutation({
    mutationFn: (p: PolicyMaster) =>
      cancelPolicy(
        p.id,
        window.prompt(
          "Brand cancelled this policy — reason? Open accruals will be flagged.",
        ) ?? "",
      ),
    onSuccess: (n) => {
      toast.success(`Policy cancelled · ${n} accrual(s) flagged`);
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const toggle = useMutation({
    mutationFn: (p: PolicyMaster) => setPolicyActive(p.id, !p.active),
    onSuccess: refresh,
    onError: (e) => toast.error((e as Error).message),
  });

  function edit(p: PolicyMaster) {
    setForm({
      id: p.id,
      name: p.name,
      brand: p.brand,
      productId: p.product_id ?? "",
      model: p.model ?? "",
      branchId: p.branch_id ?? "",
      startsOn: p.starts_on ?? "",
      endsOn: p.ends_on ?? "",
      policyType: p.policy_type,
      beneficiary: p.beneficiary,
      funder: p.funder,
      fixedAmount: String(p.fixed_amount),
      percent: String(p.percent),
      slabText: slabToText(p.slab),
      minQty: String(p.min_qty),
      stacking: p.stacking,
      active: p.active,
      claimDeadline: p.claim_deadline ?? "",
      saleTypes: p.sale_types[0] ?? "all",
      note: p.note ?? "",
      expectedDays: String(p.expected_days ?? 30),
      srRoute: p.sr_route ?? "via_dealer_house",
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">
          {admin ? t("Policies") : t("Active offers")}
        </h3>
        {admin && (
          <Button onClick={() => setForm({ ...emptyPolicyForm })}>
            {t("New policy")}
          </Button>
        )}
      </div>
      <Card className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Policy</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>{t("Beneficiary")}</TableHead>
              <TableHead>{t("Funder")}</TableHead>
              <TableHead className="text-right">Fixed</TableHead>
              <TableHead className="text-right">%</TableHead>
              <TableHead>Period</TableHead>
              <TableHead>Stacking</TableHead>
              <TableHead>Status</TableHead>
              {admin && <TableHead className="print:hidden" />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.policies.map((p) => (
              <TableRow key={p.id}>
                <TableCell>
                  <div className="font-medium">{p.name}</div>
                  <div className="text-xs text-muted-foreground">
                    {p.brand}
                    {p.model ? ` · ${p.model}` : ""}
                    {p.product_model ? ` · ${p.product_brand} ${p.product_model}` : ""}
                    {p.branch_name ? ` · ${p.branch_name}` : " · All branches"}
                    {p.min_qty > 1 ? ` · min ${p.min_qty}` : ""}
                    {` · pays in ~${p.expected_days ?? 30} days`}
                    {(p.beneficiary === "sr" || p.beneficiary === "salesman")
                      ? p.sr_route === "direct_brand"
                        ? " · brand pays SR directly"
                        : " · via dealer house"
                      : ""}
                    {p.cancelled_at
                      ? ` · CANCELLED: ${p.cancellation_reason ?? ""}`
                      : ""}
                  </div>
                </TableCell>
                <TableCell>{label(p.policy_type)}</TableCell>
                <TableCell>{label(p.beneficiary)}</TableCell>
                <TableCell>{label(p.funder)}</TableCell>
                <TableCell className="text-right tabular">
                  {p.policy_type === "slab" ? "slab" : taka(p.fixed_amount)}
                </TableCell>
                <TableCell className="text-right tabular">{p.percent}%</TableCell>
                <TableCell className="text-xs">
                  {p.starts_on ?? "—"} → {p.ends_on ?? "—"}
                  {p.claim_deadline && (
                    <div>claim by {p.claim_deadline}</div>
                  )}
                </TableCell>
                <TableCell>{p.stacking ? "Yes" : "Best one"}</TableCell>
                <TableCell>
                  <Badge variant={p.active ? "default" : "secondary"}>
                    {p.active ? "Active" : "Off"}
                  </Badge>
                </TableCell>
                {admin && (
                  <TableCell className="print:hidden">
                    <div className="flex gap-1">
                      <Button size="sm" variant="outline" onClick={() => edit(p)}>
                        Edit
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => toggle.mutate(p)}
                      >
                        {p.active ? "Deactivate" : "Activate"}
                      </Button>
                      {!p.cancelled_at && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => cancel.mutate(p)}
                        >
                          Brand cancelled
                        </Button>
                      )}
                    </div>
                  </TableCell>
                )}
              </TableRow>
            ))}
            {data.policies.length === 0 && (
              <TableRow>
                <TableCell colSpan={10} className="text-center text-muted-foreground">
                  No policies yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      <Dialog open={!!form} onOpenChange={(o) => !o && setForm(null)}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {form?.id ? t("Edit policy") : t("New policy")}
            </DialogTitle>
            <DialogDescription>
              Amount = fixed + percent of item price (both may apply).
              Non-stacking policies compete — only the best one applies
              per beneficiary.
            </DialogDescription>
          </DialogHeader>
          {form && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Name">
                <Input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. Samsung A55 IMEI commission"
                />
              </Field>
              <Field label="Brand">
                <Input
                  value={form.brand}
                  onChange={(e) => setForm({ ...form, brand: e.target.value })}
                  list="policy-brands"
                  placeholder="Brand"
                />
                <datalist id="policy-brands">
                  {brands.map((b) => (
                    <option key={b} value={b} />
                  ))}
                </datalist>
              </Field>
              <Field label="Model (optional, blank = all models)">
                <Input
                  value={form.model}
                  onChange={(e) => setForm({ ...form, model: e.target.value })}
                />
              </Field>
              <Field label="Product (optional)">
                <SimpleSelect
                  value={form.productId || "none"}
                  onChange={(v) =>
                    setForm({ ...form, productId: v === "none" ? "" : v })
                  }
                  options={[
                    { value: "none", label: "Any product" },
                    ...products
                      .filter(
                        (p) =>
                          !form.brand ||
                          p.brand.toLowerCase() === form.brand.toLowerCase(),
                      )
                      .slice(0, 300)
                      .map((p) => ({ value: p.id, label: productLabel(p) })),
                  ]}
                />
              </Field>
              <Field label="Branch (blank = all branches)">
                <SimpleSelect
                  value={form.branchId || "none"}
                  onChange={(v) =>
                    setForm({ ...form, branchId: v === "none" ? "" : v })
                  }
                  options={[
                    { value: "none", label: "All branches" },
                    ...branches.map((b) => ({ value: b.id, label: b.name })),
                  ]}
                />
              </Field>
              <Field label="Type">
                <SimpleSelect
                  value={form.policyType}
                  onChange={(v) => setForm({ ...form, policyType: v })}
                  options={POLICY_TYPES.map((x) => ({
                    value: x,
                    label: label(x),
                  }))}
                />
              </Field>
              <Field label={t("Beneficiary")}>
                <SimpleSelect
                  value={form.beneficiary}
                  onChange={(v) => setForm({ ...form, beneficiary: v })}
                  options={POLICY_BENEFICIARIES.map((x) => ({
                    value: x,
                    label: label(x),
                  }))}
                />
              </Field>
              <Field label={t("Funder")}>
                <SimpleSelect
                  value={form.funder}
                  onChange={(v) => setForm({ ...form, funder: v })}
                  options={POLICY_FUNDERS.map((x) => ({
                    value: x,
                    label: label(x),
                  }))}
                />
              </Field>
              <Field label="Fixed amount per piece (৳)">
                <Input
                  type="number"
                  min={0}
                  value={form.fixedAmount}
                  onChange={(e) =>
                    setForm({ ...form, fixedAmount: e.target.value })
                  }
                />
              </Field>
              <Field label="Percent of price (%)">
                <Input
                  type="number"
                  min={0}
                  max={100}
                  value={form.percent}
                  onChange={(e) => setForm({ ...form, percent: e.target.value })}
                />
              </Field>
              {form.policyType === "slab" && (
                <div className="sm:col-span-2">
                  <Field label="Slab tiers — one per line: min qty, fixed, percent, bonus">
                    <textarea
                      className="w-full rounded-md border bg-background p-2 text-sm"
                      rows={3}
                      value={form.slabText}
                      onChange={(e) =>
                        setForm({ ...form, slabText: e.target.value })
                      }
                      placeholder={"50, 100, 0, 0\n100, 150, 0, 5000"}
                    />
                  </Field>
                </div>
              )}
              <Field label="Starts">
                <Input
                  type="date"
                  value={form.startsOn}
                  onChange={(e) => setForm({ ...form, startsOn: e.target.value })}
                />
              </Field>
              <Field label="Ends">
                <Input
                  type="date"
                  value={form.endsOn}
                  onChange={(e) => setForm({ ...form, endsOn: e.target.value })}
                />
              </Field>
              <Field label="Minimum qty in sale">
                <Input
                  type="number"
                  min={1}
                  value={form.minQty}
                  onChange={(e) => setForm({ ...form, minQty: e.target.value })}
                />
              </Field>
              <Field label="Claim deadline">
                <Input
                  type="date"
                  value={form.claimDeadline}
                  onChange={(e) =>
                    setForm({ ...form, claimDeadline: e.target.value })
                  }
                />
              </Field>
              <Field label="Sale type">
                <SimpleSelect
                  value={form.saleTypes}
                  onChange={(v) => setForm({ ...form, saleTypes: v })}
                  options={POLICY_SALE_TYPES.map((x) => ({
                    value: x,
                    label: label(x),
                  }))}
                />
              </Field>
              <Field label="Note">
                <Input
                  value={form.note}
                  onChange={(e) => setForm({ ...form, note: e.target.value })}
                />
              </Field>
              <Field label="Brand usually pays in (days)">
                <div className="flex gap-2">
                  {EXPECTED_DAYS_OPTIONS.map((d) => (
                    <Button
                      key={d}
                      type="button"
                      size="sm"
                      variant={
                        form.expectedDays === String(d) ? "default" : "outline"
                      }
                      onClick={() =>
                        setForm({ ...form, expectedDays: String(d) })
                      }
                    >
                      {d}
                    </Button>
                  ))}
                  <Input
                    type="number"
                    min={1}
                    className="w-24"
                    value={form.expectedDays}
                    onChange={(e) =>
                      setForm({ ...form, expectedDays: e.target.value })
                    }
                    aria-label="Expected days (custom)"
                  />
                </div>
              </Field>
              {(form.beneficiary === "sr" ||
                form.beneficiary === "salesman") && (
                <Field label="SR payment route">
                  <SimpleSelect
                    value={form.srRoute}
                    onChange={(v) => setForm({ ...form, srRoute: v })}
                    options={SR_ROUTES.map((x) => ({
                      value: x,
                      label:
                        x === "direct_brand"
                          ? "Brand pays SR directly"
                          : "Through dealer house",
                    }))}
                  />
                </Field>
              )}
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={form.stacking}
                  onChange={(e) =>
                    setForm({ ...form, stacking: e.target.checked })
                  }
                />
                Stacking (applies with other offers)
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={form.active}
                  onChange={(e) => setForm({ ...form, active: e.target.checked })}
                />
                Active
              </label>
              <div className="flex gap-2 sm:col-span-2">
                <Button
                  disabled={save.isPending || !form.name.trim() || !form.brand.trim()}
                  onClick={() => save.mutate(form)}
                >
                  {t("Save policy")}
                </Button>
                <Button variant="outline" onClick={() => setForm(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function accrualRows(accruals: PolicyAccrual[]) {
  return accruals.map((a) => ({
    Date: a.sale_date,
    Invoice: a.invoice_no ?? "",
    IMEI: a.imei ?? "",
    Brand: a.brand,
    Policy: a.policy_name,
    Beneficiary: label(a.beneficiary),
    Who: a.sr_name ?? a.retailer_name ?? a.customer_name ?? "",
    Customer: a.customer_name ?? "",
    "Customer phone": a.customer_phone ?? "",
    Branch: a.branch_name ?? "",
    Funder: label(a.funder),
    Amount: a.amount,
    Settled: a.settled_amount,
    Outstanding: a.outstanding,
    Status: a.status,
    "Cashback given": a.cashback_given ? "Yes" : "",
    Claim: a.claim_no ?? "",
  }));
}

function Accruals({
  data,
  admin,
  superAdmin,
  refresh,
  t,
}: {
  data: PolicyCentre;
  admin: boolean;
  superAdmin: boolean;
  refresh: () => void;
  t: T;
}) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("all");
  const [beneficiary, setBeneficiary] = useState("all");
  const [settleFor, setSettleFor] = useState<PolicyAccrual | null>(null);
  const [settleAmount, setSettleAmount] = useState("");
  const [settleMethod, setSettleMethod] = useState("bank");
  const [settleRef, setSettleRef] = useState("");
  const [rejectFor, setRejectFor] = useState<{
    accrual: PolicyAccrual;
    kind: "rejected" | "writeoff";
  } | null>(null);
  const [reason, setReason] = useState("");

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return data.accruals.filter(
      (a) =>
        (status === "all" || a.status === status) &&
        (beneficiary === "all" || a.beneficiary === beneficiary) &&
        (!needle ||
          [a.invoice_no, a.imei, a.brand, a.policy_name, a.sr_name,
           a.retailer_name, a.customer_name, a.branch_name]
            .filter(Boolean)
            .join(" ")
            .toLowerCase()
            .includes(needle)),
    );
  }, [data.accruals, q, status, beneficiary]);

  const settle = useMutation({
    mutationFn: () => {
      const a = settleFor!;
      const kind =
        a.beneficiary === "retailer"
          ? "retailer_adjustment"
          : a.beneficiary === "sr" || a.beneficiary === "salesman"
            ? "sr_payout"
            : "brand_receipt";
      return settlePolicyAccrual({
        accrualId: a.id,
        amount: Number(settleAmount),
        method: settleMethod,
        reference: settleRef,
        kind,
      });
    },
    onSuccess: () => {
      toast.success("Settlement recorded");
      setSettleFor(null);
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const reject = useMutation({
    mutationFn: () =>
      rejectOrWriteoffAccrual(rejectFor!.accrual.id, rejectFor!.kind, reason),
    onSuccess: () => {
      toast.success("Recorded");
      setRejectFor(null);
      setReason("");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const approveIncome = useMutation({
    mutationFn: (a: PolicyAccrual) =>
      approveIncomeRecognition({ accrualId: a.id }),
    onSuccess: () => {
      toast.success("Income recognised");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const proof = useMutation({
    mutationFn: (a: PolicyAccrual) =>
      setAccrualProof(
        a.id,
        window.prompt("Proof photo URL (optional)", a.proof_photo_url ?? "") ??
          "",
        window.prompt("Proof note (optional)", a.proof_note ?? "") ?? "",
      ),
    onSuccess: () => {
      toast.success("Proof saved");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const reverse = useMutation({
    mutationFn: (a: PolicyAccrual) =>
      reversePolicyAccrualsForSale(
        a.sale_id!,
        window.prompt("Reason for reversing this sale's accruals?") ?? "",
      ),
    onSuccess: (n) => {
      toast.success(`${n} accrual(s) reversed`);
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  return (
    <div className="space-y-4">
      <div className="print:hidden flex flex-wrap gap-2">
        <Input
          className="max-w-xs"
          placeholder="Search invoice, IMEI, brand, name"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <div className="w-44">
          <SimpleSelect
            value={status}
            onChange={setStatus}
            options={[
              { value: "all", label: "All statuses" },
              ...ACCRUAL_STATUSES.map((x) => ({ value: x, label: label(x) })),
            ]}
          />
        </div>
        <div className="w-48">
          <SimpleSelect
            value={beneficiary}
            onChange={setBeneficiary}
            options={[
              { value: "all", label: "All beneficiaries" },
              ...POLICY_BENEFICIARIES.map((x) => ({
                value: x,
                label: label(x),
              })),
            ]}
          />
        </div>
        <Button
          variant="outline"
          onClick={() => downloadCsv(accrualRows(rows), "policy-accruals.csv")}
        >
          CSV
        </Button>
        <Button
          variant="outline"
          onClick={() =>
            downloadXlsx(
              [
                {
                  name: "Accruals",
                  rows: [
                    Object.keys(accrualRows(rows)[0] ?? { Date: "" }),
                    ...accrualRows(rows).map((r) => Object.values(r)),
                  ],
                },
              ],
              "policy-accruals.xlsx",
            )
          }
        >
          {t("Export Excel")}
        </Button>
      </div>
      {data.accruals_truncated && (
        <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          Showing the newest {data.accruals.length} of {data.accruals_total}{" "}
          accruals — narrow the date range or branch for the full statement.
          Totals below cover the shown rows only.
        </p>
      )}
      <Card className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Invoice / IMEI</TableHead>
              <TableHead>Policy</TableHead>
              <TableHead>{t("Beneficiary")}</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead className="text-right">{t("Outstanding")}</TableHead>
              <TableHead>Status</TableHead>
              {admin && <TableHead className="print:hidden" />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((a) => (
              <TableRow key={a.id}>
                <TableCell className="text-xs">{a.sale_date}</TableCell>
                <TableCell>
                  <div>{a.invoice_no ?? "Manual"}</div>
                  <div className="font-mono text-xs text-muted-foreground">
                    {a.imei ?? ""}
                  </div>
                </TableCell>
                <TableCell>
                  <div>{a.policy_name}</div>
                  <div className="text-xs text-muted-foreground">
                    {a.brand} · {label(a.funder)} · {a.branch_name ?? ""}
                    {a.claim_no ? ` · ${a.claim_no}` : ""}
                    {a.cashback_given
                      ? ` · cashback given (${methodLabel(a.cashback_method ?? "")})`
                      : ""}
                    {a.sr_route === "direct_brand"
                      ? " · brand pays SR directly"
                      : ""}
                    {a.flagged ? ` · FLAGGED: ${a.flag_reason ?? ""}` : ""}
                    {a.income_recognized_at ? " · income recognised" : ""}
                    {a.brand_received_amount > 0 || a.paid_out_amount > 0
                      ? ` · brand received ${taka(a.brand_received_amount)} · paid out ${taka(a.paid_out_amount)}`
                      : ""}
                    {a.proof_photo_url ? " · proof photo" : ""}
                  </div>
                </TableCell>
                <TableCell>
                  {label(a.beneficiary)}
                  {(a.sr_name || a.retailer_name || a.customer_name) && (
                    <div className="text-xs text-muted-foreground">
                      {a.sr_name ?? a.retailer_name ?? a.customer_name}
                      {a.customer_phone ? ` · ${a.customer_phone}` : ""}
                    </div>
                  )}
                </TableCell>
                <TableCell className="text-right tabular">{taka(a.amount)}</TableCell>
                <TableCell className="text-right tabular">
                  {taka(a.outstanding)}
                </TableCell>
                <TableCell>
                  <Badge variant="secondary">{label(a.status)}</Badge>
                </TableCell>
                {admin && (
                  <TableCell className="print:hidden">
                    <div className="flex flex-wrap gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => proof.mutate(a)}
                      >
                        Proof
                      </Button>
                      {superAdmin && isEditableManualAccrual(a) && (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={async () => {
                              const amount = window.prompt(
                                "Manual accrual amount (৳)",
                                String(a.amount),
                              );
                              if (!amount || !(Number(amount) > 0)) return;
                              const reason = window.prompt("Reason for edit");
                              if (!reason?.trim()) return;
                              try {
                                await updateManualPolicyAccrual({
                                  accrualId: a.id,
                                  amount: Number(amount),
                                  imei: a.imei,
                                  note: a.note,
                                  reason,
                                });
                                toast.success("Manual accrual updated");
                                refresh();
                              } catch (e) {
                                toast.error((e as Error).message);
                              }
                            }}
                          >
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive"
                            onClick={async () => {
                              if (
                                !window.confirm(
                                  "Delete this manual accrual permanently?",
                                )
                              )
                                return;
                              const reason = window.prompt(
                                "Reason for deleting this accrual",
                              );
                              if (!reason?.trim()) return;
                              try {
                                await deleteManualPolicyAccrual(a.id, reason);
                                toast.success("Manual accrual deleted");
                                refresh();
                              } catch (e) {
                                toast.error((e as Error).message);
                              }
                            }}
                          >
                            Delete
                          </Button>
                        </>
                      )}
                      {a.status === "rejected" && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={async () => {
                            try {
                              await reclaimRejectedAccrual(a.id);
                              toast.success("Accrual back for a new claim");
                              refresh();
                            } catch (e) {
                              toast.error((e as Error).message);
                            }
                          }}
                        >
                          {t("Re-claim")}
                        </Button>
                      )}
                      {superAdmin &&
                        a.brand_received_amount >
                          a.income_recognized_amount &&
                        ["partial", "received", "settled"].includes(
                          a.status,
                        ) && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => approveIncome.mutate(a)}
                          >
                            Recognise income
                          </Button>
                        )}
                    </div>
                    {(["pending", "submitted", "approved", "partial"].includes(
                      a.status,
                    ) ||
                      a.payable_outstanding > 0) &&
                      a.status !== "rejected" &&
                      a.status !== "reversed" && (
                      <div className="flex flex-wrap gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setSettleFor(a);
                            setSettleAmount(
                              String(
                                a.beneficiary === "sr" ||
                                  a.beneficiary === "salesman" ||
                                  a.beneficiary === "retailer"
                                  ? a.payable_outstanding
                                  : a.outstanding,
                              ),
                            );
                          }}
                        >
                          {a.sr_route === "direct_brand"
                            ? "Paid by brand"
                            : t("Settle")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setRejectFor({ accrual: a, kind: "writeoff" })
                          }
                        >
                          Write off
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setRejectFor({ accrual: a, kind: "rejected" })
                          }
                        >
                          Reject
                        </Button>
                        {a.sale_id && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => reverse.mutate(a)}
                          >
                            Reverse sale
                          </Button>
                        )}
                      </div>
                    )}
                  </TableCell>
                )}
              </TableRow>
            ))}
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={8} className="text-center text-muted-foreground">
                  No accruals.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      <Dialog open={!!settleFor} onOpenChange={(o) => !o && setSettleFor(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {settleFor?.beneficiary === "sr" ||
              settleFor?.beneficiary === "salesman"
                ? "SR / salesman payout"
                : settleFor?.beneficiary === "retailer"
                  ? "Retailer adjustment"
                  : t("Bank receipt")}
            </DialogTitle>
            <DialogDescription>
              Outstanding {taka(settleFor?.outstanding ?? 0)} — partial
              payment is allowed.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <Field label="Amount (৳)">
              <Input
                type="number"
                min={0}
                value={settleAmount}
                onChange={(e) => setSettleAmount(e.target.value)}
              />
            </Field>
            <Field label="Method">
              <SimpleSelect
                value={settleMethod}
                onChange={setSettleMethod}
                options={SETTLEMENT_METHODS.map((m) => ({
                  value: m,
                  label: m === "adjustment" ? "Adjustment" : methodLabel(m),
                }))}
              />
            </Field>
            <Field label="Reference (optional)">
              <Input
                value={settleRef}
                onChange={(e) => setSettleRef(e.target.value)}
              />
            </Field>
            <Button
              disabled={settle.isPending || !(Number(settleAmount) > 0)}
              onClick={() => settle.mutate()}
            >
              {t("Settle")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!rejectFor} onOpenChange={(o) => !o && setRejectFor(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {rejectFor?.kind === "writeoff"
                ? "Write off as loss"
                : "Reject accrual"}
            </DialogTitle>
            <DialogDescription>
              {taka(rejectFor?.accrual.outstanding ?? 0)} ·{" "}
              {rejectFor?.accrual.policy_name}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <Field label="Reason (required)">
              <Input value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            <Button
              disabled={reject.isPending || !reason.trim()}
              onClick={() => reject.mutate()}
            >
              Confirm
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Cashback({
  data,
  admin,
  refresh,
  t,
}: {
  data: PolicyCentre;
  admin: boolean;
  refresh: () => void;
  t: T;
}) {
  const { data: branches = [] } = useBranches();
  const [saleId, setSaleId] = useState("");
  const [saleSearch, setSaleSearch] = useState("");
  const [method, setMethod] = useState("cash");
  const [amount, setAmount] = useState("");
  const [manualPolicy, setManualPolicy] = useState("");
  const [manualBranch, setManualBranch] = useState("");
  const [manualAmount, setManualAmount] = useState("");
  const [manualImei, setManualImei] = useState("");
  const [manualNote, setManualNote] = useState("");
  const [manualBeneficiaryId, setManualBeneficiaryId] = useState("");
  const manualPolicyObj = data.policies.find((p) => p.id === manualPolicy);
  const beneficiaryOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const a of data.accruals) {
      if (
        (manualPolicyObj?.beneficiary === "sr" ||
          manualPolicyObj?.beneficiary === "salesman") &&
        a.sr_user_id
      )
        seen.set(a.sr_user_id, a.sr_name ?? a.sr_user_id);
      if (manualPolicyObj?.beneficiary === "retailer" && a.retailer_id)
        seen.set(a.retailer_id, a.retailer_name ?? a.retailer_id);
      if (manualPolicyObj?.beneficiary === "customer" && a.customer_id)
        seen.set(a.customer_id, a.customer_name ?? a.customer_id);
    }
    return [...seen].map(([value, label]) => ({ value, label }));
  }, [data.accruals, manualPolicyObj]);
  const needsBeneficiary = ["sr", "salesman", "retailer", "customer"].includes(
    manualPolicyObj?.beneficiary ?? "",
  );

  const sales = useMemo(() => {
    const needle = saleSearch.trim().toLowerCase();
    return data.recent_sales.filter(
      (s) =>
        !needle ||
        [s.invoice_no, s.customer_name, s.retailer_name, s.branch_name]
          .filter(Boolean)
          .join(" ")
          .toLowerCase()
          .includes(needle),
    );
  }, [data.recent_sales, saleSearch]);

  const calc = useMutation({
    mutationFn: (id: string) => recordPolicyAccrualsForSale(id),
    onSuccess: (r) => {
      toast.success(
        r.created
          ? `${r.created} accrual(s) recorded · ${taka(r.total)}`
          : "No new accruals (already recorded or no policy matches)",
      );
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const giveCashback = useMutation({
    mutationFn: () =>
      recordCashbackGiven({
        saleId,
        method,
        amount: amount ? Number(amount) : null,
      }),
    onSuccess: () => {
      toast.success("Cashback given recorded — brand receivable created");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const manual = useMutation({
    mutationFn: () =>
      recordManualPolicyAccrual({
        policyId: manualPolicy,
        branchId: manualBranch,
        amount: Number(manualAmount),
        imei: manualImei,
        srId:
          manualPolicyObj?.beneficiary === "sr" ||
          manualPolicyObj?.beneficiary === "salesman"
            ? manualBeneficiaryId
            : null,
        retailerId:
          manualPolicyObj?.beneficiary === "retailer"
            ? manualBeneficiaryId
            : null,
        customerId:
          manualPolicyObj?.beneficiary === "customer"
            ? manualBeneficiaryId
            : null,
        note: manualNote,
      }),
    onSuccess: () => {
      toast.success("Manual accrual recorded");
      setManualAmount("");
      setManualImei("");
      setManualNote("");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const cashbackRows = data.accruals.filter((a) => a.cashback_given);

  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-4">
        <h3 className="font-semibold">{t("Calculate for sale")}</h3>
        <p className="text-sm text-muted-foreground">
          POS sales (cash, partner-financed installment and customer
          due) record accruals automatically. Use this for retailer
          sales or any sale that was missed — calculating again never
          duplicates.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="max-w-sm"
            placeholder="Search invoice, customer, retailer"
            value={saleSearch}
            onChange={(e) => setSaleSearch(e.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!saleSearch.trim() || calc.isPending}
            onClick={async () => {
              const { data: found, error } = await supabase
                .from("sales")
                .select("id, invoice_no, status")
                .ilike("invoice_no", `%${saleSearch.trim()}%`)
                .order("created_at", { ascending: false })
                .limit(1);
              if (error || !found?.length) {
                toast.error("No sale found with that invoice number");
                return;
              }
              calc.mutate(found[0]!.id);
            }}
          >
            Find invoice &amp; calculate
          </Button>
        </div>
        <div className="max-h-80 overflow-y-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Invoice</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Branch</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead>Accruals</TableHead>
                <TableHead className="print:hidden" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {sales.map((s) => (
                <TableRow key={s.id}>
                  <TableCell>
                    {s.invoice_no}
                    <div className="text-xs text-muted-foreground">
                      {s.customer_name ?? s.retailer_name ?? ""} ·{" "}
                      {s.created_at.slice(0, 10)}
                    </div>
                  </TableCell>
                  <TableCell>{label(s.sale_type)}</TableCell>
                  <TableCell>{s.branch_name ?? ""}</TableCell>
                  <TableCell className="text-right tabular">{taka(s.total)}</TableCell>
                  <TableCell>{s.accrual_count}</TableCell>
                  <TableCell className="print:hidden">
                    <div className="flex gap-1">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={calc.isPending || s.status === "returned"}
                        onClick={() => calc.mutate(s.id)}
                      >
                        Calculate
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setSaleId(s.id)}
                      >
                        Cashback…
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>

      <Card className="space-y-3 p-4">
        <h3 className="font-semibold">{t("Record cashback given")}</h3>
        <p className="text-sm text-muted-foreground">
          Cashback is optional and is paid at sale time from shop cash —
          the customer gets cash (bKash / price reduction also possible).
          It applies to cash sales and partner-financed installment
          sales alike. Only when it is actually given does the brand
          receivable enter the accounts.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Sale">
            <SimpleSelect
              value={saleId}
              onChange={setSaleId}
              placeholder="Choose a sale above"
              options={data.recent_sales.map((s) => ({
                value: s.id,
                label: `${s.invoice_no} · ${s.customer_name ?? s.retailer_name ?? ""}`,
              }))}
            />
          </Field>
          <Field label="Given by">
            <SimpleSelect
              value={method}
              onChange={setMethod}
              options={CASHBACK_METHODS.map((m) => ({
                value: m,
                label:
                  m === "price_reduction"
                    ? "Price reduction"
                    : methodLabel(m),
              }))}
            />
          </Field>
          <Field label="Amount override (optional)">
            <Input
              type="number"
              min={0}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="Policy amount"
            />
          </Field>
        </div>
        <Button
          disabled={!saleId || giveCashback.isPending}
          onClick={() => giveCashback.mutate()}
        >
          {t("Cashback given to customer")}
        </Button>
        {cashbackRows.length > 0 && (
          <div className="text-sm">
            <div className="mb-1 font-medium">
              Cashback given ({cashbackRows.length}) · outstanding{" "}
              {taka(
                cashbackRows.reduce((sum, a) => sum + a.outstanding, 0),
              )}
            </div>
            {cashbackRows.slice(0, 20).map((a) => (
              <div
                key={a.id}
                className="flex justify-between border-b py-1.5 last:border-0"
              >
                <span>
                  {a.sale_date} · {a.invoice_no ?? ""} ·{" "}
                  {a.customer_name ?? ""} · {a.imei ?? ""}
                </span>
                <span className="tabular">
                  {taka(a.amount)} · {label(a.status)}
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>

      {admin && (
        <Card className="space-y-3 p-4">
          <h3 className="font-semibold">{t("Manual accrual")}</h3>
          <p className="text-sm text-muted-foreground">
            Price-drop protection on stock, target bonus, or any brand
            promise with no single sale behind it.
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Policy">
              <SimpleSelect
                value={manualPolicy}
                onChange={setManualPolicy}
                placeholder="Choose policy"
                options={data.policies.map((p) => ({
                  value: p.id,
                  label: `${p.brand} · ${p.name}`,
                }))}
              />
            </Field>
            <Field label="Branch">
              <SimpleSelect
                value={manualBranch}
                onChange={setManualBranch}
                placeholder="Choose branch"
                options={branches.map((b) => ({ value: b.id, label: b.name }))}
              />
            </Field>
            <Field label="Amount (৳)">
              <Input
                type="number"
                min={0}
                value={manualAmount}
                onChange={(e) => setManualAmount(e.target.value)}
              />
            </Field>
            <Field label="IMEI (optional)">
              <Input
                value={manualImei}
                onChange={(e) => setManualImei(e.target.value)}
              />
            </Field>
            {needsBeneficiary && (
              <Field
                label={`${label(manualPolicyObj!.beneficiary)} (required)`}
              >
                <SimpleSelect
                  value={manualBeneficiaryId}
                  onChange={setManualBeneficiaryId}
                  placeholder="Choose beneficiary"
                  options={beneficiaryOptions}
                />
              </Field>
            )}
            <Field label="Note">
              <Input
                value={manualNote}
                onChange={(e) => setManualNote(e.target.value)}
              />
            </Field>
          </div>
          <Button
            disabled={
              !manualPolicy ||
              !manualBranch ||
              !(Number(manualAmount) > 0) ||
              (needsBeneficiary && !manualBeneficiaryId) ||
              manual.isPending
            }
            onClick={() => manual.mutate()}
          >
            Record manual accrual
          </Button>
        </Card>
      )}
    </div>
  );
}

function Claims({
  data,
  superAdmin,
  refresh,
  t,
}: {
  data: PolicyCentre;
  superAdmin: boolean;
  refresh: () => void;
  t: T;
}) {
  const { data: branches = [] } = useBranches();
  const today = data.today;
  const [brand, setBrand] = useState("");
  const [periodStart, setPeriodStart] = useState(
    today ? `${today.slice(0, 8)}01` : "",
  );
  const [periodEnd, setPeriodEnd] = useState(today);
  const [claimBranch, setClaimBranch] = useState("");
  const [receiptFor, setReceiptFor] = useState<PolicyClaim | null>(null);
  const [receiptAmount, setReceiptAmount] = useState("");
  const [receiptRef, setReceiptRef] = useState("");
  const [bankAccount, setBankAccount] = useState("");
  const [receiptDate, setReceiptDate] = useState(today);
  const [expectedDays, setExpectedDays] = useState("30");
  const [proofNote, setProofNote] = useState("");
  const [attachmentUrls, setAttachmentUrls] = useState("");
  const [receiptAccountId, setReceiptAccountId] = useState("");
  const [accountForm, setAccountForm] = useState<{
    id: string | null;
    brand: string;
    bankName: string;
    accountName: string;
    accountNumber: string;
    branchName: string;
  } | null>(null);

  const brands = useMemo(
    () => [...new Set(data.accruals.map((a) => a.brand))].sort(),
    [data.accruals],
  );

  const create = useMutation({
    mutationFn: () =>
      createPolicyClaim({
        brand,
        periodStart,
        periodEnd,
        branchId: claimBranch || null,
        expectedDays: Number(expectedDays) || 30,
        proofNote,
        attachmentUrls: attachmentUrls
          .split("\n")
          .map((x) => x.trim())
          .filter(Boolean),
      }),
    onSuccess: (r) => {
      toast.success(
        `Claim ${r.claim_no} created · ${r.accruals} accrual(s) · ${taka(r.total)}`,
      );
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const setStatus = useMutation({
    mutationFn: (input: {
      claim: PolicyClaim;
      status: string;
      approved?: number | null;
      note?: string;
    }) =>
      setPolicyClaimStatus(
        input.claim.id,
        input.status,
        input.approved ?? null,
        input.note,
      ),
    onSuccess: () => {
      toast.success("Claim updated");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const approveIncome = useMutation({
    mutationFn: (c: PolicyClaim) =>
      approveIncomeRecognition({ claimId: c.id }),
    onSuccess: () => {
      toast.success("Income recognised");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const remainder = useMutation({
    mutationFn: (input: {
      claim: PolicyClaim;
      mode: "release" | "reject" | "writeoff";
      reason: string;
    }) =>
      releasePolicyClaimRemainder(input.claim.id, input.mode, input.reason),
    onSuccess: () => {
      toast.success("Claim remainder settled");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const proof = useMutation({
    mutationFn: (c: PolicyClaim) =>
      setPolicyClaimProof(
        c.id,
        window.prompt(
          "Proof note (IMEI list / invoice / customer / photo — all optional)",
          c.proof_note ?? "",
        ) ?? "",
        (
          window.prompt(
            "Attachment URLs, comma separated (optional)",
            (c.attachment_urls ?? []).join(", "),
          ) ?? ""
        )
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    onSuccess: () => {
      toast.success("Claim proof saved");
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const saveAccount = useMutation({
    mutationFn: () => {
      if (accountForm!.accountNumber.includes("·"))
        throw new Error(
          "Account number is masked for safety — re-type the full number to save",
        );
      return upsertBrandBankAccount({
        id: accountForm!.id,
        brand: accountForm!.brand,
        bankName: accountForm!.bankName,
        accountName: accountForm!.accountName,
        accountNumber: accountForm!.accountNumber,
        branchName: accountForm!.branchName,
        active: true,
      });
    },
    onSuccess: () => {
      toast.success("Brand bank account saved");
      setAccountForm(null);
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const receipt = useMutation({
    mutationFn: () =>
      recordPolicyBankReceipt({
        claimId: receiptFor!.id,
        amount: Number(receiptAmount),
        method: "bank",
        reference: receiptRef,
        bankAccount,
        receivedOn: receiptDate,
        bankAccountId: receiptAccountId || null,
        overrideReason: receiptAccountId
          ? undefined
          : (window.prompt(
              "No brand bank account selected — type the override reason (required)",
            ) ?? undefined),
      }),
    onSuccess: (r) => {
      toast.success(
        `${r.claim_no}: received ${taka(r.received)} · outstanding ${taka(r.outstanding)}`,
      );
      setReceiptFor(null);
      refresh();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-4">
        <h3 className="font-semibold">{t("Create claim")}</h3>
        <p className="text-sm text-muted-foreground">
          Bundles every pending brand-funded accrual of the brand in the
          period into one claim.
        </p>
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Brand">
            <Input
              value={brand}
              onChange={(e) => {
                setBrand(e.target.value);
                const p = data.policies.find(
                  (x) =>
                    x.brand.toLowerCase() === e.target.value.toLowerCase() &&
                    x.expected_days,
                );
                if (p?.expected_days) setExpectedDays(String(p.expected_days));
              }}
              list="claim-brands"
              placeholder="Brand"
            />
            <datalist id="claim-brands">
              {brands.map((b) => (
                <option key={b} value={b} />
              ))}
            </datalist>
          </Field>
          <Field label="Period start">
            <Input
              type="date"
              value={periodStart}
              onChange={(e) => setPeriodStart(e.target.value)}
            />
          </Field>
          <Field label="Period end">
            <Input
              type="date"
              value={periodEnd}
              onChange={(e) => setPeriodEnd(e.target.value)}
            />
          </Field>
          <Field label="Branch (optional)">
            <SimpleSelect
              value={claimBranch || "none"}
              onChange={(v) => setClaimBranch(v === "none" ? "" : v)}
              options={[
                { value: "none", label: "All branches" },
                ...branches.map((b) => ({ value: b.id, label: b.name })),
              ]}
            />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Brand usually pays in (days)">
            <div className="flex gap-2">
              {EXPECTED_DAYS_OPTIONS.map((d) => (
                <Button
                  key={d}
                  type="button"
                  size="sm"
                  variant={expectedDays === String(d) ? "default" : "outline"}
                  onClick={() => setExpectedDays(String(d))}
                >
                  {d}
                </Button>
              ))}
              <Input
                type="number"
                min={1}
                className="w-24"
                value={expectedDays}
                onChange={(e) => setExpectedDays(e.target.value)}
                aria-label="Expected days (custom)"
              />
            </div>
          </Field>
          <Field label="Proof note (optional)">
            <Input
              value={proofNote}
              onChange={(e) => setProofNote(e.target.value)}
              placeholder="IMEI list / invoice / photo sent"
            />
          </Field>
          <Field label="Attachment URLs (optional, one per line)">
            <textarea
              className="w-full rounded-md border bg-background p-2 text-sm"
              rows={2}
              value={attachmentUrls}
              onChange={(e) => setAttachmentUrls(e.target.value)}
            />
          </Field>
        </div>
        <Button
          disabled={!brand.trim() || !periodStart || !periodEnd || create.isPending}
          onClick={() => create.mutate()}
        >
          {t("Create claim")}
        </Button>
      </Card>

      <Card className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Claim</TableHead>
              <TableHead>Period</TableHead>
              <TableHead className="text-right">Total</TableHead>
              <TableHead className="text-right">Approved</TableHead>
              <TableHead className="text-right">Received</TableHead>
              <TableHead className="text-right">{t("Outstanding")}</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="print:hidden" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.claims.map((c) => (
              <TableRow key={c.id}>
                <TableCell>
                  <div className="font-medium">{c.claim_no}</div>
                  <div className="text-xs text-muted-foreground">
                    {c.brand}
                    {c.branch_name ? ` · ${c.branch_name}` : ""} ·{" "}
                    {c.accrual_count} accrual(s)
                    {c.bank_ref ? ` · ref ${c.bank_ref}` : ""}
                    {c.note ? ` · ${c.note}` : ""}
                    {c.due_date ? ` · due ${c.due_date}` : ""}
                    {c.is_overdue
                      ? ` · OVERDUE ${c.days_overdue ?? 0} days`
                      : ""}
                    {c.proof_note ? ` · proof: ${c.proof_note}` : ""}
                    {(c.attachment_urls ?? []).length
                      ? ` · ${c.attachment_urls.length} attachment(s)`
                      : ""}
                    {c.income_recognized_at
                      ? " · income recognised"
                      : c.received_amount > 0
                        ? " · income pending Super Admin approval"
                        : ""}
                  </div>
                </TableCell>
                <TableCell className="text-xs">
                  {c.period_start} → {c.period_end}
                </TableCell>
                <TableCell className="text-right tabular">{taka(c.total_amount)}</TableCell>
                <TableCell className="text-right tabular">
                  {c.approved_amount === null ? "—" : taka(c.approved_amount)}
                </TableCell>
                <TableCell className="text-right tabular">{taka(c.received_amount)}</TableCell>
                <TableCell className="text-right tabular">{taka(c.outstanding)}</TableCell>
                <TableCell>
                  <Badge variant="secondary">{label(c.status)}</Badge>
                </TableCell>
                <TableCell className="print:hidden">
                  <div className="flex flex-wrap gap-1">
                    {c.status === "draft" && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          setStatus.mutate({ claim: c, status: "submitted" })
                        }
                      >
                        Submit
                      </Button>
                    )}
                    {["draft", "submitted", "partial"].includes(c.status) && (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            setStatus.mutate({ claim: c, status: "approved" })
                          }
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            const v = window.prompt(
                              `Approved amount (claim total ${c.total_amount})`,
                            );
                            if (v)
                              setStatus.mutate({
                                claim: c,
                                status: "partial",
                                approved: Number(v),
                              });
                          }}
                        >
                          Partial
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            const note = window.prompt(
                              "Reason the brand rejected this claim",
                            );
                            if (note)
                              setStatus.mutate({
                                claim: c,
                                status: "rejected",
                                note,
                              });
                          }}
                        >
                          Reject
                        </Button>
                      </>
                    )}
                    {["submitted", "approved", "partial"].includes(c.status) &&
                      c.outstanding > 0 && (
                        <Button
                          size="sm"
                          onClick={() => {
                            setReceiptFor(c);
                            setReceiptAmount(String(c.outstanding));
                          }}
                        >
                          {t("Bank receipt")}
                        </Button>
                      )}
                    {["received", "partial"].includes(c.status) &&
                      c.outstanding <= 0 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setStatus.mutate({ claim: c, status: "closed" })
                          }
                        >
                          Close
                        </Button>
                      )}
                    {["submitted", "approved", "partial", "received"].includes(
                      c.status,
                    ) &&
                      c.outstanding > 0 && (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              const reason = window.prompt(
                                "Release the unreceived remainder back for a new claim — reason",
                              );
                              if (reason)
                                remainder.mutate({
                                  claim: c,
                                  mode: "release",
                                  reason,
                                });
                            }}
                          >
                            {t("Release remainder")}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              const reason = window.prompt(
                                "Brand rejected the remainder — reason",
                              );
                              if (reason)
                                remainder.mutate({
                                  claim: c,
                                  mode: "reject",
                                  reason,
                                });
                            }}
                          >
                            {t("Reject remainder")}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              const reason = window.prompt(
                                "Write off the remainder as a loss — reason",
                              );
                              if (reason)
                                remainder.mutate({
                                  claim: c,
                                  mode: "writeoff",
                                  reason,
                                });
                            }}
                          >
                            {t("Write off remainder")}
                          </Button>
                        </>
                      )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        downloadCsv(
                          accrualRows(
                            data.accruals.filter((a) => a.claim_id === c.id),
                          ),
                          `${c.claim_no}.csv`,
                        )
                      }
                    >
                      CSV
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => proof.mutate(c)}
                    >
                      Proof
                    </Button>
                    {superAdmin && c.received_amount === 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive"
                        onClick={async () => {
                          if (
                            !window.confirm(
                              `Delete claim ${c.claim_no}? Its accruals return to pending.`,
                            )
                          )
                            return;
                          const reason = window.prompt(
                            "Reason for deleting this claim",
                          );
                          if (!reason?.trim()) return;
                          try {
                            const res = await deletePolicyClaim(c.id, reason);
                            toast.success(
                              `Claim deleted — ${res.released_accruals} accrual(s) back to pending`,
                            );
                            refresh();
                          } catch (e) {
                            toast.error((e as Error).message);
                          }
                        }}
                      >
                        Delete
                      </Button>
                    )}
                    {superAdmin &&
                      c.received_amount >
                        (c.income_recognized_amount ?? 0) &&
                      ["partial", "received", "closed"].includes(
                        c.status,
                      ) && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => approveIncome.mutate(c)}
                        >
                          Recognise income
                        </Button>
                      )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
            {data.claims.length === 0 && (
              <TableRow>
                <TableCell colSpan={8} className="text-center text-muted-foreground">
                  No claims yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>

      <Card className="space-y-3 p-4">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">Brand bank accounts</h3>
          <Button
            size="sm"
            onClick={() =>
              setAccountForm({
                id: null,
                brand: "",
                bankName: "",
                accountName: "",
                accountNumber: "",
                branchName: "",
              })
            }
          >
            Add account
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">
          Each brand pays into its own bank account. Account numbers are
          masked in this list.
        </p>
        {data.bank_accounts.map((a: BrandBankAccount) => (
          <div
            key={a.id}
            className="flex flex-wrap items-center justify-between gap-2 border-b py-2 text-sm last:border-0"
          >
            <span>
              <span className="font-medium">{a.brand}</span> · {a.bank_name}
              {a.account_name ? ` · ${a.account_name}` : ""} ·{" "}
              {maskAccountNumber(a.account_number)}
              {a.branch_name ? ` · ${a.branch_name}` : ""}
              {!a.active ? " · inactive" : ""}
            </span>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setAccountForm({
                  id: a.id,
                  brand: a.brand,
                  bankName: a.bank_name,
                  accountName: a.account_name ?? "",
                  accountNumber: a.account_number,
                  branchName: a.branch_name ?? "",
                })
              }
            >
              Edit
            </Button>
          </div>
        ))}
        {data.bank_accounts.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No brand bank accounts yet.
          </p>
        )}
      </Card>

      <Dialog
        open={!!accountForm}
        onOpenChange={(o) => !o && setAccountForm(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Brand bank account</DialogTitle>
            <DialogDescription>
              Separate account per brand — claim receipts select it.
            </DialogDescription>
          </DialogHeader>
          {accountForm && (
            <div className="grid gap-3">
              <Field label="Brand">
                <Input
                  value={accountForm.brand}
                  onChange={(e) =>
                    setAccountForm({ ...accountForm, brand: e.target.value })
                  }
                />
              </Field>
              <Field label="Bank name">
                <Input
                  value={accountForm.bankName}
                  onChange={(e) =>
                    setAccountForm({ ...accountForm, bankName: e.target.value })
                  }
                />
              </Field>
              <Field label="Account name">
                <Input
                  value={accountForm.accountName}
                  onChange={(e) =>
                    setAccountForm({
                      ...accountForm,
                      accountName: e.target.value,
                    })
                  }
                />
              </Field>
              <Field label="Account number">
                <Input
                  value={accountForm.accountNumber}
                  onChange={(e) =>
                    setAccountForm({
                      ...accountForm,
                      accountNumber: e.target.value,
                    })
                  }
                />
              </Field>
              <Field label="Bank branch">
                <Input
                  value={accountForm.branchName}
                  onChange={(e) =>
                    setAccountForm({
                      ...accountForm,
                      branchName: e.target.value,
                    })
                  }
                />
              </Field>
              <Button
                disabled={
                  saveAccount.isPending ||
                  !accountForm.brand.trim() ||
                  !accountForm.bankName.trim() ||
                  !accountForm.accountNumber.trim()
                }
                onClick={() => saveAccount.mutate()}
              >
                Save account
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!receiptFor}
        onOpenChange={(o) => !o && setReceiptFor(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("Record bank receipt")}</DialogTitle>
            <DialogDescription>
              {receiptFor?.claim_no} · outstanding{" "}
              {taka(receiptFor?.outstanding ?? 0)} — partial receipt is
              allowed.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <Field label="Amount received (৳)">
              <Input
                type="number"
                min={0}
                value={receiptAmount}
                onChange={(e) => setReceiptAmount(e.target.value)}
              />
            </Field>
            <Field label="Brand bank account">
              <SimpleSelect
                value={receiptAccountId || "none"}
                onChange={(v) =>
                  setReceiptAccountId(v === "none" ? "" : v)
                }
                options={[
                  { value: "none", label: "Choose the brand's account" },
                  ...data.bank_accounts
                    .filter(
                      (a) =>
                        a.active &&
                        a.brand.toLowerCase() ===
                          (receiptFor?.brand ?? "").toLowerCase(),
                    )
                    .map((a) => ({
                      value: a.id,
                      label: `${a.bank_name} · ${maskAccountNumber(a.account_number)}${a.branch_name ? ` · ${a.branch_name}` : ""}`,
                    })),
                ]}
              />
            </Field>
            <Field label="Bank account (free text, optional)">
              <Input
                value={bankAccount}
                onChange={(e) => setBankAccount(e.target.value)}
                placeholder="Owner bank account"
              />
            </Field>
            <Field label="Bank reference">
              <Input
                value={receiptRef}
                onChange={(e) => setReceiptRef(e.target.value)}
              />
            </Field>
            <Field label="Received on">
              <Input
                type="date"
                value={receiptDate}
                onChange={(e) => setReceiptDate(e.target.value)}
              />
            </Field>
            <Button
              disabled={receipt.isPending || !(Number(receiptAmount) > 0)}
              onClick={() => receipt.mutate()}
            >
              {t("Record bank receipt")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Settlements({ data, t }: { data: PolicyCentre; t: T }) {
  const rows = data.settlements.map((s) => ({
    Date: s.settled_on,
    Kind: label(s.kind),
    Brand: s.brand ?? "",
    Claim: s.claim_no ?? "",
    IMEI: s.imei ?? "",
    Method: s.method === "adjustment" ? "Adjustment" : methodLabel(s.method),
    Reference: s.reference ?? "",
    Reason: s.reason ?? "",
    Amount: s.amount,
  }));
  return (
    <div className="space-y-4">
      <div className="print:hidden flex gap-2">
        <Button
          variant="outline"
          onClick={() => downloadCsv(rows, "policy-settlements.csv")}
        >
          CSV
        </Button>
        <Button
          variant="outline"
          onClick={() =>
            downloadXlsx(
              [
                {
                  name: "Settlements",
                  rows: [
                    Object.keys(rows[0] ?? { Date: "" }),
                    ...rows.map((r) => Object.values(r)),
                  ],
                },
              ],
              "policy-settlements.xlsx",
            )
          }
        >
          {t("Export Excel")}
        </Button>
      </div>
      <Card className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead>Brand / Claim</TableHead>
              <TableHead>Method</TableHead>
              <TableHead className="text-right">Amount</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.settlements.map((s) => (
              <TableRow key={s.id}>
                <TableCell className="text-xs">{s.settled_on}</TableCell>
                <TableCell>{label(s.kind)}</TableCell>
                <TableCell>
                  {s.brand ?? ""}
                  {s.claim_no ? ` · ${s.claim_no}` : ""}
                  {s.reason ? (
                    <div className="text-xs text-muted-foreground">{s.reason}</div>
                  ) : null}
                </TableCell>
                <TableCell>
                  {s.method === "adjustment"
                    ? "Adjustment"
                    : methodLabel(s.method)}
                  {s.reference ? ` · ${s.reference}` : ""}
                </TableCell>
                <TableCell className="text-right tabular">{taka(s.amount)}</TableCell>
              </TableRow>
            ))}
            {data.settlements.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="text-center text-muted-foreground">
                  No settlements yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

function Statements({ data, t }: { data: PolicyCentre; t: T }) {
  const [groupBy, setGroupBy] = useState<
    "brand" | "sr" | "retailer" | "customer"
  >("brand");
  const rows = statementRows(data.accruals, groupBy);
  const exportRows = rows.map((r) => ({
    [label(groupBy)]: r.label,
    Accruals: r.accruals,
    Total: r.total,
    Settled: r.settled,
    Outstanding: r.outstanding,
    "Cashback given": r.cashback_given,
  }));
  return (
    <div className="space-y-4">
      <div className="print:hidden flex flex-wrap gap-2">
        <div className="w-48">
          <SimpleSelect
            value={groupBy}
            onChange={(v) => setGroupBy(v as typeof groupBy)}
            options={[
              { value: "brand", label: "Brand statement" },
              { value: "sr", label: "SR statement" },
              { value: "retailer", label: "Retailer statement" },
              { value: "customer", label: "Customer cashback" },
            ]}
          />
        </div>
        <Button
          variant="outline"
          onClick={() =>
            downloadCsv(exportRows, `policy-statement-${groupBy}.csv`)
          }
        >
          CSV
        </Button>
        <Button
          variant="outline"
          onClick={() =>
            downloadXlsx(
              [
                {
                  name: "Statement",
                  rows: [
                    Object.keys(exportRows[0] ?? { Brand: "" }),
                    ...exportRows.map((r) => Object.values(r)),
                  ],
                },
              ],
              `policy-statement-${groupBy}.xlsx`,
            )
          }
        >
          {t("Export Excel")}
        </Button>
        <Button variant="outline" onClick={() => window.print()}>
          {t("Print")}
        </Button>
      </div>
      <Card className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{label(groupBy)}</TableHead>
              <TableHead className="text-right">Accruals</TableHead>
              <TableHead className="text-right">Total</TableHead>
              <TableHead className="text-right">Settled</TableHead>
              <TableHead className="text-right">{t("Outstanding")}</TableHead>
              <TableHead className="text-right">Cashback given</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.key}>
                <TableCell className="font-medium">{r.label}</TableCell>
                <TableCell className="text-right tabular">{r.accruals}</TableCell>
                <TableCell className="text-right tabular">{taka(r.total)}</TableCell>
                <TableCell className="text-right tabular">{taka(r.settled)}</TableCell>
                <TableCell className="text-right tabular">{taka(r.outstanding)}</TableCell>
                <TableCell className="text-right tabular">
                  {taka(r.cashback_given)}
                </TableCell>
              </TableRow>
            ))}
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="text-center text-muted-foreground">
                  Nothing to show.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

function Profit({
  data,
  from,
  to,
  setFrom,
  setTo,
  t,
}: {
  data: PolicyCentre;
  from: string;
  to: string;
  setFrom: (v: string) => void;
  setTo: (v: string) => void;
  t: T;
}) {
  const p = data.profit;
  if (!p)
    return (
      <p className="text-sm text-muted-foreground">
        Profit view is for Super Admin and Dealer House Admin only.
      </p>
    );
  const result = profitWithPolicy({
    revenue: p.revenue,
    cogs: p.cogs,
    retailerMargin: p.retailer_margin,
    policyIncome: p.policy_income,
    dealerFundedCost: p.dealer_funded_cost,
    writeoffLoss: p.writeoff_loss,
  });
  const lines: [string, number][] = [
    ["Revenue", p.revenue],
    ["Cost of goods", -p.cogs],
    ["Gross profit", result.grossProfit],
    [t("Retailer margin (within profit)"), result.retailerMargin],
    ["Brand policy income (recognised)", result.policyIncome],
    ["Policy income pending (not recognised)", p.pending_policy_income],
    ["Dealer-funded offers", -result.dealerFundedCost],
    ["Write-off loss", -result.writeoffLoss],
    ["Cashback given (brand receivable)", p.cashback_given],
    ["Brand money received in bank", p.brand_received],
    [t("Net profit incl. policy"), result.netProfit],
  ];
  return (
    <div className="space-y-4">
      <div className="print:hidden flex flex-wrap items-end gap-2">
        <Field label="From">
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To">
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <span className="text-sm text-muted-foreground">
          Showing {data.from} → {data.to}
        </span>
      </div>
      <Card className="max-w-xl p-4">
        {lines.map(([name, value], i) => (
          <div
            key={name}
            className={`flex justify-between border-b py-2 text-sm last:border-0 ${
              i === lines.length - 1 ? "text-base font-semibold" : ""
            }`}
          >
            <span>{name}</span>
            <span className="tabular">{taka(value)}</span>
          </div>
        ))}
        <p className="mt-3 text-xs text-muted-foreground">
          Retailer margin is counted within profit and shown separately —
          it is not deducted again. Policy income counts only when bank
          money has arrived and the Super Admin has approved it; pending
          policy income is shown separately and not included.
        </p>
      </Card>
    </div>
  );
}
