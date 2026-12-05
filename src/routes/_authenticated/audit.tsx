import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, Download, Filter, X } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { PageHeader } from "@/components/BranchPicker";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FilterDrawer } from "@/components/FilterDrawer";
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
import { fetchAllPages } from "@/lib/paginated-query";
import { downloadCsv } from "@/lib/csv";
import { localDate, localDayEndIso, localDayStartIso } from "@/lib/date";
import { useMe } from "@/lib/erp";
import { HqOnly } from "@/components/HqOnly";

/** Rows rendered in the table; the CSV export always contains every filtered row. */
const MAX_ROWS = 500;

export const Route = createFileRoute("/_authenticated/audit")({
  head: () => ({
    meta: [
      { title: "Audit log — Dealer ERP" },
      { name: "description", content: "Who did what and when across all showrooms." },
    ],
  }),
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    q?: string | undefined;
    action?: string | undefined;
    user?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  } => ({
    q: typeof search["q"] === "string" ? search["q"] : undefined,
    action: typeof search["action"] === "string" ? search["action"] : undefined,
    user: typeof search["user"] === "string" ? search["user"] : undefined,
    from: typeof search["from"] === "string" ? search["from"] : undefined,
    to: typeof search["to"] === "string" ? search["to"] : undefined,
  }),
  component: Audit,
});

/** Details are stored as JSON — render them as a flat string for the table and the export. */
const detailsText = (details: unknown) =>
  details === null || details === undefined ? "" : JSON.stringify(details);

