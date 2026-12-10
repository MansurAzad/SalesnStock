import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ScanButton } from "@/components/BarcodeScanner";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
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
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { canAccessMenu, useMe } from "@/lib/erp";
import { askDeleteReason, invalidateAfterCrud, isSuperAdmin } from "@/lib/full-crud-phase1";
import { deleteServiceCase, isDeletableServiceCase } from "@/lib/full-crud-phase6";
import { useT } from "@/lib/i18n";
import { fetchAllPages } from "@/lib/paginated-query";
import { nextServiceStatuses } from "@/lib/service-workflow";
import { cn } from "@/lib/utils";

type WarrantyLookup = Database["public"]["Functions"]["lookup_device_warranty"]["Returns"][number];
type ServiceEvent = Database["public"]["Tables"]["service_case_events"]["Row"];

const STATUS_LABELS: Record<string, string> = {
  received: "Received",
  diagnosing: "Diagnosing",
  waiting_parts: "Waiting for parts",
  repairing: "Repairing",
  ready: "Ready for customer",
  handed_over: "Handed over",
  cancelled: "Cancelled",
};

const CASE_TYPE_LABELS = {
  repair: "Device repair",
  warranty_claim: "Warranty claim",
} as const;

const CLAIM_LABELS: Record<string, string> = {
  not_applicable: "Not applicable",
  pending: "Pending",
  approved: "Approved",
  denied: "Denied",
};

export const Route = createFileRoute("/_authenticated/service")({
  head: () => ({ meta: [{ title: "IMEI service history — Dealer ERP" }] }),
  validateSearch: (search: Record<string, unknown>) => ({
    imei: typeof search["imei"] === "string" ? search["imei"] : undefined,
  }),
  component: ServiceHistory,
});

