import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Handshake, MapPin, Pencil, Phone, Plus, UserRound } from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/BranchPicker";
import { CollapsibleSection, RecordExportButtons } from "@/components/ListTools";
import { taka, useMe } from "@/lib/erp";
import { deleteRetailerRecord, isSuperAdminRole } from "@/lib/crud-integration-0105";
import { useT } from "@/lib/i18n";
import {
  assignRetailerSr,
  fetchBrandNames,
  fetchRetailerAssignments,
  fetchRetailers,
  fetchSrBrands,
  fetchSrProfiles,
  fetchSrUsers,
  isRetailerApprover,
  isRetailerReader,
  openingDueTotalsPerSr,
  parseBrandsText,
  retailerOpeningDue,
  setRetailerApproval,
  setRetailerStatus,
  unassignRetailerSr,
  upsertRetailer,
  upsertSrProfile,
  validateAssignmentInput,
  validateRetailerInput,
  validateSrProfileInput,
  visibleAssignments,
  type Retailer,
  type RetailerInput,
  type RetailerSrAssignment,
  type SrUser,
} from "@/lib/retailers";
import { RetailerCreditSection } from "@/components/RetailerCreditSection";
import { ButtonPhoneRetailerSaleCard } from "@/components/ButtonPhoneSaleCards";
import { SrWorklistSection } from "@/components/SrWorklistSection";
import { SrIncomeStatementSection } from "@/components/SrIncomeStatementSection";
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
import { Textarea } from "@/components/ui/textarea";

export const Route = createFileRoute("/_authenticated/retailers")({
  head: () => ({ meta: [{ title: "Retailers — Dealer ERP" }] }),
  component: RetailersPage,
});

const FILTERS = ["all", "pending", "approved", "rejected", "active", "hold", "blocked"] as const;
type StatusFilter = (typeof FILTERS)[number];

const FILTER_LABELS: Record<StatusFilter, string> = {
  all: "All statuses",
  pending: "Pending approval",
  approved: "Approved",
  rejected: "Rejected",
  active: "Active",
  hold: "Hold",
  blocked: "Blocked",
};

function matchesFilter(r: Retailer, filter: StatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "pending" || filter === "approved" || filter === "rejected")
    return r.approval_status === filter;
  return r.status === filter;
}

function ApprovalBadge({ retailer }: { retailer: Retailer }) {
  const { t } = useT();
  if (retailer.approval_status === "approved")
    return (
      <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">{t("Approved")}</Badge>
    );
  if (retailer.approval_status === "rejected")
    return <Badge variant="destructive">{t("Rejected")}</Badge>;
  return (
    <Badge className="bg-amber-500 text-white hover:bg-amber-500">{t("Pending approval")}</Badge>
  );
}

function StatusBadge({ retailer }: { retailer: Retailer }) {
  const { t } = useT();
  if (retailer.status === "active") return <Badge variant="secondary">{t("Active")}</Badge>;
  if (retailer.status === "hold")
    return <Badge className="bg-amber-500 text-white hover:bg-amber-500">{t("Hold")}</Badge>;
  if (retailer.status === "blocked") return <Badge variant="destructive">{t("Blocked")}</Badge>;
  return <Badge variant="outline">{t("Pending")}</Badge>;
}

type FormState = Record<
  | "shop_name"
  | "owner_name"
  | "phone"
  | "email"
  | "area"
  | "address"
  | "trade_licence"
  | "nid"
  | "credit_limit"
  | "discount_pct"
  | "payment_days"
  | "notes",
  string
>;

const EMPTY_FORM: FormState = {
  shop_name: "",
  owner_name: "",
  phone: "",
  email: "",
  area: "",
  address: "",
  trade_licence: "",
  nid: "",
  credit_limit: "0",
  discount_pct: "0",
  payment_days: "0",
  notes: "",
};

function formFromRetailer(r: Retailer): FormState {
  return {
    shop_name: r.shop_name,
    owner_name: r.owner_name ?? "",
    phone: r.phone ?? "",
    email: r.email ?? "",
    area: r.area ?? "",
    address: r.address ?? "",
    trade_licence: r.trade_licence ?? "",
    nid: r.nid ?? "",
    credit_limit: String(r.credit_limit ?? 0),
    discount_pct: String(r.discount_pct ?? 0),
    payment_days: String(r.payment_days ?? 0),
    notes: r.notes ?? "",
  };
}