function Audit() {
  const urlSearch = Route.useSearch();
  const navigate = useNavigate();
  const { data: me } = useMe();
  const [q, setQ] = useState(urlSearch.q ?? "");
  const [action, setAction] = useState(urlSearch.action ?? "all");
  const [userFilter, setUserFilter] = useState(urlSearch.user ?? "all");
  const [from, setFrom] = useState(
    urlSearch.from ?? localDate(new Date(Date.now() - 7 * 86400000)),
  );
  const [to, setTo] = useState(urlSearch.to ?? localDate());
  const [filtersOpen, setFiltersOpen] = useState(
    () => typeof window === "undefined" || window.innerWidth >= 768,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Shared link reopens the same filters: URL -> local state.
  useEffect(() => {
    setQ(urlSearch.q ?? "");
    setAction(urlSearch.action ?? "all");
    setUserFilter(urlSearch.user ?? "all");
    if (urlSearch.from !== undefined) setFrom(urlSearch.from);
    if (urlSearch.to !== undefined) setTo(urlSearch.to);
  }, [urlSearch.q, urlSearch.action, urlSearch.user, urlSearch.from, urlSearch.to]);

  // Local state -> URL, so a copied link reopens the same filters.
  const searchOut = useMemo(
    () => ({
      q: q || undefined,
      action: action === "all" ? undefined : action,
      user: userFilter === "all" ? undefined : userFilter,
      from: from || undefined,
      to: to || undefined,
    }),
    [q, action, userFilter, from, to],
  );
  const searchOutJson = JSON.stringify(searchOut);
  const urlJson = JSON.stringify({
    q: urlSearch.q,
    action: urlSearch.action,
    user: urlSearch.user,
    from: urlSearch.from,
    to: urlSearch.to,
  });
  useEffect(() => {
    if (searchOutJson !== urlJson) {
      navigate({ to: "/audit", search: searchOut, replace: true });
    }
  }, [searchOutJson, urlJson, navigate, searchOut]);

  const { data = [], error } = useQuery({
    queryKey: ["audit", from, to],
    enabled: !!me?.isHq,
    queryFn: async () => {
      const [logs, people] = await Promise.all([
        fetchAllPages(
          supabase
            .from("audit_logs")
            .select("*")
            .gte("created_at", localDayStartIso(from))
            .lte("created_at", localDayEndIso(to))
            .order("created_at", { ascending: false }),
        ),
        fetchAllPages(supabase.from("profiles").select("id,full_name,email")),
      ]);
      const name = new Map(people.map((p) => [p.id, p.full_name || p.email]));
      return logs.map((l) => ({ ...l, who: (l.user_id && name.get(l.user_id)) || "system" }));
    },
  });

  // The distinct actions available in the selected period.
  const actions = useMemo(
    () => [...new Set(data.map((r) => r.action))].sort((a, b) => a.localeCompare(b)),
    [data],
  );
  // The distinct users who acted in the selected period.
  const users = useMemo(
    () =>
      [...new Map(data.map((r) => [r.user_id ?? "system", r.who])).entries()]
        .map(([id, who]) => ({ id, who }))
        .sort((a, b) => a.who.localeCompare(b.who)),
    [data],
  );

  const rows = useMemo(
    () =>
      data.filter(
        (r) =>
          (action === "all" || r.action === action) &&
          (userFilter === "all" || (r.user_id ?? "system") === userFilter) &&
          (!q ||
            `${r.action} ${r.who} ${detailsText(r.details)}`
              .toLowerCase()
              .includes(q.toLowerCase())),
      ),
    [data, action, userFilter, q],
  );

  // A new period has a different set of actions, so a stale filter would
  // hide every row without saying why.
  function changePeriod(nextFrom: string, nextTo: string) {
    setFrom(nextFrom);
    setTo(nextTo);
    setAction("all");
    setUserFilter("all");
  }

  const filtersActive = [
    q,
    action !== "all",
    userFilter !== "all",
    // from/to always have values (default last 7 days); only a non-default
    // range counts as an active filter.
    from !== localDate(new Date(Date.now() - 7 * 86400000)) || to !== localDate(),
  ].filter(Boolean).length;
  function clearAll() {
    setQ("");
    setAction("all");
    setUserFilter("all");
    setFrom(localDate(new Date(Date.now() - 7 * 86400000)));
    setTo(localDate());
  }

  const visible = rows.slice(0, MAX_ROWS);

  function exportCsv() {
    downloadCsv(
      rows.map((r) => ({
        Time: new Date(r.created_at).toLocaleString(),
        User: r.who,
        Action: r.action,
        Details: detailsText(r.details),
      })),
      `audit_${from}_${to}.csv`,
    );
  }

  // The same filter controls render inline on desktop (inside the
  // collapsible panel) and inside the mobile FilterDrawer — one source
  // of truth, no duplicated filter logic.
  const renderFilterControls = () => (
    <div className="mb-3 flex flex-wrap items-end gap-2 rounded-md border bg-card/50 p-3">
      <div className="space-y-1">
        <Label htmlFor="audit-from" className="text-xs text-muted-foreground">
          From
        </Label>
        <Input
          id="audit-from"
          type="date"
          className="w-40 bg-card"
          value={from}
          onChange={(e) => changePeriod(e.target.value, to)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="audit-to" className="text-xs text-muted-foreground">
          To
        </Label>
        <Input
          id="audit-to"
          type="date"
          className="w-40 bg-card"
          value={to}
          onChange={(e) => changePeriod(from, e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="audit-user" className="text-xs text-muted-foreground">
          User
        </Label>
        <Select value={userFilter} onValueChange={setUserFilter}>
          <SelectTrigger id="audit-user" className="w-44 bg-card">
            <SelectValue placeholder="All users" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All users</SelectItem>
            {users.map((u) => (
              <SelectItem key={u.id} value={u.id}>
                {u.who}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label htmlFor="audit-action" className="text-xs text-muted-foreground">
          Action
        </Label>
        <Select value={action} onValueChange={setAction}>
          <SelectTrigger id="audit-action" className="w-44 bg-card">
            <SelectValue placeholder="All actions" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All actions</SelectItem>
            {actions.map((a) => (
              <SelectItem key={a} value={a}>
                {a}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label htmlFor="audit-search" className="text-xs text-muted-foreground">
          Search
        </Label>
        <Input
          id="audit-search"
          aria-label="Search the audit log"
          className="w-64 bg-card"
          placeholder="Search action, user, details…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
    </div>
  );

  return (
    <HqOnly>
      <div>
        <PageHeader title="Audit log" />
        <Collapsible open={filtersOpen} onOpenChange={setFiltersOpen}>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <CollapsibleTrigger asChild>
              <Button variant="outline" size="sm" className="hidden md:inline-flex">
                <Filter className="mr-1 h-4 w-4" />
                Filters
                {filtersActive > 0 && (
                  <Badge variant="secondary" className="ml-1">
                    {filtersActive}
                  </Badge>
                )}
                <ChevronDown
                  className={`ml-1 h-4 w-4 transition-transform ${filtersOpen ? "rotate-180" : ""}`}
                />
              </Button>
            </CollapsibleTrigger>
            <FilterDrawer
              open={drawerOpen}
              onOpenChange={setDrawerOpen}
              title={"Filters"}
              activeFilterCount={filtersActive}
              onClearAll={clearAll}
            >
              {renderFilterControls()}
            </FilterDrawer>
            <span className="text-sm text-muted-foreground">
              Showing {visible.length} of {rows.length} rows
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!rows.length}
                onClick={exportCsv}
                aria-label="Export the filtered audit log as CSV"
              >
                <Download className="mr-1 h-4 w-4" /> CSV
              </Button>
              {filtersActive > 0 && (
                <Button variant="ghost" size="sm" onClick={clearAll}>
                  <X className="mr-1 h-4 w-4" /> Clear all
                </Button>
              )}
            </div>
          </div>
          <CollapsibleContent>{renderFilterControls()}</CollapsibleContent>
        </Collapsible>
        {error && (
          <p className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            Could not load the audit log: {error.message}
          </p>
        )}
        <Card>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>User</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Details</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="whitespace-nowrap text-xs">
                    {new Date(r.created_at).toLocaleString()}
                  </TableCell>
                  <TableCell>{r.who}</TableCell>
                  <TableCell className="font-mono text-xs">{r.action}</TableCell>
                  <TableCell className="max-w-xl break-all font-mono text-[11px] text-muted-foreground">
                    {detailsText(r.details)}
                  </TableCell>
                </TableRow>
              ))}
              {visible.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                    No entries.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          {rows.length > MAX_ROWS && (
            <div className="p-2 text-center text-xs text-muted-foreground">
              Showing the first {MAX_ROWS} rows — the CSV export contains all {rows.length} filtered
              rows.
            </div>
          )}
        </Card>
      </div>
    </HqOnly>
  );
}
