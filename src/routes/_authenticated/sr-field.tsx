import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/BranchPicker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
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
import { taka, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { useOnline } from "@/lib/offline";
import { fetchRetailerAssignments, fetchRetailers, fetchSrUsers } from "@/lib/retailers";
import { getSalesOrders } from "@/lib/sales-orders";
import { downloadXlsx } from "@/lib/xlsx";
import { PdfSheetsButton } from "@/components/ListTools";
import { supabase } from "@/integrations/supabase/client";
import {
  GPS_PRIVACY_NOTICE_BN,
  GPS_PRIVACY_NOTICE_EN,
  OUTCOME_LABELS,
  VISIT_OUTCOMES,
  WEEKDAY_LABELS,
  cancelSrVisit,
  canManageSrField,
  captureRetailerLocation,
  deleteSrRoute,
  deleteSrVisit,
  enqueueSrFieldAction,
  getCurrentCoords,
  getSrFieldDay,
  getSrFieldReports,
  getSrRoutes,
  isSrFieldReadOnly,
  linkSrVisit,
  mapLink,
  outcomeNeedsFollowUp,
  outcomeNeedsReason,
  recordSrLocationPoint,
  setSrRouteStops,
  srDayWhatsAppText,
  srRegisterNewRetailer,
  srReportExcelRows,
  srVisitCheckIn,
  srVisitCheckOut,
  srVisitExcelRows,
  srVisitPhotoSignedUrl,
  srWorkdayCheckIn,
  srWorkdayCheckOut,
  targetPct,
  updateSrVisit,
  uploadSrVisitPhoto,
  upsertSrFieldTarget,
  upsertSrRoute,
  validateVisitOutcome,
  type Coords,
  type SrDayRow,
  type SrVisit,
} from "@/lib/sr-field";

export const Route = createFileRoute("/_authenticated/sr-field")({
  head: () => ({ meta: [{ title: "SR field — Dealer ERP" }] }),
  component: SrFieldPage,
});

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const todayDhaka = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
const timeOf = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Dhaka",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(iso))
    : "—";

function SrFieldPage() {
  const { t, lang } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const online = useOnline();
  const roles = me?.roles ?? [];
  const manage = canManageSrField(roles);
  const readOnly = isSrFieldReadOnly(roles);
  const isSr = roles.includes("sr");
  const isSuper = roles.includes("super_admin");

  const [date, setDate] = useState(todayDhaka());
  const [srFilter, setSrFilter] = useState("all");
  const [busy, setBusy] = useState(false);
  const [showReports, setShowReports] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const dayQ = useQuery({
    queryKey: ["sr-field-day", date, srFilter],
    queryFn: () => getSrFieldDay(date, srFilter === "all" ? null : srFilter),
  });
  const routesQ = useQuery({
    queryKey: ["sr-routes", srFilter],
    queryFn: () => getSrRoutes(srFilter === "all" ? null : srFilter, null),
  });
  const reportsQ = useQuery({
    queryKey: ["sr-field-reports", from, to, srFilter],
    enabled: showReports,
    queryFn: () =>
      getSrFieldReports(from || null, to || null, srFilter === "all" ? null : srFilter),
  });
  const srUsersQ = useQuery({ queryKey: ["sr-users"], queryFn: fetchSrUsers });
  const retailersQ = useQuery({ queryKey: ["retailers"], queryFn: fetchRetailers });
  const assignmentsQ = useQuery({
    queryKey: ["retailer-assignments"],
    queryFn: fetchRetailerAssignments,
  });

  const rows = useMemo(() => dayQ.data?.rows ?? [], [dayQ.data]);
  const myRow = rows.find((r) => r.sr_user_id === me?.id) ?? null;
  const allVisits = rows.flatMap((r) => r.visits);
  const totals = rows.reduce(
    (acc, r) => ({
      planned: acc.planned + r.summary.planned,
      done: acc.done + r.summary.done,
      missed: acc.missed + r.summary.missed,
      orders: acc.orders + r.summary.orders_count,
      ordersValue: acc.ordersValue + r.summary.orders_value,
      collections: acc.collections + r.summary.collections_count,
      collectionsAmount: acc.collectionsAmount + r.summary.collections_amount,
      newRetailers: acc.newRetailers + r.summary.new_retailers,
    }),
    {
      planned: 0,
      done: 0,
      missed: 0,
      orders: 0,
      ordersValue: 0,
      collections: 0,
      collectionsAmount: 0,
      newRetailers: 0,
    },
  );

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["sr-field-day"] });
    await qc.invalidateQueries({ queryKey: ["sr-routes"] });
    await qc.invalidateQueries({ queryKey: ["sr-field-reports"] });
    await qc.invalidateQueries({ queryKey: ["retailers"] });
    await qc.invalidateQueries({ queryKey: ["retailer-assignments"] });
  };

  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    try {
      toast.success(await fn());
      await refresh();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(false);
    }
  };

  /** GPS only when the SR consented; failure continues without it. */
  const coordsIfConsented = async (consent: boolean): Promise<Coords | null> => {
    if (!consent) return null;
    try {
      return await getCurrentCoords();
    } catch (e) {
      toast.warning(errText(e));
      return null;
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader title={t("SR field")} />
      <p className="text-sm text-muted-foreground">
        {t(
          "Route plan, shop visits, daily activity and target. GPS only during work, only with your consent — never tracked all the time.",
        )}
        {!online && ` ${t("You are offline — field entries will queue on this device.")}`}
      </p>
      <Card className="border-amber-300 bg-amber-50 p-3 text-sm dark:bg-amber-950">
        {lang === "bn" ? GPS_PRIVACY_NOTICE_BN : GPS_PRIVACY_NOTICE_EN}
      </Card>

      <div className="flex flex-wrap items-end gap-2">
        <div>
          <Label>{t("Date")}</Label>
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        {(manage || readOnly) && (
          <div>
            <Label>SR</Label>
            <Select value={srFilter} onValueChange={setSrFilter}>
              <SelectTrigger className="w-52">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("All SRs")}</SelectItem>
                {(srUsersQ.data ?? []).map((u) => (
                  <SelectItem key={u.id} value={u.id}>
                    {u.full_name ?? u.email ?? u.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <Button
          variant="outline"
          onClick={() =>
            downloadXlsx(
              [{ name: "SR visits", rows: srVisitExcelRows(allVisits) }],
              `sr-visits-${date}.xlsx`,
            )
          }
        >
          Excel
        </Button>
        <PdfSheetsButton
          title="SR visits"
          sheets={() => [{ name: "SR visits", rows: srVisitExcelRows(allVisits) }]}
        />
        <Button variant="outline" onClick={() => setShowReports((v) => !v)}>
          {t("Target vs actual")}
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">{t("Planned visits")}</div>
          <div className="text-xl font-bold">{totals.planned}</div>
          <div className="text-xs">
            {t("Visits done")}: {totals.done} · {t("Missed visits")}: {totals.missed}
          </div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">{t("Orders today")}</div>
          <div className="text-xl font-bold">{totals.orders}</div>
          <div className="text-xs">{taka(totals.ordersValue)}</div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">{t("Collections today")}</div>
          <div className="text-xl font-bold">{totals.collections}</div>
          <div className="text-xs">{taka(totals.collectionsAmount)}</div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">{t("New retailers")}</div>
          <div className="text-xl font-bold">{totals.newRetailers}</div>
        </Card>
      </div>

      {dayQ.isLoading && <p className="text-sm">{t("Loading…")}</p>}
      {dayQ.error && <p className="text-sm text-destructive">{errText(dayQ.error)}</p>}

      {isSr && myRow && (
        <SrOwnPanel
          row={myRow}
          date={date}
          online={online}
          busy={busy}
          run={run}
          coordsIfConsented={coordsIfConsented}
          userId={me?.id}
          assignments={(assignmentsQ.data ?? []).filter((a) => a.sr_user_id === me?.id && a.active)}
          retailers={retailersQ.data ?? []}
        />
      )}

      {(manage || readOnly) && (
        <Card className="space-y-3 p-4">
          <h3 className="font-semibold">
            {t("Manager view")} — {date}
          </h3>
          {rows.length === 0 && <p className="text-sm">{t("No SR found.")}</p>}
          {rows.map((row) => (
            <div key={row.sr_user_id} className="space-y-1 border-t pt-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{row.sr_name ?? "SR"}</span>
                {row.territory && <Badge variant="outline">{row.territory}</Badge>}
                <Badge variant={row.workday?.status === "checked_in" ? "default" : "secondary"}>
                  {row.workday
                    ? `${t("Workday")}: ${timeOf(row.workday.started_at)}–${timeOf(row.workday.ended_at)}`
                    : t("Not checked in")}
                </Badge>
                {row.workday?.gps_consent && <Badge variant="outline">GPS ✓</Badge>}
                <span className="text-xs text-muted-foreground">
                  {t("Planned visits")} {row.summary.planned} · {t("Visits done")}{" "}
                  {row.summary.done} · {t("Missed visits")} {row.summary.missed} ·{" "}
                  {t("Orders today")} {row.summary.orders_count} ({taka(row.summary.orders_value)})
                  · {t("Collections today")} {row.summary.collections_count} (
                  {taka(row.summary.collections_amount)})
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void navigator.clipboard?.writeText(srDayWhatsAppText(row, date));
                    toast.success(t("Copied"));
                  }}
                >
                  WhatsApp text
                </Button>
              </div>
              {row.planned.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  {row.planned
                    .map((p) => `${p.seq}. ${p.retailer_name ?? ""} (${p.state})`)
                    .join("  ·  ")}
                </p>
              )}
            </div>
          ))}
        </Card>
      )}

      <Card className="space-y-3 p-4">
        <h3 className="font-semibold">
          {t("Daily activity")} — {t("Visits")}
        </h3>
        {allVisits.length === 0 && <p className="text-sm">{t("No visits found.")}</p>}
        {allVisits.map((v) => (
          <VisitRow
            key={v.id}
            visit={v}
            manage={manage}
            isSuper={isSuper}
            isOwn={v.sr_user_id === me?.id}
            busy={busy}
            run={run}
          />
        ))}
      </Card>

      {!readOnly && (
        <RoutePlans
          routes={routesQ.data?.routes ?? []}
          srUsers={srUsersQ.data ?? []}
          retailers={retailersQ.data ?? []}
          assignments={assignmentsQ.data ?? []}
          manage={manage}
          myId={me?.id ?? ""}
          busy={busy}
          run={run}
        />
      )}

      {manage && <TargetForm srUsers={srUsersQ.data ?? []} busy={busy} run={run} />}

      {showReports && (
        <Card className="space-y-3 p-4">
          <div className="flex flex-wrap items-end gap-2">
            <h3 className="font-semibold">{t("Target vs actual")}</h3>
            <div>
              <Label>{t("From")}</Label>
              <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            </div>
            <div>
              <Label>{t("To")}</Label>
              <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </div>
            <Button
              variant="outline"
              onClick={() =>
                downloadXlsx(
                  [
                    {
                      name: "SR report",
                      rows: srReportExcelRows(reportsQ.data?.rows ?? []),
                    },
                  ],
                  "sr-field-report.xlsx",
                )
              }
            >
              Excel
            </Button>
            <PdfSheetsButton
              title="SR report"
              sheets={() => [
                { name: "SR report", rows: srReportExcelRows(reportsQ.data?.rows ?? []) },
              ]}
            />
          </div>
          {reportsQ.isLoading && <p className="text-sm">{t("Loading…")}</p>}
          {(reportsQ.data?.rows ?? []).map((r) => (
            <div key={r.sr_user_id} className="space-y-1 border-t pt-2 text-sm">
              <div className="font-medium">
                {r.sr_name ?? "SR"}
                {r.territory ? ` (${r.territory})` : ""}
              </div>
              <div className="text-xs text-muted-foreground">
                {t("Planned visits")} {r.planned} · {t("Visits done")} {r.done} ·{" "}
                {t("Missed visits")} {r.missed} · {t("Orders today")} {r.orders_count} (
                {taka(r.orders_value)}) · {t("Collections today")} {r.collections_count} (
                {taka(r.collections_amount)}) · {t("New retailers")} {r.new_retailers} ·{" "}
                {t("Workday")} {r.workdays} (GPS {r.gps_consent_days})
                {r.avg_visit_minutes != null && ` · avg ${r.avg_visit_minutes} min`}
                {r.follow_ups_overdue > 0 && ` · follow-up overdue ${r.follow_ups_overdue}`}
              </div>
              <div className="text-xs">
                {t("Target vs actual")} ({r.target.month}): visits {r.target.visits_actual}/
                {r.target.visit_target}
                {targetPct(r.target.visits_actual, r.target.visit_target) != null &&
                  ` (${targetPct(r.target.visits_actual, r.target.visit_target)}%)`}{" "}
                · orders {taka(r.target.orders_actual)}/{taka(r.target.order_target_amount)}
                {targetPct(r.target.orders_actual, r.target.order_target_amount) != null &&
                  ` (${targetPct(r.target.orders_actual, r.target.order_target_amount)}%)`}{" "}
                · collections {taka(r.target.collections_actual)}/{taka(r.target.collection_target)}
                {targetPct(r.target.collections_actual, r.target.collection_target) != null &&
                  ` (${targetPct(r.target.collections_actual, r.target.collection_target)}%)`}{" "}
                · new retailers {r.target.new_retailers_actual}/{r.target.new_retailer_target}
              </div>
              {r.outcomes.length > 0 && (
                <div className="text-xs text-muted-foreground">
                  {r.outcomes
                    .map((o) => `${t(OUTCOME_LABELS[o.outcome] ?? o.outcome)}: ${o.visits}`)
                    .join(" · ")}
                </div>
              )}
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}

type RunFn = (fn: () => Promise<string>) => Promise<void>;

function SrOwnPanel(props: {
  row: SrDayRow;
  date: string;
  online: boolean;
  busy: boolean;
  run: RunFn;
  coordsIfConsented: (consent: boolean) => Promise<Coords | null>;
  userId?: string | undefined;
  assignments: { id: string; retailer_id: string; brand: string }[];
  retailers: { id: string; shop_name: string; phone: string | null }[];
}) {
  const { t } = useT();
  const { row, online, busy, run } = props;
  const [consent, setConsent] = useState(row.workday?.gps_consent ?? false);
  const [assignmentId, setAssignmentId] = useState("");
  const [outcome, setOutcome] = useState("order_taken");
  const [noOrderReason, setNoOrderReason] = useState("");
  const [followUpDate, setFollowUpDate] = useState("");
  const [stockNote, setStockNote] = useState("");
  const [note, setNote] = useState("");
  const [newShop, setNewShop] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [newOwner, setNewOwner] = useState("");
  const [newArea, setNewArea] = useState("");
  const [newBrand, setNewBrand] = useState("");
  const openVisit = row.visits.find((v) => v.status === "in_progress") ?? null;
  const retailerName = (id: string) => props.retailers.find((r) => r.id === id)?.shop_name ?? id;

  const queueOrRun = async (
    payload: Record<string, unknown>,
    label: string,
    onlineFn: () => Promise<string>,
  ) => {
    if (!online) {
      await enqueueSrFieldAction(payload, label, props.userId);
      return t("Offline: field entry queued on this device and will sync when online");
    }
    return onlineFn();
  };

  const checkIn = (retailerId: string, assignment: string | null, routeStop: string | null) =>
    run(async () => {
      const coords = await props.coordsIfConsented(consent);
      return queueOrRun(
        {
          action: "visit_check_in",
          retailer: retailerId,
          assignment,
          route_stop: routeStop,
          gps_consent: consent,
          lat: coords?.lat ?? null,
          lng: coords?.lng ?? null,
          accuracy: coords?.accuracy ?? null,
        },
        `Visit check-in: ${retailerName(retailerId)}`,
        async () => {
          const r = await srVisitCheckIn({
            retailer: retailerId,
            assignment,
            routeStop,
            gpsConsent: consent,
            coords,
          });
          return r.location_saved
            ? `${t("Check in")} ✓ (GPS${r.distance_from_retailer_m != null ? `, ${Math.round(r.distance_from_retailer_m)}m` : ""})`
            : `${t("Check in")} ✓`;
        },
      );
    });

  return (
    <Card className="space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-semibold">{t("Workday")}</h3>
        <Badge variant={row.workday?.status === "checked_in" ? "default" : "secondary"}>
          {row.workday
            ? `${timeOf(row.workday.started_at)}–${timeOf(row.workday.ended_at)}`
            : t("Not checked in")}
        </Badge>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={consent} onCheckedChange={(v) => setConsent(v === true)} />
          {t("I agree to GPS during work only")}
        </label>
        <Button
          size="sm"
          disabled={busy || row.workday?.status === "checked_in"}
          onClick={() =>
            run(async () => {
              const coords = await props.coordsIfConsented(consent);
              return queueOrRun(
                {
                  action: "workday_check_in",
                  gps_consent: consent,
                  lat: coords?.lat ?? null,
                  lng: coords?.lng ?? null,
                  accuracy: coords?.accuracy ?? null,
                },
                "Workday check-in",
                async () => {
                  await srWorkdayCheckIn({ gpsConsent: consent, coords });
                  return `${t("Start workday")} ✓`;
                },
              );
            })
          }
        >
          {t("Start workday")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || row.workday?.status !== "checked_in"}
          onClick={() =>
            run(async () => {
              const coords = await props.coordsIfConsented(row.workday?.gps_consent ?? false);
              return queueOrRun(
                {
                  action: "workday_check_out",
                  lat: coords?.lat ?? null,
                  lng: coords?.lng ?? null,
                  accuracy: coords?.accuracy ?? null,
                },
                "Workday check-out",
                async () => {
                  await srWorkdayCheckOut(coords);
                  return `${t("End workday")} ✓`;
                },
              );
            })
          }
        >
          {t("End workday")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || row.workday?.status !== "checked_in" || !row.workday?.gps_consent}
          onClick={() =>
            run(async () => {
              const coords = await getCurrentCoords();
              return queueOrRun(
                {
                  action: "location_point",
                  lat: coords.lat,
                  lng: coords.lng,
                  accuracy: coords.accuracy,
                },
                "Route point",
                async () => {
                  await recordSrLocationPoint(coords);
                  return `${t("Route point (GPS)")} ✓`;
                },
              );
            })
          }
        >
          {t("Route point (GPS)")}
        </Button>
      </div>

      <div className="space-y-2">
        <h4 className="text-sm font-semibold">{t("Today's route")}</h4>
        {row.planned.length === 0 && (
          <p className="text-sm text-muted-foreground">{t("No route plan for today.")}</p>
        )}
        {row.planned.map((p) => (
          <div key={p.route_stop_id} className="flex flex-wrap items-center gap-2 text-sm">
            <span>
              {p.seq}. {p.retailer_name}
              {p.retailer_area ? ` (${p.retailer_area})` : ""}
              {p.planned_time ? ` · ${p.planned_time.slice(0, 5)}` : ""}
            </span>
            <Badge variant={p.state === "done" ? "default" : "secondary"}>{p.state}</Badge>
            {mapLink(p.latitude, p.longitude) && (
              <a
                className="text-xs underline"
                href={mapLink(p.latitude, p.longitude) ?? "#"}
                target="_blank"
                rel="noreferrer"
              >
                {t("Open in map")}
              </a>
            )}
            {p.state === "pending" && !openVisit && (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => checkIn(p.retailer_id, p.assignment_id, p.route_stop_id)}
              >
                {t("Check in")}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const coords = await getCurrentCoords();
                  await captureRetailerLocation(p.retailer_id, coords);
                  return `${t("Capture shop location")} ✓`;
                })
              }
            >
              {t("Capture shop location")}
            </Button>
          </div>
        ))}
      </div>

      {!openVisit && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-56">
            <Label>{t("Visit a retailer")}</Label>
            <Select value={assignmentId} onValueChange={setAssignmentId}>
              <SelectTrigger>
                <SelectValue placeholder={t("Select retailer")} />
              </SelectTrigger>
              <SelectContent>
                {props.assignments.map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {retailerName(a.retailer_id)} — {a.brand}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            disabled={busy || !assignmentId}
            onClick={() => {
              const a = props.assignments.find((x) => x.id === assignmentId);
              if (a) void checkIn(a.retailer_id, a.id, null);
            }}
          >
            {t("Check in")}
          </Button>
        </div>
      )}

      {openVisit && (
        <div className="space-y-2 border-t pt-3">
          <h4 className="text-sm font-semibold">
            {t("Check out")} — {openVisit.retailer_name} ({timeOf(openVisit.check_in_at)})
          </h4>
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <Label>{t("Visit outcome")}</Label>
              <Select value={outcome} onValueChange={setOutcome}>
                <SelectTrigger className="w-52">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {VISIT_OUTCOMES.map((o) => (
                    <SelectItem key={o} value={o}>
                      {t(OUTCOME_LABELS[o] ?? o)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {outcomeNeedsReason(outcome) && (
              <div className="min-w-48">
                <Label>{t("No-order reason")}</Label>
                <Input value={noOrderReason} onChange={(e) => setNoOrderReason(e.target.value)} />
              </div>
            )}
            {(outcomeNeedsFollowUp(outcome) || followUpDate) && (
              <div>
                <Label>{t("Follow-up date")}</Label>
                <Input
                  type="date"
                  value={followUpDate}
                  onChange={(e) => setFollowUpDate(e.target.value)}
                />
              </div>
            )}
            <div className="min-w-48">
              <Label>{t("Stock check note")}</Label>
              <Input value={stockNote} onChange={(e) => setStockNote(e.target.value)} />
            </div>
            <div className="min-w-48">
              <Label>{t("Note")}</Label>
              <Input value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
            <Button
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const errors = validateVisitOutcome({
                    outcome,
                    noOrderReason,
                    followUpDate: followUpDate || null,
                    visitDate: openVisit.visit_date,
                  });
                  if (errors.length) throw new Error(errors.join("; "));
                  const coords = await props.coordsIfConsented(row.workday?.gps_consent ?? false);
                  return queueOrRun(
                    {
                      action: "visit_check_out",
                      visit: openVisit.id,
                      outcome,
                      no_order_reason: noOrderReason || null,
                      follow_up_date: followUpDate || null,
                      stock_check_note: stockNote || null,
                      note: note || null,
                      lat: coords?.lat ?? null,
                      lng: coords?.lng ?? null,
                      accuracy: coords?.accuracy ?? null,
                    },
                    `Visit check-out: ${openVisit.retailer_name ?? ""}`,
                    async () => {
                      const r = await srVisitCheckOut({
                        visit: openVisit.id,
                        outcome,
                        noOrderReason: noOrderReason || null,
                        followUpDate: followUpDate || null,
                        stockCheckNote: stockNote || null,
                        note: note || null,
                        coords,
                      });
                      const warn = r.missing_order_link
                        ? ` — ${t("Link the sales order below")}`
                        : r.missing_collection_link
                          ? ` — ${t("Link the collection below")}`
                          : "";
                      return `${t("Check out")} ✓${warn}`;
                    },
                  );
                })
              }
            >
              {t("Check out")}
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                const reason = window.prompt(t("Cancel reason"));
                if (!reason) return;
                void run(async () => {
                  await cancelSrVisit(openVisit.id, reason);
                  return `${t("Cancel visit")} ✓`;
                });
              }}
            >
              {t("Cancel visit")}
            </Button>
          </div>
        </div>
      )}

      <div className="space-y-2 border-t pt-3">
        <h4 className="text-sm font-semibold">{t("Register new retailer")}</h4>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <Label>{t("Shop name")}</Label>
            <Input value={newShop} onChange={(e) => setNewShop(e.target.value)} />
          </div>
          <div>
            <Label>{t("Phone")}</Label>
            <Input value={newPhone} onChange={(e) => setNewPhone(e.target.value)} />
          </div>
          <div>
            <Label>{t("Owner name")}</Label>
            <Input value={newOwner} onChange={(e) => setNewOwner(e.target.value)} />
          </div>
          <div>
            <Label>{t("Area")}</Label>
            <Input value={newArea} onChange={(e) => setNewArea(e.target.value)} />
          </div>
          <div>
            <Label>{t("Brand")}</Label>
            <Input value={newBrand} onChange={(e) => setNewBrand(e.target.value)} />
          </div>
          <Button
            disabled={busy || !newShop.trim() || !newPhone.trim() || !newBrand.trim()}
            onClick={() =>
              run(async () => {
                const coords = await props.coordsIfConsented(consent);
                return queueOrRun(
                  {
                    action: "new_retailer",
                    shop_name: newShop.trim(),
                    phone: newPhone.trim(),
                    owner_name: newOwner || null,
                    area: newArea || null,
                    brand: newBrand.trim(),
                    lat: coords?.lat ?? null,
                    lng: coords?.lng ?? null,
                    accuracy: coords?.accuracy ?? null,
                  },
                  `New retailer: ${newShop.trim()}`,
                  async () => {
                    await srRegisterNewRetailer({
                      shopName: newShop.trim(),
                      phone: newPhone.trim(),
                      ownerName: newOwner || null,
                      area: newArea || null,
                      brand: newBrand.trim(),
                      coords,
                    });
                    setNewShop("");
                    setNewPhone("");
                    return `${t("Register new retailer")} ✓ (${t("pending approval")})`;
                  },
                );
              })
            }
          >
            {t("Register new retailer")}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function VisitRow(props: {
  visit: SrVisit;
  manage: boolean;
  isSuper: boolean;
  isOwn: boolean;
  busy: boolean;
  run: RunFn;
}) {
  const { t } = useT();
  const v = props.visit;
  const [showLink, setShowLink] = useState(false);
  const [orderId, setOrderId] = useState("");
  const [collectionId, setCollectionId] = useState("");
  const ordersQ = useQuery({
    queryKey: ["sr-visit-link-orders", v.id],
    enabled: showLink,
    queryFn: () => getSalesOrders({}),
  });
  const collectionsQ = useQuery({
    queryKey: ["sr-visit-link-collections", v.id],
    enabled: showLink,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("retailer_collections" as never)
        .select("id,receipt_no,amount,collected_on")
        .eq("retailer_id", v.retailer_id)
        .eq("sr_user_id", v.sr_user_id)
        .order("collected_on", { ascending: false })
        .limit(20);
      if (error) throw error;
      return (data ?? []) as unknown as {
        id: string;
        receipt_no: string;
        amount: number;
        collected_on: string;
      }[];
    },
  });
  const linkOrders = (ordersQ.data?.rows ?? []).filter(
    (o) => o.retailer_id === v.retailer_id && o.sr_user_id === v.sr_user_id,
  );
  const map = mapLink(
    v.check_in_latitude ?? v.retailer_latitude,
    v.check_in_longitude ?? v.retailer_longitude,
  );

  return (
    <div className="space-y-1 border-t pt-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{v.retailer_name}</span>
        <span className="text-xs text-muted-foreground">
          {v.sr_name} · {timeOf(v.check_in_at)}–{timeOf(v.check_out_at)}
          {v.minutes != null ? ` (${v.minutes} min)` : ""}
          {v.is_planned ? ` · ${t("Planned visits")}` : ""}
        </span>
        <Badge variant={v.status === "completed" ? "default" : "secondary"}>
          {v.outcome ? t(OUTCOME_LABELS[v.outcome] ?? v.outcome) : v.status}
        </Badge>
        {v.sales_order_no && (
          <Badge variant="outline">
            {v.sales_order_no} · {taka(v.sales_order_total ?? 0)}
          </Badge>
        )}
        {v.collection_receipt_no && (
          <Badge variant="outline">
            {v.collection_receipt_no} · {taka(v.collection_amount ?? 0)}
          </Badge>
        )}
        {v.new_retailer_name && <Badge variant="outline">{v.new_retailer_name}</Badge>}
        {v.distance_from_retailer_m != null && (
          <span className="text-xs text-muted-foreground">
            {Math.round(v.distance_from_retailer_m)}m
          </span>
        )}
        {map && (
          <a className="text-xs underline" href={map} target="_blank" rel="noreferrer">
            {t("Open in map")}
          </a>
        )}
      </div>
      {(v.no_order_reason || v.stock_check_note || v.note || v.follow_up_date) && (
        <p className="text-xs text-muted-foreground">
          {[
            v.no_order_reason,
            v.stock_check_note,
            v.note,
            v.follow_up_date ? `${t("Follow-up date")}: ${v.follow_up_date}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {(props.isOwn || props.manage) && v.status !== "cancelled" && (
          <Button size="sm" variant="ghost" onClick={() => setShowLink((x) => !x)}>
            {t("Link order / collection")}
          </Button>
        )}
        {props.isOwn && (
          <label className="cursor-pointer text-xs underline">
            {t("Visit photo")}
            <input
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                void props.run(async () => {
                  await uploadSrVisitPhoto(v.id, v.sr_user_id, file);
                  return `${t("Visit photo")} ✓`;
                });
              }}
            />
          </label>
        )}
        {v.photo_path && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void srVisitPhotoSignedUrl(v.photo_path as string)
                .then((url) => window.open(url, "_blank"))
                .catch((e) => toast.error(errText(e)))
            }
          >
            {t("View photo")}
          </Button>
        )}
        {props.manage && v.status === "completed" && (
          <Button
            size="sm"
            variant="ghost"
            disabled={props.busy}
            onClick={() => {
              const reason = window.prompt(t("Edit reason"));
              if (!reason) return;
              const follow = window.prompt(t("Follow-up date"), v.follow_up_date ?? "");
              void props.run(async () => {
                await updateSrVisit({
                  visit: v.id,
                  followUpDate: follow || null,
                  reason,
                });
                return `${t("Visit updated")} ✓`;
              });
            }}
          >
            {t("Edit")}
          </Button>
        )}
        {props.isSuper && (
          <Button
            size="sm"
            variant="ghost"
            disabled={props.busy}
            onClick={() => {
              const reason = window.prompt(t("Delete reason"));
              if (!reason) return;
              void props.run(async () => {
                await deleteSrVisit(v.id, reason);
                return `${t("Delete visit")} ✓`;
              });
            }}
          >
            {t("Delete")}
          </Button>
        )}
      </div>
      {showLink && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-52">
            <Label>{t("Sales orders")}</Label>
            <Select value={orderId} onValueChange={setOrderId}>
              <SelectTrigger>
                <SelectValue placeholder="—" />
              </SelectTrigger>
              <SelectContent>
                {linkOrders.map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.order_no} · {taka(o.total)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="min-w-52">
            <Label>{t("Collection")}</Label>
            <Select value={collectionId} onValueChange={setCollectionId}>
              <SelectTrigger>
                <SelectValue placeholder="—" />
              </SelectTrigger>
              <SelectContent>
                {(collectionsQ.data ?? []).map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.receipt_no} · {taka(c.amount)} · {c.collected_on}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            size="sm"
            disabled={props.busy || (!orderId && !collectionId)}
            onClick={() =>
              props.run(async () => {
                await linkSrVisit({
                  visit: v.id,
                  salesOrder: orderId || null,
                  collection: collectionId || null,
                });
                setShowLink(false);
                return `${t("Link order / collection")} ✓`;
              })
            }
          >
            {t("Save link")}
          </Button>
        </div>
      )}
    </div>
  );
}

function RoutePlans(props: {
  routes: import("@/lib/sr-field").SrRoute[];
  srUsers: { id: string; full_name: string | null; email: string | null }[];
  retailers: { id: string; shop_name: string }[];
  assignments: {
    id: string;
    retailer_id: string;
    sr_user_id: string;
    brand: string;
    active: boolean;
  }[];
  manage: boolean;
  myId: string;
  busy: boolean;
  run: RunFn;
}) {
  const { t } = useT();
  const [srId, setSrId] = useState(props.manage ? "" : props.myId);
  const [name, setName] = useState("");
  const [weekday, setWeekday] = useState(String(new Date().getDay()));
  const [area, setArea] = useState("");
  const [editRouteId, setEditRouteId] = useState("");
  const [stopRetailer, setStopRetailer] = useState("");
  const [draftStops, setDraftStops] = useState<string[]>([]);
  const retailerName = (id: string) => props.retailers.find((r) => r.id === id)?.shop_name ?? id;
  const editRoute = props.routes.find((r) => r.id === editRouteId) ?? null;
  const assignedRetailerIds = [
    ...new Set(
      props.assignments
        .filter((a) => a.active && a.sr_user_id === (editRoute?.sr_user_id ?? srId))
        .map((a) => a.retailer_id),
    ),
  ];

  return (
    <Card className="space-y-3 p-4">
      <h3 className="font-semibold">{t("Route plans")}</h3>
      <div className="flex flex-wrap items-end gap-2">
        {props.manage && (
          <div className="min-w-48">
            <Label>SR</Label>
            <Select value={srId} onValueChange={setSrId}>
              <SelectTrigger>
                <SelectValue placeholder="SR" />
              </SelectTrigger>
              <SelectContent>
                {props.srUsers.map((u) => (
                  <SelectItem key={u.id} value={u.id}>
                    {u.full_name ?? u.email ?? u.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div>
          <Label>{t("Route name")}</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <Label>{t("Weekday")}</Label>
          <Select value={weekday} onValueChange={setWeekday}>
            <SelectTrigger className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {WEEKDAY_LABELS.map((label, i) => (
                <SelectItem key={label} value={String(i)}>
                  {t(label)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label>{t("Area")}</Label>
          <Input value={area} onChange={(e) => setArea(e.target.value)} />
        </div>
        <Button
          disabled={props.busy || !(props.manage ? srId : props.myId) || !name.trim()}
          onClick={() =>
            props.run(async () => {
              await upsertSrRoute({
                sr: props.manage ? srId : props.myId,
                name: name.trim(),
                weekday: Number(weekday),
                area: area || null,
                active: true,
              });
              setName("");
              return `${t("New route")} ✓`;
            })
          }
        >
          {t("New route")}
        </Button>
      </div>

      {props.routes.map((r) => (
        <div key={r.id} className="space-y-1 border-t pt-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">
              {t(WEEKDAY_LABELS[r.weekday] ?? "")} — {r.name}
            </span>
            <span className="text-xs text-muted-foreground">
              {r.sr_name}
              {r.area ? ` · ${r.area}` : ""} · {r.stops.length} {t("shops")}
            </span>
            {!r.active && <Badge variant="secondary">{t("Inactive")}</Badge>}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setEditRouteId(r.id);
                setDraftStops(r.stops.map((s) => s.retailer_id));
              }}
            >
              {t("Edit stops")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={props.busy}
              onClick={() =>
                props.run(async () => {
                  await upsertSrRoute({
                    id: r.id,
                    sr: r.sr_user_id,
                    name: r.name,
                    weekday: r.weekday,
                    area: r.area,
                    active: !r.active,
                    note: r.note,
                  });
                  return `${r.name} ${r.active ? t("Inactive") : t("Active")} ✓`;
                })
              }
            >
              {r.active ? t("Deactivate") : t("Activate")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={props.busy}
              onClick={() => {
                const reason = window.prompt(t("Delete reason"));
                if (!reason) return;
                void props.run(async () => {
                  await deleteSrRoute(r.id, reason);
                  return `${t("Delete route")} ✓`;
                });
              }}
            >
              {t("Delete")}
            </Button>
          </div>
          {r.stops.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {r.stops.map((s) => `${s.seq}. ${s.retailer_name ?? ""}`).join("  ·  ")}
            </p>
          )}
        </div>
      ))}

      {editRoute && (
        <div className="space-y-2 border-t pt-3">
          <h4 className="text-sm font-semibold">
            {t("Edit stops")} — {editRoute.name} ({t(WEEKDAY_LABELS[editRoute.weekday] ?? "")})
          </h4>
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-56">
              <Label>{t("Retailer")}</Label>
              <Select value={stopRetailer} onValueChange={setStopRetailer}>
                <SelectTrigger>
                  <SelectValue placeholder={t("Select retailer")} />
                </SelectTrigger>
                <SelectContent>
                  {assignedRetailerIds
                    .filter((id) => !draftStops.includes(id))
                    .map((id) => (
                      <SelectItem key={id} value={id}>
                        {retailerName(id)}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              size="sm"
              disabled={!stopRetailer}
              onClick={() => {
                setDraftStops((d) => [...d, stopRetailer]);
                setStopRetailer("");
              }}
            >
              {t("Add stop")}
            </Button>
          </div>
          {draftStops.map((id, i) => (
            <div key={id} className="flex items-center gap-2 text-sm">
              <span>
                {i + 1}. {retailerName(id)}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={i === 0}
                onClick={() =>
                  setDraftStops((d) => {
                    const next = [...d];
                    const tmp = next[i - 1] as string;
                    next[i - 1] = next[i] as string;
                    next[i] = tmp;
                    return next;
                  })
                }
              >
                ↑
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={i === draftStops.length - 1}
                onClick={() =>
                  setDraftStops((d) => {
                    const next = [...d];
                    const tmp = next[i + 1] as string;
                    next[i + 1] = next[i] as string;
                    next[i] = tmp;
                    return next;
                  })
                }
              >
                ↓
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDraftStops((d) => d.filter((x) => x !== id))}
              >
                {t("Remove")}
              </Button>
            </div>
          ))}
          <Button
            disabled={props.busy}
            onClick={() =>
              props.run(async () => {
                await setSrRouteStops(
                  editRoute.id,
                  draftStops.map((retailer_id, i) => ({
                    retailer_id,
                    seq: i + 1,
                  })),
                );
                setEditRouteId("");
                return `${t("Edit stops")} ✓`;
              })
            }
          >
            {t("Save route stops")}
          </Button>
        </div>
      )}
    </Card>
  );
}

function TargetForm(props: {
  srUsers: { id: string; full_name: string | null; email: string | null }[];
  busy: boolean;
  run: RunFn;
}) {
  const { t } = useT();
  const [srId, setSrId] = useState("");
  const [month, setMonth] = useState(todayDhaka().slice(0, 7));
  const [visitTarget, setVisitTarget] = useState("");
  const [orderTarget, setOrderTarget] = useState("");
  const [newTarget, setNewTarget] = useState("");
  return (
    <Card className="space-y-3 p-4">
      <h3 className="font-semibold">{t("Monthly SR target")}</h3>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-48">
          <Label>SR</Label>
          <Select value={srId} onValueChange={setSrId}>
            <SelectTrigger>
              <SelectValue placeholder="SR" />
            </SelectTrigger>
            <SelectContent>
              {props.srUsers.map((u) => (
                <SelectItem key={u.id} value={u.id}>
                  {u.full_name ?? u.email ?? u.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label>{t("Month")}</Label>
          <Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
        </div>
        <div>
          <Label>{t("Visit target")}</Label>
          <Input
            type="number"
            value={visitTarget}
            onChange={(e) => setVisitTarget(e.target.value)}
          />
        </div>
        <div>
          <Label>{t("Order target (Tk)")}</Label>
          <Input
            type="number"
            value={orderTarget}
            onChange={(e) => setOrderTarget(e.target.value)}
          />
        </div>
        <div>
          <Label>{t("New retailer target")}</Label>
          <Input type="number" value={newTarget} onChange={(e) => setNewTarget(e.target.value)} />
        </div>
        <Button
          disabled={props.busy || !srId || !month}
          onClick={() =>
            props.run(async () => {
              await upsertSrFieldTarget({
                sr: srId,
                month: `${month}-01`,
                visitTarget: Number(visitTarget) || 0,
                orderTargetAmount: Number(orderTarget) || 0,
                newRetailerTarget: Number(newTarget) || 0,
              });
              return `${t("Monthly SR target")} ✓`;
            })
          }
        >
          {t("Save target")}
        </Button>
      </div>
      <Textarea
        readOnly
        value={t(
          "Collection target is set in Retailers (existing monthly collection target) and shown in Target vs actual.",
        )}
        className="text-xs"
      />
    </Card>
  );
}
