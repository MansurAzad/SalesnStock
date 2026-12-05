import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftRight,
  Boxes,
  Clock,
  Loader2,
  PackagePlus,
  Receipt,
  ScanLine,
  Search,
  Smartphone,
  Store,
  Users,
} from "lucide-react";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { ScanButton } from "@/components/BarcodeScanner";
import { Button } from "@/components/ui/button";
import { taka, useBranches, useMe } from "@/lib/erp";
import {
  countResults,
  emptyResults,
  searchGlobal,
  type GlobalSearchResults,
} from "@/lib/global-search";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { useT } from "@/lib/i18n";
import { extractImei } from "@/lib/imei";

const RECENTS_KEY = "erp-global-search-recents";
const MAX_RECENTS = 8;

function loadRecents(): string[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Global search palette (Ctrl+K / Cmd+K, "/" when not typing).
 *
 * Mounted once in the authenticated layout. Search itself is a direct
 * Supabase fetch per keystroke (see src/lib/global-search.ts) — it never
 * touches the persisted TanStack Query cache, so deleted rows can never
 * reappear here (H-1 mitigation).
 */
export function GlobalSearch() {
  const { t } = useT();
  const { data: me } = useMe();
  const { data: branches = [] } = useBranches();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const debounced = useDebouncedValue(query, 300);
  const [results, setResults] = useState<GlobalSearchResults>(emptyResults);
  const [searching, setSearching] = useState(false);
  const [hadError, setHadError] = useState(false);
  const [recents, setRecents] = useState<string[]>(() => loadRecents());
  const requestId = useRef(0);

  const bname = useCallback(
    (id: string) => branches.find((b) => b.id === id)?.name ?? "",
    [branches],
  );

  // Ctrl+K / Cmd+K opens the palette from anywhere; "/" opens it when the
  // user is not already typing in a field. Esc closes (Radix Dialog).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
        return;
      }
      if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Live search on the debounced query — a fresh network fetch every time.
  useEffect(() => {
    if (!open) return;
    const q = debounced.trim();
    if (q.length < 2) {
      setResults(emptyResults);
      setSearching(false);
      setHadError(false);
      return;
    }
    const scope = { isHq: !!me?.isHq, branch_id: me?.branch_id ?? null };
    const id = ++requestId.current;
    setSearching(true);
    void searchGlobal(q, scope).then(({ results: r, hadError: err }) => {
      if (requestId.current !== id) return; // a newer keystroke won
      setResults(r);
      setHadError(err);
      setSearching(false);
    });
  }, [debounced, open, me]);

  const openImei = useCallback(
    (imei: string) => {
      navigate({ to: "/imei/$imei", params: { imei } });
    },
    [navigate],
  );

  const remember = useCallback((term: string) => {
    const clean = term.trim();
    if (!clean) return;
    setRecents((prev) => {
      const next = [clean, ...prev.filter((x) => x !== clean)].slice(0, MAX_RECENTS);
      try {
        localStorage.setItem(RECENTS_KEY, JSON.stringify(next));
      } catch {
        /* private mode / full storage — recents are a nicety */
      }
      return next;
    });
  }, []);

  const clearRecents = useCallback(() => {
    setRecents([]);
    try {
      localStorage.removeItem(RECENTS_KEY);
    } catch {
      /* ignore */
    }
  }, []);

  const close = useCallback(() => setOpen(false), []);

  const pick = useCallback(
    (term: string, run: () => void) => {
      remember(term);
      run();
      close();
    },
    [remember, close],
  );

  const scannedImei = extractImei(query);
  const isImeiQuery = !!scannedImei;
  // The typed IMEI is in stock when a stock row matches it exactly.
  const imeiInStock = isImeiQuery && results.imeiItems.some((i) => i.imei === scannedImei);
  const total = countResults(results);
  const showRecents = query.trim() === "" && recents.length > 0;
  const showEmpty = !searching && debounced.trim().length >= 2 && total === 0 && !isImeiQuery;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-input bg-card text-muted-foreground transition-colors hover:bg-accent sm:w-auto sm:min-w-0 sm:flex-1 sm:justify-start sm:gap-2 sm:px-3 sm:text-sm"
        aria-label={t("Search")}
      >
        <Search className="h-4 w-4 shrink-0" />
        <span className="hidden min-w-0 flex-1 truncate text-left sm:inline">
          {t("Search sales, customers, IMEI…")}
        </span>
        <span className="hidden rounded border bg-muted px-1.5 py-0.5 text-[11px] font-medium sm:inline">
          Ctrl K
        </span>
      </button>
      <CommandDialog
        open={open}
        onOpenChange={(o) => setOpen(o)}
        commandProps={{ shouldFilter: false, loop: true }}
      >
        <CommandInput
          placeholder={t("Search sales, customers, IMEI…")}
          value={query}
          onValueChange={setQuery}
        />
        <CommandList>
          {searching && (
            <div className="flex items-center gap-2 px-3 py-3 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> {t("Searching…")}
            </div>
          )}
          {hadError && !searching && (
            <p role="alert" className="px-3 py-2 text-sm text-destructive">
              {t("Could not search. Check your connection and try again.")}
            </p>
          )}
          {showEmpty && (
            <CommandEmpty>
              {t("No results for")} &ldquo;{query.trim()}&rdquo;
            </CommandEmpty>
          )}
          {showRecents && (
            <CommandGroup heading={t("Recent searches")}>
              {recents.map((r) => (
                <CommandItem key={r} value={`recent:${r}`} onSelect={() => setQuery(r)}>
                  <Clock className="h-4 w-4" /> {r}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {!searching && results.sales.length > 0 && (
            <CommandGroup heading={`${t("Sales")} (${results.sales.length})`}>
              {results.sales.map((s) => (
                <CommandItem
                  key={s.id}
                  value={`sale:${s.id}`}
                  onSelect={() =>
                    pick(s.invoice_no, () =>
                      navigate({ to: "/receipt/$saleId", params: { saleId: s.id } }),
                    )
                  }
                >
                  <Receipt className="h-4 w-4" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{s.invoice_no}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {s.customerName ?? "Walk-in"} · {taka(s.total)}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {!searching && results.customers.length > 0 && (
            <CommandGroup heading={`${t("Customers")} (${results.customers.length})`}>
              {results.customers.map((c) => (
                <CommandItem
                  key={c.id}
                  value={`customer:${c.id}`}
                  onSelect={() =>
                    pick(c.name, () =>
                      navigate({ to: "/customers/$customerId", params: { customerId: c.id } }),
                    )
                  }
                >
                  <Users className="h-4 w-4" />
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  <span className="text-xs text-muted-foreground">{c.phone}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {!searching && (results.imeiItems.length > 0 || results.products.length > 0) && (
            <CommandGroup
              heading={`${t("Stock")} (${results.imeiItems.length + results.products.length})`}
            >
              {results.imeiItems.map((item) => (
                <CommandItem
                  key={item.id}
                  value={`imei:${item.id}`}
                  onSelect={() => pick(item.imei, () => openImei(item.imei))}
                >
                  <Smartphone className="h-4 w-4" />
                  <span className="min-w-0 flex-1 truncate">
                    {item.product}{" "}
                    <span className="font-mono text-xs text-muted-foreground">{item.imei}</span>
                  </span>
                  <span className="text-xs capitalize text-muted-foreground">
                    {item.status === "in_stock" ? t("In stock") : item.status} ·{" "}
                    {bname(item.branch_id)}
                  </span>
                </CommandItem>
              ))}
              {results.products.map((p) => (
                <CommandItem
                  key={p.id}
                  value={`product:${p.id}`}
                  onSelect={() =>
                    pick(`${p.brand} ${p.model}`, () =>
                      navigate({
                        to: "/inventory",
                        search: {
                          tab: "products",
                          q: undefined,
                          branch: undefined,
                          status: undefined,
                        },
                      }),
                    )
                  }
                >
                  <Boxes className="h-4 w-4" />
                  <span className="min-w-0 flex-1 truncate">
                    {p.brand} {p.model}
                    {p.variant ? ` ${p.variant}` : ""}
                  </span>
                  <span className="text-xs text-muted-foreground">{t("Products")}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {!searching && isImeiQuery && !imeiInStock && (
            // Plain note, not a CommandItem: a typed/scanned IMEI that is
            // not in stock has no result to open, so the palette says so
            // plainly instead of offering a dead link. (A camera scan still
            // opens /imei/<imei> directly — the detail page shows not-found.)
            <div className="flex items-center gap-2 px-3 py-3 text-sm text-muted-foreground">
              <ScanLine className="h-4 w-4 shrink-0" />
              {t("This IMEI was not found")} — {scannedImei}
            </div>
          )}
          {!searching && results.purchases.length > 0 && (
            <CommandGroup heading={`${t("Purchases")} (${results.purchases.length})`}>
              {results.purchases.map((p) => (
                <CommandItem
                  key={p.id}
                  value={`purchase:${p.id}`}
                  onSelect={() =>
                    pick(p.supplier_invoice ?? p.supplierName ?? "", () =>
                      navigate({
                        to: "/purchases",
                        // Prefills the History-tab PO filter (W2's URL
                        // filters); the tab itself is not URL-driven, so the
                        // user still lands on the Orders tab.
                        search: {
                          hq: undefined,
                          hsupplier: undefined,
                          hstatus: undefined,
                          hfrom: undefined,
                          hto: undefined,
                          hpo: p.supplier_invoice ?? undefined,
                        },
                      }),
                    )
                  }
                >
                  <PackagePlus className="h-4 w-4" />
                  <span className="min-w-0 flex-1 truncate">
                    {p.supplier_invoice ?? p.supplierName ?? "—"}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {p.supplierName ?? ""} · {taka(p.total)}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {!searching && results.suppliers.length > 0 && (
            <CommandGroup heading={`${t("Suppliers")} (${results.suppliers.length})`}>
              {results.suppliers.map((s) => (
                <CommandItem
                  key={s.id}
                  value={`supplier:${s.id}`}
                  onSelect={() =>
                    pick(s.name, () =>
                      navigate({
                        to: "/purchases",
                        search: {
                          hq: undefined,
                          hsupplier: s.id,
                          hstatus: undefined,
                          hfrom: undefined,
                          hto: undefined,
                          hpo: undefined,
                        },
                      }),
                    )
                  }
                >
                  <Store className="h-4 w-4" />
                  <span className="min-w-0 flex-1 truncate">{s.name}</span>
                  <span className="text-xs text-muted-foreground">{s.phone ?? ""}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {!searching && results.transfers.length > 0 && (
            <CommandGroup heading={`${t("Transfers")} (${results.transfers.length})`}>
              {results.transfers.map((tr) => (
                <CommandItem
                  key={tr.id}
                  value={`transfer:${tr.id}`}
                  onSelect={() =>
                    pick(tr.transfer_no, () =>
                      navigate({
                        to: "/transfers",
                        // Prefills the Transfers search box (W2's URL filter).
                        search: {
                          q: tr.transfer_no,
                          fromB: undefined,
                          toB: undefined,
                          status: undefined,
                          from: undefined,
                          to: undefined,
                        },
                      }),
                    )
                  }
                >
                  <ArrowLeftRight className="h-4 w-4" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    {tr.transfer_no}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {bname(tr.from_branch_id)} → {bname(tr.to_branch_id)} · {tr.status}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
        </CommandList>
        <div className="flex items-center justify-between gap-2 border-t px-3 py-2">
          <ScanButton
            label={t("Scan IMEI")}
            onScan={(code) => {
              // Camera scan always opens the IMEI detail page, even when the
              // code is not in stock — the detail page shows "not found".
              const imei = extractImei(code) ?? code;
              remember(imei);
              close();
              openImei(imei);
            }}
          />
          {showRecents ? (
            <Button variant="ghost" size="sm" onClick={clearRecents}>
              {t("Clear recent searches")}
            </Button>
          ) : (
            <span className="hidden text-xs text-muted-foreground sm:inline">
              {t("Type to search — Ctrl K to open")}
            </span>
          )}
        </div>
      </CommandDialog>
    </>
  );
}