function RetailersPage() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const roles = me?.roles ?? [];
  const approver = isRetailerApprover(roles);
  const reader = isRetailerReader(roles);
  const isSrOnly = roles.includes("sr") && !reader;

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [formFor, setFormFor] = useState<Retailer | "new" | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [rejectFor, setRejectFor] = useState<Retailer | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [assignFor, setAssignFor] = useState<Retailer | null>(null);
  const [profileFor, setProfileFor] = useState<SrUser | null>(null);

  const retailersQuery = useQuery({ queryKey: ["retailers"], queryFn: fetchRetailers });
  const assignmentsQuery = useQuery({
    queryKey: ["retailer-assignments"],
    queryFn: fetchRetailerAssignments,
  });
  // SR directory + profiles are approver tools (assignment/profile dialogs);
  // an SR never needs them and RLS may not let them read other users.
  const srUsersQuery = useQuery({
    queryKey: ["sr-users"],
    queryFn: fetchSrUsers,
    enabled: reader,
    retry: false,
  });
  const srProfilesQuery = useQuery({
    queryKey: ["sr-profiles"],
    queryFn: fetchSrProfiles,
    enabled: approver,
    retry: false,
  });
  const srBrandsQuery = useQuery({
    queryKey: ["sr-brands"],
    queryFn: fetchSrBrands,
    enabled: approver,
    retry: false,
  });
  const brandsQuery = useQuery({
    queryKey: ["brand-names"],
    queryFn: fetchBrandNames,
    enabled: approver,
    retry: false,
  });

  const retailers = useMemo(() => retailersQuery.data ?? [], [retailersQuery.data]);
  // RLS already scopes an SR to their own rows; visibleAssignments is the
  // client-side belt-and-braces so another SR's row can never render.
  const assignments = useMemo(
    () => (me ? visibleAssignments(assignmentsQuery.data ?? [], me) : []),
    [assignmentsQuery.data, me],
  );
  const srUsers = useMemo(() => srUsersQuery.data ?? [], [srUsersQuery.data]);
  const srName = (userId: string): string => {
    if (me && userId === me.id) return me.full_name ?? me.email ?? t("Me");
    const user = srUsers.find((u) => u.id === userId);
    return user?.full_name ?? user?.email ?? t("SR");
  };
  const dueTotals = useMemo(() => openingDueTotalsPerSr(assignments), [assignments]);
  const pendingCount = retailers.filter((r) => r.approval_status === "pending").length;

  const shown = retailers.filter((r) => {
    if (!matchesFilter(r, filter)) return false;
    if (!search.trim()) return true;
    const mine = assignments.filter((a) => a.retailer_id === r.id);
    const haystack = [
      r.shop_name,
      r.owner_name ?? "",
      r.phone ?? "",
      r.area ?? "",
      ...mine.map((a) => `${a.brand} ${srName(a.sr_user_id)}`),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(search.trim().toLowerCase());
  });

  function refresh() {
    for (const key of ["retailers", "retailer-assignments", "sr-profiles", "sr-brands"])
      void qc.invalidateQueries({ queryKey: [key] });
  }

  async function run(key: string, action: () => Promise<void>, success: string) {
    setBusy(key);
    try {
      await action();
      toast.success(t(success));
      refresh();
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function saveRetailer() {
    const input: RetailerInput = {
      shop_name: form.shop_name,
      owner_name: form.owner_name,
      phone: form.phone,
      email: form.email,
      address: form.address,
      area: form.area,
      trade_licence: form.trade_licence,
      nid: form.nid,
      credit_limit: Number(form.credit_limit || 0),
      discount_pct: Number(form.discount_pct || 0),
      payment_days: Number(form.payment_days || 0),
      notes: form.notes,
    };
    const errors = validateRetailerInput(input);
    if (errors.length) {
      toast.error(errors.map((e) => t(e)).join(" · "));
      return;
    }
    const id = formFor === "new" || formFor === null ? null : formFor.id;
    const ok = await run(
      "save-retailer",
      async () => {
        await upsertRetailer(id, input);
      },
      "Retailer saved",
    );
    if (ok) setFormFor(null);
  }

  const field = (
    key: keyof FormState,
    label: string,
    props: { type?: string; inputMode?: "decimal" | "numeric" | "tel" | "email" } = {},
  ) => (
    <div className="space-y-1.5">
      <Label htmlFor={`retailer-${key}`}>{t(label)}</Label>
      <Input
        id={`retailer-${key}`}
        type={props.type ?? "text"}
        inputMode={props.inputMode}
        value={form[key]}
        onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
      />
    </div>
  );

  return (
    <div>
      <PageHeader title={t("Retailers")}>
        {approver && (
          <Button
            onClick={() => {
              setForm(EMPTY_FORM);
              setFormFor("new");
            }}
          >
            <Plus className="mr-1 h-4 w-4" /> {t("Add retailer")}
          </Button>
        )}
      </PageHeader>

      <p className="mb-4 text-sm text-muted-foreground">
        {isSrOnly
          ? t("Retailers assigned to you, with your brand and opening due for each.")
          : approver
            ? t("Dealer-house retailers: approve them, set credit terms and assign SRs by brand.")
            : t("Dealer-house retailers and their SR assignments (read-only).")}
        {approver && pendingCount > 0 && (
          <>
            {" "}
            <span className="font-medium text-amber-600 dark:text-amber-400">
              {pendingCount} {t("waiting for approval")}
            </span>
          </>
        )}
      </p>

      <div className="mb-4 flex flex-col gap-2 sm:flex-row">
        <Input
          className="bg-card sm:max-w-sm"
          aria-label={t("Search retailers")}
          placeholder={t("Search shop, owner, phone or area")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Select value={filter} onValueChange={(v) => setFilter(v as StatusFilter)}>
          <SelectTrigger className="bg-card sm:w-52" aria-label={t("Status")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {FILTERS.map((f) => (
              <SelectItem key={f} value={f}>
                {t(FILTER_LABELS[f])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <RecordExportButtons
          title="Retailer list"
          rows={shown.map((r) => ({
            Shop: r.shop_name,
            Owner: r.owner_name ?? "",
            Phone: r.phone ?? "",
            Area: r.area ?? "",
            Status: r.approval_status,
            "Credit limit": Number(r.credit_limit ?? 0),
            "Discount %": Number(r.discount_pct ?? 0),
            "Payment days": Number(r.payment_days ?? 0),
            "Opening due": retailerOpeningDue(assignments, r.id),
          }))}
        />
      </div>

      {(retailersQuery.error || assignmentsQuery.error) && (
        <p className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {t("Could not load retailers")}:{" "}
          {(retailersQuery.error ?? assignmentsQuery.error)?.message}
        </p>
      )}

      {approver && (
        <SrTeamSection
          srUsers={srUsers}
          profiles={srProfilesQuery.data ?? []}
          brands={srBrandsQuery.data ?? []}
          dueTotals={dueTotals}
          loadError={srUsersQuery.error}
          onEditProfile={setProfileFor}
        />
      )}

      {retailersQuery.isLoading ? (
        <p className="py-10 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : shown.length === 0 ? (
        <Card className="p-8 text-center text-sm text-muted-foreground">
          {retailers.length
            ? t("No retailers match this search.")
            : isSrOnly
              ? t("No retailers are assigned to you yet.")
              : t("No retailers yet.")}
        </Card>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {shown.map((r) => {
            const mine = assignments.filter((a) => a.retailer_id === r.id);
            const openingDue = retailerOpeningDue(assignments, r.id);
            return (
              <Card key={r.id} className="flex flex-col gap-3 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-semibold">{r.shop_name}</div>
                    {r.owner_name && (
                      <div className="flex items-center gap-1 text-sm text-muted-foreground">
                        <UserRound className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{r.owner_name}</span>
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap justify-end gap-1">
                    <ApprovalBadge retailer={r} />
                    <StatusBadge retailer={r} />
                  </div>
                </div>

                <div className="space-y-1 text-sm text-muted-foreground">
                  {r.phone && (
                    <div className="flex items-center gap-1.5">
                      <Phone className="h-3.5 w-3.5 shrink-0" />
                      <a className="hover:underline" href={`tel:${r.phone}`}>
                        {r.phone}
                      </a>
                    </div>
                  )}
                  {r.area && (
                    <div className="flex items-center gap-1.5">
                      <MapPin className="h-3.5 w-3.5 shrink-0" /> {r.area}
                    </div>
                  )}
                  <div>
                    {t("Credit limit")}{" "}
                    <span className="font-medium text-foreground">{taka(r.credit_limit)}</span>
                    {" · "}
                    {t("Discount")} {Number(r.discount_pct)}%{" · "}
                    {r.payment_days} {t("days")}
                  </div>
                  {openingDue > 0 && (
                    <div>
                      {t("Opening due")}{" "}
                      <span className="font-medium text-foreground">{taka(openingDue)}</span>
                    </div>
                  )}
                  {r.approval_status === "rejected" && r.rejection_reason && (
                    <div className="text-destructive">
                      {t("Rejection reason")}: {r.rejection_reason}
                    </div>
                  )}
                </div>

                <div className="space-y-1.5">
                  {mine.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t("No SR assigned")}</p>
                  ) : (
                    mine.map((a) => (
                      <div
                        key={a.id}
                        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md bg-muted/60 px-2.5 py-1.5 text-sm"
                      >
                        <Handshake className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="font-medium">{a.brand}</span>
                        <span className="text-muted-foreground">{srName(a.sr_user_id)}</span>
                        <span className="ml-auto">{taka(a.opening_due)}</span>
                        {!a.active && <Badge variant="outline">{t("Inactive")}</Badge>}
                      </div>
                    ))
                  )}
                </div>

                {approver && (
                  <div className="mt-auto flex flex-wrap gap-1.5 border-t pt-3">
                    {r.approval_status !== "approved" && (
                      <Button
                        size="sm"
                        disabled={busy !== null}
                        onClick={() =>
                          void run(
                            `approve-${r.id}`,
                            () => setRetailerApproval(r.id, true, null),
                            "Retailer approved",
                          )
                        }
                      >
                        {t("Approve")}
                      </Button>
                    )}
                    {r.approval_status === "pending" && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-destructive"
                        disabled={busy !== null}
                        onClick={() => {
                          setRejectReason("");
                          setRejectFor(r);
                        }}
                      >
                        {t("Reject")}
                      </Button>
                    )}
                    {r.status !== "active" && r.approval_status === "approved" && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={() =>
                          void run(
                            `status-${r.id}`,
                            () => setRetailerStatus(r.id, "active"),
                            "Retailer status updated",
                          )
                        }
                      >
                        {t("Activate")}
                      </Button>
                    )}
                    {r.status === "active" && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={() =>
                          void run(
                            `status-${r.id}`,
                            () => setRetailerStatus(r.id, "hold"),
                            "Retailer status updated",
                          )
                        }
                      >
                        {t("Hold")}
                      </Button>
                    )}
                    {r.status !== "blocked" && r.approval_status === "approved" && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-destructive"
                        disabled={busy !== null}
                        onClick={() => {
                          if (!window.confirm(`${t("Block this retailer?")} ${r.shop_name}`))
                            return;
                          void run(
                            `status-${r.id}`,
                            () => setRetailerStatus(r.id, "blocked"),
                            "Retailer status updated",
                          );
                        }}
                      >
                        {t("Block")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setForm(formFromRetailer(r));
                        setFormFor(r);
                      }}
                    >
                      <Pencil className="mr-1 h-3.5 w-3.5" /> {t("Edit")}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => setAssignFor(r)}>
                      <Handshake className="mr-1 h-3.5 w-3.5" /> {t("Assignments")}
                    </Button>
                    {isSuperAdminRole(roles) && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-destructive"
                        disabled={busy !== null}
                        onClick={() => {
                          if (
                            !window.confirm(
                              `${t("Delete this retailer permanently?")} ${r.shop_name}`,
                            )
                          )
                            return;
                          const reason = window.prompt(t("Reason for deleting this retailer"));
                          if (!reason?.trim()) return;
                          void run(
                            `delete-${r.id}`,
                            () => deleteRetailerRecord(r.id, reason),
                            "Retailer deleted",
                          );
                        }}
                      >
                        {t("Delete")}
                      </Button>
                    )}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}

      {/* Phase 2+3: credit sales, collections, statement, ageing, commission */}
      {(reader || isSrOnly) && (
        <div className="mt-4">
          <CollapsibleSection
            page="retailers"
            section="credit"
            title={t("Retailer credit & collections")}
          >
            <RetailerCreditSection
              retailers={retailers}
              assignments={assignments}
              me={me ? { id: me.id, roles: me.roles } : null}
              srName={srName}
              approver={approver}
              reader={reader}
            />
          </CollapsibleSection>
        </div>
      )}

      {(reader || isSrOnly) && (
        <div className="mt-4">
          <ButtonPhoneRetailerSaleCard
            assignments={assignments}
            retailers={retailers}
            srName={srName}
          />
        </div>
      )}

      {(reader || isSrOnly) && (
        <div className="mt-4">
          <CollapsibleSection page="retailers" section="sr-income" title={t("SR income statement")}>
            <SrIncomeStatementSection
              me={me ? { id: me.id, roles: me.roles } : null}
              srUsers={srUsers}
            />
          </CollapsibleSection>
        </div>
      )}

      {(reader || isSrOnly) && (
        <div className="mt-4">
          <CollapsibleSection page="retailers" section="sr-worklist" title={t("SR worklist")}>
            <SrWorklistSection
              me={me ? { id: me.id, roles: me.roles } : null}
              srName={srName}
              approver={approver}
              reader={reader || isSrOnly}
            />
          </CollapsibleSection>
        </div>
      )}

      {/* Create / edit retailer */}
      <Dialog open={formFor !== null} onOpenChange={(open) => !open && setFormFor(null)}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t(formFor === "new" ? "Add retailer" : "Edit retailer")}</DialogTitle>
            <DialogDescription>
              {formFor === "new"
                ? t("A new retailer starts as pending approval.")
                : formFor && formFor.approval_status === "approved"
                  ? t(
                      "Editing the credit terms of an approved retailer sends it back for approval.",
                    )
                  : t("Dealer-house retailer details and credit terms.")}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            {field("shop_name", "Shop name")}
            {field("owner_name", "Owner name")}
            {field("phone", "Phone", { type: "tel", inputMode: "tel" })}
            {field("email", "Email", { type: "email", inputMode: "email" })}
            {field("area", "Area")}
            {field("trade_licence", "Trade licence")}
            {field("nid", "NID")}
            {field("credit_limit", "Credit limit (৳)", { type: "number", inputMode: "decimal" })}
            {field("discount_pct", "Discount %", { type: "number", inputMode: "decimal" })}
            {field("payment_days", "Payment days", { type: "number", inputMode: "numeric" })}
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="retailer-address">{t("Address")}</Label>
              <Textarea
                id="retailer-address"
                rows={2}
                value={form.address}
                onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))}
              />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="retailer-notes">{t("Notes")}</Label>
              <Textarea
                id="retailer-notes"
                rows={2}
                value={form.notes}
                onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
              />
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setFormFor(null)}>
              {t("Cancel")}
            </Button>
            <Button disabled={busy !== null} onClick={() => void saveRetailer()}>
              {t("Save")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Reject with reason */}
      <Dialog open={rejectFor !== null} onOpenChange={(open) => !open && setRejectFor(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t("Reject retailer")} — {rejectFor?.shop_name}
            </DialogTitle>
            <DialogDescription>
              {t("The retailer stays on record as rejected, with this reason.")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="reject-reason">{t("Rejection reason")}</Label>
            <Textarea
              id="reject-reason"
              rows={3}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setRejectFor(null)}>
              {t("Cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={busy !== null || !rejectFor}
              onClick={async () => {
                if (!rejectFor) return;
                const ok = await run(
                  `reject-${rejectFor.id}`,
                  () => setRetailerApproval(rejectFor.id, false, rejectReason),
                  "Retailer rejected",
                );
                if (ok) setRejectFor(null);
              }}
            >
              {t("Reject")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Assignment manager */}
      {assignFor && (
        <AssignmentDialog
          retailer={assignFor}
          assignments={assignments.filter((a) => a.retailer_id === assignFor.id)}
          srUsers={srUsers}
          srName={srName}
          brandNames={brandsQuery.data ?? []}
          busy={busy}
          run={run}
          onClose={() => setAssignFor(null)}
        />
      )}

      {/* SR profile editor */}
      {profileFor && (
        <SrProfileDialog
          srUser={profileFor}
          profile={(srProfilesQuery.data ?? []).find((p) => p.user_id === profileFor.id) ?? null}
          brands={(srBrandsQuery.data ?? [])
            .filter((b) => b.user_id === profileFor.id)
            .map((b) => b.brand)}
          busy={busy}
          run={run}
          onClose={() => setProfileFor(null)}
        />
      )}
    </div>
  );
}

function SrTeamSection({
  srUsers,
  profiles,
  brands,
  dueTotals,
  loadError,
  onEditProfile,
}: {
  srUsers: SrUser[];
  profiles: {
    user_id: string;
    territory: string | null;
    commission_pct: number;
    active: boolean;
  }[];
  brands: { user_id: string; brand: string }[];
  dueTotals: Map<string, number>;
  loadError: Error | null;
  onEditProfile: (user: SrUser) => void;
}) {
  const { t } = useT();
  return (
    <Card className="mb-4 p-4">
      <h2 className="mb-2 font-semibold">{t("SR team")}</h2>
      {loadError ? (
        <p className="text-sm text-destructive">
          {t("Could not load SR users")}: {loadError.message}
        </p>
      ) : srUsers.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t("No SR users yet. Give a user the SR role in Users first.")}
        </p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {srUsers.map((user) => {
            const profile = profiles.find((p) => p.user_id === user.id);
            const userBrands = brands.filter((b) => b.user_id === user.id).map((b) => b.brand);
            return (
              <div key={user.id} className="rounded-md border p-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-medium">
                    {user.full_name ?? user.email ?? t("SR")}
                  </span>
                  {profile && !profile.active && <Badge variant="outline">{t("Inactive")}</Badge>}
                </div>
                <div className="mt-1 space-y-0.5 text-muted-foreground">
                  {profile?.territory && (
                    <div>
                      {t("Territory")}: {profile.territory}
                    </div>
                  )}
                  {profile && (
                    <div>
                      {t("Commission")} {Number(profile.commission_pct)}%
                    </div>
                  )}
                  {userBrands.length > 0 && <div>{userBrands.join(", ")}</div>}
                  <div>
                    {t("Opening due total")}{" "}
                    <span className="font-medium text-foreground">
                      {taka(dueTotals.get(user.id) ?? 0)}
                    </span>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-2"
                  onClick={() => onEditProfile(user)}
                >
                  <Pencil className="mr-1 h-3.5 w-3.5" /> {t("Edit SR profile")}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

function AssignmentDialog({
  retailer,
  assignments,
  srUsers,
  srName,
  brandNames,
  busy,
  run,
  onClose,
}: {
  retailer: Retailer;
  assignments: RetailerSrAssignment[];
  srUsers: SrUser[];
  srName: (userId: string) => string;
  brandNames: string[];
  busy: string | null;
  run: (key: string, action: () => Promise<void>, success: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useT();
  const [srId, setSrId] = useState("");
  const [brand, setBrand] = useState("");
  const [openingDue, setOpeningDue] = useState("0");

  async function addAssignment() {
    if (!srId) {
      toast.error(t("Select an SR"));
      return;
    }
    const due = Number(openingDue || 0);
    const errors = validateAssignmentInput({ brand, opening_due: due });
    if (errors.length) {
      toast.error(errors.map((e) => t(e)).join(" · "));
      return;
    }
    await run(
      "assign-sr",
      async () => {
        await assignRetailerSr(retailer.id, srId, brand, due);
      },
      "Assignment saved",
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t("Assignments")} — {retailer.shop_name}
          </DialogTitle>
          <DialogDescription>
            {t("One SR per brand. Assigning the same SR and brand again updates the opening due.")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-1.5">
          {assignments.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("No SR assigned")}</p>
          ) : (
            assignments.map((a) => (
              <div
                key={a.id}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-muted/60 px-2.5 py-1.5 text-sm"
              >
                <span className="font-medium">{a.brand}</span>
                <span className="text-muted-foreground">{srName(a.sr_user_id)}</span>
                <span>{taka(a.opening_due)}</span>
                {!a.active && <Badge variant="outline">{t("Inactive")}</Badge>}
                {a.active && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-auto text-destructive"
                    disabled={busy !== null}
                    onClick={() => {
                      if (!window.confirm(t("Remove this assignment?"))) return;
                      void run(
                        `unassign-${a.id}`,
                        () => unassignRetailerSr(a.id),
                        "Assignment removed",
                      );
                    }}
                  >
                    {t("Remove")}
                  </Button>
                )}
              </div>
            ))
          )}
        </div>

        <div className="grid gap-3 border-t pt-3">
          <div className="space-y-1.5">
            <Label htmlFor="assign-sr">{t("SR")}</Label>
            <Select value={srId} onValueChange={setSrId}>
              <SelectTrigger id="assign-sr">
                <SelectValue placeholder={t("Select an SR")} />
              </SelectTrigger>
              <SelectContent>
                {srUsers.map((user) => (
                  <SelectItem key={user.id} value={user.id}>
                    {user.full_name ?? user.email ?? user.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {srUsers.length === 0 && (
              <p className="text-sm text-muted-foreground">
                {t("No SR users yet. Give a user the SR role in Users first.")}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="assign-brand">{t("Brand")}</Label>
            <Input
              id="assign-brand"
              list="retailer-brand-names"
              value={brand}
              onChange={(e) => setBrand(e.target.value)}
              placeholder={t("Brand name")}
            />
            <datalist id="retailer-brand-names">
              {brandNames.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="assign-opening-due">{t("Opening due (৳)")}</Label>
            <Input
              id="assign-opening-due"
              type="number"
              inputMode="decimal"
              value={openingDue}
              onChange={(e) => setOpeningDue(e.target.value)}
            />
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t("Close")}
          </Button>
          <Button disabled={busy !== null} onClick={() => void addAssignment()}>
            {t("Assign SR")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SrProfileDialog({
  srUser,
  profile,
  brands,
  busy,
  run,
  onClose,
}: {
  srUser: SrUser;
  profile: { territory: string | null; commission_pct: number; active: boolean } | null;
  brands: string[];
  busy: string | null;
  run: (key: string, action: () => Promise<void>, success: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useT();
  const [territory, setTerritory] = useState(profile?.territory ?? "");
  const [commission, setCommission] = useState(String(profile?.commission_pct ?? 0));
  const [brandsText, setBrandsText] = useState(brands.join(", "));
  const [active, setActive] = useState(profile?.active ?? true);

  async function save() {
    const input = {
      territory,
      commission_pct: Number(commission || 0),
      brands: parseBrandsText(brandsText),
      active,
    };
    const errors = validateSrProfileInput(input);
    if (errors.length) {
      toast.error(errors.map((e) => t(e)).join(" · "));
      return;
    }
    const ok = await run(
      "save-sr-profile",
      () => upsertSrProfile(srUser.id, input),
      "SR profile saved",
    );
    if (ok) onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t("Edit SR profile")} — {srUser.full_name ?? srUser.email ?? t("SR")}
          </DialogTitle>
          <DialogDescription>
            {t("Territory, commission and the brands this SR works with.")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="sr-territory">{t("Territory")}</Label>
            <Input
              id="sr-territory"
              value={territory}
              onChange={(e) => setTerritory(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="sr-commission">{t("Commission %")}</Label>
            <Input
              id="sr-commission"
              type="number"
              inputMode="decimal"
              value={commission}
              onChange={(e) => setCommission(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="sr-brands">{t("Brands (comma separated)")}</Label>
            <Textarea
              id="sr-brands"
              rows={2}
              value={brandsText}
              onChange={(e) => setBrandsText(e.target.value)}
            />
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
            {t("SR is active")}
          </label>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button disabled={busy !== null} onClick={() => void save()}>
            {t("Save")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