function ServiceHistory() {
  const { imei: searchImei } = Route.useSearch();
  const { t } = useT();
  const { data: me } = useMe();
  const queryClient = useQueryClient();
  const [branchId, setBranchId] = useState("");
  const [imei, setImei] = useState(searchImei ?? "");
  const [lookup, setLookup] = useState<WarrantyLookup | null>(null);
  const [searching, setSearching] = useState(false);
  const autoSearchRef = useRef<string | null>(null);
  const [caseType, setCaseType] = useState("repair");
  const [issue, setIssue] = useState("");
  const [contactName, setContactName] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [expectedReturnDate, setExpectedReturnDate] = useState("");
  const [opening, setOpening] = useState(false);
  const [selectedCaseId, setSelectedCaseId] = useState("");
  const [nextStatus, setNextStatus] = useState("");
  const [claimDecision, setClaimDecision] = useState("");
  const [progressNote, setProgressNote] = useState("");
  const [diagnosis, setDiagnosis] = useState("");
  const [resolution, setResolution] = useState("");
  const [handoverTo, setHandoverTo] = useState("");
  const [handoverPhone, setHandoverPhone] = useState("");
  const [savingProgress, setSavingProgress] = useState(false);
  const [deletingCase, setDeletingCase] = useState(false);

  const canOperate =
    !!me &&
    (me.canWriteHq ||
      (!!me.branch_id &&
        me.roles.some((role) => ["branch_manager", "sales", "accountant"].includes(role))));
  const branchFilter = branchId && branchId !== "all" ? branchId : null;

  const searchDevice = useCallback(
    async (value = imei) => {
      const query = value.trim();
      if (!query) {
        toast.error(t("Enter an IMEI to search"));
        return;
      }
      setSearching(true);
      setLookup(null);
      setSelectedCaseId("");
      try {
        const { data, error } = await supabase.rpc("lookup_device_warranty", {
          _imei: query,
          _branch: branchFilter,
        });
        if (error) {
          toast.error(error.message);
          return;
        }
        const device = data?.[0];
        if (!device) {
          toast.error(t("No accessible sold device was found for this IMEI"));
          return;
        }
        setImei(query);
        setLookup(device);
        setContactName(device.customer_name ?? "");
        setContactPhone(device.customer_phone ?? "");
        setCaseType("repair");
        setIssue("");
        setExpectedReturnDate("");
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setSearching(false);
      }
    },
    [branchFilter, imei, t],
  );

  useEffect(() => {
    const query = searchImei?.trim();
    if (!query || !branchId) return;
    const key = JSON.stringify([query, branchFilter]);
    if (autoSearchRef.current === key) return;
    autoSearchRef.current = key;
    setImei(query);
    void searchDevice(query);
  }, [branchFilter, branchId, searchDevice, searchImei]);

  const {
    data: cases = [],
    error: casesError,
    isLoading: casesLoading,
  } = useQuery({
    queryKey: ["service-cases", lookup?.item_id],
    enabled: !!lookup,
    queryFn: async () => {
      if (!lookup) return [];
      return fetchAllPages(
        supabase
          .from("service_cases")
          .select("*")
          .eq("item_id", lookup.item_id)
          .order("created_at", { ascending: false }),
      );
    },
  });

  const selectedCase = useMemo(
    () => cases.find((serviceCase) => serviceCase.id === selectedCaseId) ?? null,
    [cases, selectedCaseId],
  );
  const { data: events = [], error: eventsError } = useQuery({
    queryKey: ["service-case-events", selectedCaseId],
    enabled: !!selectedCaseId,
    queryFn: async () => {
      return fetchAllPages(
        supabase
          .from("service_case_events")
          .select("*")
          .eq("case_id", selectedCaseId)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true }),
      );
    },
  });

  useEffect(() => {
    if (!cases.length) {
      setSelectedCaseId("");
      return;
    }
    const firstCase = cases[0];
    if (firstCase && !cases.some((serviceCase) => serviceCase.id === selectedCaseId)) {
      setSelectedCaseId(firstCase.id);
    }
  }, [cases, selectedCaseId]);

  useEffect(() => {
    if (!selectedCase) {
      setNextStatus("");
      setClaimDecision("");
      setDiagnosis("");
      setResolution("");
      setHandoverTo("");
      setHandoverPhone("");
      setProgressNote("");
      return;
    }
    setNextStatus(selectedCase.status);
    setClaimDecision(selectedCase.claim_decision);
    setDiagnosis(selectedCase.diagnosis ?? "");
    setResolution(selectedCase.resolution ?? "");
    setHandoverTo("");
    setHandoverPhone("");
    setProgressNote("");
  }, [selectedCase]);

  async function openCase() {
    if (!lookup || !canOperate) return;
    if (!issue.trim()) {
      toast.error(t("Describe the issue before opening a case"));
      return;
    }
    if (!contactName.trim() || !contactPhone.trim()) {
      toast.error(t("Contact name and phone are required"));
      return;
    }
    setOpening(true);
    try {
      const { data, error } = await supabase.rpc("create_service_case", {
        _imei: lookup.imei,
        _case_type: caseType,
        _issue: issue.trim(),
        _contact_name: contactName.trim(),
        _contact_phone: contactPhone.trim(),
        _expected_return_date: expectedReturnDate || null,
        _branch: branchFilter,
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      toast.success(t("Service case opened"));
      setIssue("");
      await queryClient.invalidateQueries({ queryKey: ["service-cases", lookup.item_id] });
      setSelectedCaseId(data);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setOpening(false);
    }
  }

  async function saveProgress() {
    if (!selectedCase || !canOperate) return;
    const states = nextServiceStatuses(selectedCase.status);
    if (!states.includes(nextStatus as (typeof states)[number])) {
      toast.error(t("Choose a valid next service status"));
      return;
    }
    if (nextStatus === "handed_over" && !handoverTo.trim()) {
      toast.error(t("Record who received the device"));
      return;
    }
    if (nextStatus === "cancelled" && !progressNote.trim()) {
      toast.error(t("A reason is required to cancel a service case"));
      return;
    }
    setSavingProgress(true);
    try {
      const { error } = await supabase.rpc("update_service_case", {
        _case: selectedCase.id,
        _next_status: nextStatus,
        _claim_decision: selectedCase.case_type === "warranty_claim" ? claimDecision : null,
        _note: progressNote || null,
        _diagnosis: diagnosis || null,
        _resolution: resolution || null,
        _handover_to: handoverTo || null,
        _handover_phone: handoverPhone || null,
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      toast.success(t("Service history updated"));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["service-cases", lookup?.item_id] }),
        queryClient.invalidateQueries({ queryKey: ["service-case-events", selectedCase.id] }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingProgress(false);
    }
  }

  const activeStatuses = ["received", "diagnosing", "waiting_parts", "repairing", "ready"];
  const hasActiveCase = cases.some((serviceCase) => activeStatuses.includes(serviceCase.status));

  /**
   * 0079: delete an open service case (Super Admin only — the RPC
   * enforces the same gate server-side). Its events cascade; the sale
   * itself is untouched, so this also unblocks delete_sale, which
   * refuses while a service case exists (0045).
   */
  async function deleteCase() {
    if (!selectedCase || deletingCase) return;
    const reason = askDeleteReason(
      `Delete this service case (${selectedCase.imei})? Its history is permanently deleted.`,
      `Reason for deleting this service case?`,
    );
    if (reason === null) return;
    setDeletingCase(true);
    try {
      await deleteServiceCase(selectedCase.id, reason);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the service case");
      return;
    } finally {
      setDeletingCase(false);
    }
    toast.success(t("Service case deleted"));
    setSelectedCaseId("");
    // H-1: the case list (and the sale it blocked) go stale, as does
    // the audit log.
    void invalidateAfterCrud(queryClient);
  }
  const allowedStatuses = selectedCase ? nextServiceStatuses(selectedCase.status) : [];
  const canSubmitProgress =
    !!selectedCase &&
    allowedStatuses.includes(nextStatus as (typeof allowedStatuses)[number]) &&
    (nextStatus !== "handed_over" || !!handoverTo.trim()) &&
    (nextStatus !== "ready" || !!resolution.trim() || !!selectedCase.resolution?.trim()) &&
    (nextStatus !== "cancelled" || !!progressNote.trim()) &&
    (nextStatus !== selectedCase.status ||
      claimDecision !== selectedCase.claim_decision ||
      !!progressNote.trim() ||
      diagnosis !== (selectedCase.diagnosis ?? "") ||
      resolution !== (selectedCase.resolution ?? ""));

  return (
    <div className="space-y-4">
      <PageHeader title={t("IMEI service history")}>
        <BranchPicker
          value={branchId}
          onChange={(value) => {
            setBranchId(value);
            setLookup(null);
          }}
          allowAll
        />
      </PageHeader>
      <Card className="space-y-3 p-4">
        <div>
          <h2 className="font-semibold">{t("Find a sold device")}</h2>
          <p className="text-sm text-muted-foreground">
            {t("Search an IMEI to see its sale, customer, warranty and service history.")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Input
            aria-label={t("Scan or type IMEI")}
            className="min-w-52 flex-1 font-mono"
            placeholder={t("Scan or type IMEI")}
            value={imei}
            onChange={(event) => {
              setImei(event.target.value);
              setLookup(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") void searchDevice();
            }}
          />
          <ScanButton
            label={t("Scan IMEI")}
            onScan={(value) => {
              setImei(value);
              void searchDevice(value);
            }}
          />
          <Button onClick={() => void searchDevice()} disabled={searching || !imei.trim()}>
            {searching ? t("Searching…") : t("Search")}
          </Button>
        </div>
      </Card>

      {lookup && (
        <>
          <Card className="space-y-4 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">{lookup.product_label}</h2>
                <Link
                  to="/imei/$imei"
                  params={{ imei: lookup.imei }}
                  className="font-mono text-sm text-primary hover:underline"
                >
                  {lookup.imei}
                </Link>
              </div>
              <Badge variant={lookup.warranty_status === "active" ? "default" : "outline"}>
                {t(warrantyStatusLabel(lookup.warranty_status))}
              </Badge>
            </div>
            <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
              {me && canAccessMenu("sales", me) ? (
                <div className="min-w-0">
                  <div className="text-xs text-muted-foreground">{t("Invoice")}</div>
                  <Link
                    to="/receipt/$saleId"
                    params={{ saleId: lookup.sale_id }}
                    className="break-words font-medium text-primary hover:underline"
                  >
                    {lookup.invoice_no}
                  </Link>
                </div>
              ) : (
                <Info label={t("Invoice")} value={lookup.invoice_no} />
              )}
              <Info label={t("Sale date")} value={lookup.sale_date} />
              {lookup.customer_id &&
              lookup.customer_name &&
              me &&
              canAccessMenu("customers", me) ? (
                <div className="min-w-0">
                  <div className="text-xs text-muted-foreground">{t("Customer")}</div>
                  <Link
                    to="/customers/$customerId"
                    params={{ customerId: lookup.customer_id }}
                    className="break-words font-medium text-primary hover:underline"
                  >
                    {lookup.customer_name}
                  </Link>
                </div>
              ) : (
                <Info label={t("Customer")} value={lookup.customer_name ?? "—"} />
              )}
              <Info label={t("Phone")} value={lookup.customer_phone ?? "—"} />
              <Info label={t("Warranty starts")} value={lookup.warranty_start ?? "—"} />
              <Info label={t("Warranty ends")} value={lookup.warranty_end ?? "—"} />
              <Info
                label={t("Warranty duration")}
                value={
                  lookup.warranty_months === null
                    ? t("Not recorded")
                    : lookup.warranty_months === 0
                      ? t("Not configured")
                      : `${lookup.warranty_months} ${t("months")}`
                }
              />
            </div>
            {lookup.warranty_status === "not_recorded" && (
              <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
                {t(
                  "This historical sale predates warranty tracking. Its warranty was not backfilled.",
                )}
              </p>
            )}
          </Card>

          <Card className="space-y-3 p-4">
            <div>
              <h2 className="font-semibold">{t("Open a service case")}</h2>
              <p className="text-sm text-muted-foreground">
                {t(
                  "Warranty duration is snapshotted at sale; later product-policy changes do not alter this device.",
                )}
              </p>
            </div>
            {!canOperate ? (
              <p className="text-sm text-muted-foreground">
                {t("You have read-only service history access.")}
              </p>
            ) : hasActiveCase ? (
              <p className="text-sm text-muted-foreground">
                {t("This device already has an active service case.")}
              </p>
            ) : (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label>{t("Case type")}</Label>
                    <Select value={caseType} onValueChange={setCaseType}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="repair">{t(CASE_TYPE_LABELS["repair"])}</SelectItem>
                        {lookup.warranty_status === "active" && (
                          <SelectItem value="warranty_claim">
                            {t(CASE_TYPE_LABELS["warranty_claim"])}
                          </SelectItem>
                        )}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="service-return-date">
                      {t("Expected return date (optional)")}
                    </Label>
                    <Input
                      id="service-return-date"
                      type="date"
                      value={expectedReturnDate}
                      onChange={(event) => setExpectedReturnDate(event.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="service-contact-name">{t("Customer / contact name")}</Label>
                    <Input
                      id="service-contact-name"
                      value={contactName}
                      onChange={(event) => setContactName(event.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="service-contact-phone">{t("Contact phone")}</Label>
                    <Input
                      id="service-contact-phone"
                      value={contactPhone}
                      onChange={(event) => setContactPhone(event.target.value)}
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="service-issue">{t("Reported issue")}</Label>
                  <Textarea
                    id="service-issue"
                    maxLength={4000}
                    value={issue}
                    onChange={(event) => setIssue(event.target.value)}
                  />
                </div>
                <Button onClick={() => void openCase()} disabled={opening || !issue.trim()}>
                  {opening ? t("Opening case…") : t("Open service case")}
                </Button>
              </>
            )}
          </Card>

          <section className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
            <Card className="space-y-3 p-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-semibold">{t("Service case history")}</h2>
                {casesLoading && (
                  <span className="text-xs text-muted-foreground">{t("Loading…")}</span>
                )}
              </div>
              {casesError && (
                <p className="text-sm text-destructive">
                  {t("Could not load service cases")}: {casesError.message}
                </p>
              )}
              {cases.length === 0 && !casesLoading ? (
                <p className="text-sm text-muted-foreground">
                  {t("No service cases recorded for this device.")}
                </p>
              ) : (
                <div className="space-y-2">
                  {cases.map((serviceCase) => (
                    <button
                      key={serviceCase.id}
                      type="button"
                      onClick={() => setSelectedCaseId(serviceCase.id)}
                      className={cn(
                        "w-full rounded-md border p-3 text-left hover:bg-muted/50",
                        selectedCaseId === serviceCase.id && "border-primary bg-primary/5",
                      )}
                    >
                      <span className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">
                          {t(caseTypeLabel(serviceCase.case_type))}
                        </span>
                        <Badge
                          variant={serviceCase.status === "handed_over" ? "outline" : "secondary"}
                        >
                          {t(STATUS_LABELS[serviceCase.status] ?? serviceCase.status)}
                        </Badge>
                      </span>
                      <span className="mt-1 block text-xs text-muted-foreground">
                        {dateTime(serviceCase.created_at)} · {t("Claim")}:{" "}
                        {t(CLAIM_LABELS[serviceCase.claim_decision] ?? serviceCase.claim_decision)}
                      </span>
                      <span className="mt-1 line-clamp-2 block text-sm">{serviceCase.issue}</span>
                    </button>
                  ))}
                </div>
              )}
            </Card>

            <Card className="space-y-4 p-4">
              {!selectedCase ? (
                <p className="text-sm text-muted-foreground">
                  {t("Select a service case to view its updates.")}
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="font-semibold">{t("Case progress")}</h2>
                      <p className="text-sm text-muted-foreground">
                        {t(STATUS_LABELS[selectedCase.status] ?? selectedCase.status)}
                      </p>
                    </div>
                    {selectedCase.case_type === "warranty_claim" && (
                      <Badge variant="outline">
                        {t("Claim")}:{" "}
                        {t(
                          CLAIM_LABELS[selectedCase.claim_decision] ?? selectedCase.claim_decision,
                        )}
                      </Badge>
                    )}
                    {isSuperAdmin(me) && isDeletableServiceCase(selectedCase) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive"
                        disabled={deletingCase}
                        onClick={() => void deleteCase()}
                      >
                        {t("Delete service case")}
                      </Button>
                    )}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Info
                      label={t("Received from")}
                      value={`${selectedCase.contact_name} · ${selectedCase.contact_phone}`}
                    />
                    <Info
                      label={t("Expected return date")}
                      value={selectedCase.expected_return_date ?? "—"}
                    />
                    {selectedCase.handed_over_at && (
                      <Info
                        label={t("Handed over to")}
                        value={`${selectedCase.handed_over_to ?? "—"}${selectedCase.handed_over_phone ? ` · ${selectedCase.handed_over_phone}` : ""}`}
                      />
                    )}
                  </div>
                  {eventsError && (
                    <p className="text-sm text-destructive">
                      {t("Could not load service history")}: {eventsError.message}
                    </p>
                  )}
                  <div className="space-y-2 border-l pl-4">
                    {events.map((event) => (
                      <EventRow key={event.id} event={event} t={t} />
                    ))}
                    {events.length === 0 && !eventsError && (
                      <p className="text-sm text-muted-foreground">
                        {t("No event history available.")}
                      </p>
                    )}
                  </div>
                  {canOperate && !["handed_over", "cancelled"].includes(selectedCase.status) && (
                    <div className="space-y-3 border-t pt-4">
                      <h3 className="font-medium">{t("Record progress or handover")}</h3>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1">
                          <Label>{t("Status")}</Label>
                          <Select value={nextStatus} onValueChange={setNextStatus}>
                            <SelectTrigger>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {allowedStatuses.map((status) => (
                                <SelectItem key={status} value={status}>
                                  {t(STATUS_LABELS[status] ?? status)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        {selectedCase.case_type === "warranty_claim" && (
                          <div className="space-y-1">
                            <Label>{t("Warranty claim decision")}</Label>
                            <Select value={claimDecision} onValueChange={setClaimDecision}>
                              <SelectTrigger>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {(selectedCase.claim_decision === "pending"
                                  ? ["pending", "approved", "denied"]
                                  : [selectedCase.claim_decision]
                                ).map((decision) => (
                                  <SelectItem key={decision} value={decision}>
                                    {t(CLAIM_LABELS[decision] ?? decision)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        )}
                        <div className="space-y-1">
                          <Label htmlFor="service-diagnosis">{t("Diagnosis")}</Label>
                          <Input
                            id="service-diagnosis"
                            value={diagnosis}
                            onChange={(event) => setDiagnosis(event.target.value)}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor="service-resolution">{t("Resolution")}</Label>
                          <Input
                            id="service-resolution"
                            value={resolution}
                            onChange={(event) => setResolution(event.target.value)}
                          />
                        </div>
                      </div>
                      {nextStatus === "handed_over" && (
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div className="space-y-1">
                            <Label htmlFor="service-handover-to">{t("Received by")}</Label>
                            <Input
                              id="service-handover-to"
                              value={handoverTo}
                              onChange={(event) => setHandoverTo(event.target.value)}
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="service-handover-phone">
                              {t("Receiver phone (optional)")}
                            </Label>
                            <Input
                              id="service-handover-phone"
                              value={handoverPhone}
                              onChange={(event) => setHandoverPhone(event.target.value)}
                            />
                          </div>
                        </div>
                      )}
                      <div className="space-y-1">
                        <Label htmlFor="service-progress-note">{t("Progress note")}</Label>
                        <Textarea
                          id="service-progress-note"
                          maxLength={4000}
                          value={progressNote}
                          onChange={(event) => setProgressNote(event.target.value)}
                        />
                      </div>
                      <Button
                        onClick={() => void saveProgress()}
                        disabled={savingProgress || !canSubmitProgress}
                      >
                        {savingProgress ? t("Saving…") : t("Save update")}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </Card>
          </section>
        </>
      )}
    </div>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="break-words font-medium">{value}</div>
    </div>
  );
}

function EventRow({ event, t }: { event: ServiceEvent; t: (value: string) => string }) {
  return (
    <div className="relative pb-3 last:pb-0">
      <span className="absolute -left-[1.3rem] top-1 h-2 w-2 rounded-full bg-primary" />
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="font-medium">
          {t(STATUS_LABELS[event.status_from ?? ""] ?? event.status_from ?? "Opened")}{" "}
          {event.status_from ? "→ " : ""}
          {t(STATUS_LABELS[event.status_to] ?? event.status_to)}
        </span>
        <time className="text-xs text-muted-foreground">{dateTime(event.created_at)}</time>
      </div>
      {(event.note || event.diagnosis || event.resolution || event.handover_to) && (
        <div className="mt-1 space-y-1 text-sm text-muted-foreground">
          {event.note && <p>{event.note}</p>}
          {event.diagnosis && (
            <p>
              {t("Diagnosis")}: {event.diagnosis}
            </p>
          )}
          {event.resolution && (
            <p>
              {t("Resolution")}: {event.resolution}
            </p>
          )}
          {event.handover_to && (
            <p>
              {t("Received by")}: {event.handover_to}
              {event.handover_phone ? ` · ${event.handover_phone}` : ""}
            </p>
          )}
          {event.claim_decision_from !== event.claim_decision_to && (
            <p>
              {t("Warranty claim decision")}:{" "}
              {t(CLAIM_LABELS[event.claim_decision_to] ?? event.claim_decision_to)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function warrantyStatusLabel(status: string) {
  const labels: Record<string, string> = {
    active: "Warranty active",
    expired: "Warranty expired",
    not_configured: "No warranty policy",
    not_recorded: "Warranty not recorded",
  };
  return labels[status] ?? status;
}

function caseTypeLabel(caseType: string) {
  if (caseType === "repair") return CASE_TYPE_LABELS.repair;
  if (caseType === "warranty_claim") return CASE_TYPE_LABELS.warranty_claim;
  return caseType;
}

function dateTime(value: string) {
  return new Date(value).toLocaleString();
}
