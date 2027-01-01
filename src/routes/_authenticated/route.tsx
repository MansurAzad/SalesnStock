import {
  createFileRoute,
  Link,
  Outlet,
  redirect,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { del as idbDel } from "idb-keyval";
import { supabase } from "@/integrations/supabase/client";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";
import {
  canAccessMenu,
  menuKeyForPath,
  navPathForLocation,
  useMe,
  roleLabel,
  useSettings,
} from "@/lib/erp";
import { useT } from "@/lib/i18n";
import {
  MENU_LONG_PRESS_MS,
  filterEssentialNav,
  isManagerMenuSimplified,
  useManagerMenuToggle,
} from "@/lib/manager-menu";
import {
  LayoutDashboard,
  Boxes,
  ArrowLeftRight,
  ShoppingCart,
  Receipt,
  Users,
  CalendarClock,
  Wallet,
  Store,
  ShieldCheck,
  LogOut,
  Menu,
  X,
  Landmark,
  IdCard,
  Barcode,
  Settings,
  FileBarChart,
  Sparkles,
  Crown,
  PackagePlus,
  ReceiptText,
  History,
  Wrench,
  MessageSquare,
  MoonStar,
  Handshake,
  Eye,
  Gift,
  Tags,
  ShieldAlert,
  ClipboardList,
  Truck,
  MapPin,
  Scale,
  Percent,
  MessageCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { GlobalSearch } from "@/components/GlobalSearch";
import { ChatFab } from "@/components/ChatFab";
import { ChatBell } from "@/components/ChatBell";
import { UserAvatar } from "@/components/UserAvatar";
import { Messenger } from "@/components/Messenger";
import { ChatCallProvider } from "@/components/ChatCallProvider";
import { NightlyAutoSaveRunner, NightlyCatchupRunner } from "@/components/NightlyAutoSave";
import { openMessenger } from "@/lib/messenger";
import { cleanupPushOnSignOut } from "@/lib/push";
import { clearChatSignedUrlCache } from "@/lib/chat";
import { clearAvatarSignedUrlCache } from "@/lib/avatar";
import { useEffect, useRef, useState } from "react";
import { logoSrc } from "@/lib/brand";
import { syncNow, useOnline, useOutbox } from "@/lib/offline";
import { toast } from "sonner";
import { CloudOff, RefreshCw, Cloud } from "lucide-react";

export const Route = createFileRoute("/_authenticated")({
  ssr: false,
  beforeLoad: async () => {
    // getSession reads the saved login on this device, so the app still opens offline.
    const { data } = await supabase.auth.getSession();
    if (!data.session) throw redirect({ to: "/auth" });
  },
  component: Layout,
});

const nav = [
  { key: "dashboard", to: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  // Manager shop report: visible to branch_manager only (canAccessMenu
  // gates "my-shop-report" to exactly that role). Placed first so a
  // shop manager finds their own report immediately; it is also in the
  // mobile bottom nav (first three visible items) for the same reason.
  { key: "my-shop-report", to: "/my-shop-report", label: "My shop report", icon: Store },
  { key: "pos", to: "/pos", label: "POS", icon: ShoppingCart },
  { key: "inventory", to: "/inventory", label: "Inventory", icon: Boxes },
  { key: "inventory", to: "/service", label: "Service history", icon: Wrench },
  { key: "purchases", to: "/purchases", label: "Purchases", icon: PackagePlus },
  { key: "transfers", to: "/transfers", label: "Transfers", icon: ArrowLeftRight },
  { key: "sales", to: "/sales", label: "Sales", icon: Receipt },
  { key: "customers", to: "/customers", label: "Customers", icon: Users },
  // Customer Due (0101): canAccessMenu gates it to Super Admin +
  // Dealer House Admin only — branch managers never see this entry.
  { key: "customer-due", to: "/customer-due", label: "Customer Due", icon: Wallet },
  // Retailers: approvers/readers see all, an SR only their own (RLS).
  { key: "retailers", to: "/retailers", label: "Retailers", icon: Handshake },
  // Policy / Incentive (0102): canAccessMenu gates it to admins
  // (full), branch managers (view/apply own branch) and SRs (own
  // accruals only).
  { key: "policy-incentive", to: "/policy-incentive", label: "Policy & Incentive", icon: Gift },
  // Price List 360 (0114): all staff view retailer/retail prices;
  // dealer price masked server-side for SR/sales/branch managers.
  { key: "price-list", to: "/price-list", label: "Price list", icon: Tags },
  // DOA / warranty claims (0116): managers manage, SR own
  // retailers, branch manager own branch, accountant/owner/
  // auditor read-only (canAccessMenu + 0116 RPCs enforce).
  { key: "claims", to: "/claims", label: "DOA & warranty", icon: ShieldAlert },
  // Sales orders (0117): dealer approvers manage, SR own orders,
  // accountant/auditor/owner read-only (canAccessMenu + RPCs).
  { key: "sales-orders", to: "/sales-orders", label: "Sales orders", icon: ClipboardList },
  // SR field (0118): routes/visits/daily activity; dealer
  // approvers view all, SR own only, branch manager nothing.
  { key: "sr-field", to: "/sr-field", label: "SR field", icon: MapPin },
  // SR consignment / van-sales (0127): issue challan, route
  // sale, return, deposit, retailer due, settlement summary
  // with quantity + taka for every category. Dealer approvers
  // manage, SR own custody only, owner/accountant/auditor read.
  { key: "sr-consignment", to: "/sr-consignment", label: "SR consignment", icon: Truck },
  // Bank/MFS reconciliation (0119): admins/accountant manage,
  // dealer manager/auditor/owner view, branch manager own
  // branch read-only; SR/sales nothing (canAccessMenu + RPCs).
  { key: "bank-recon", to: "/bank-recon", label: "Bank reconciliation", icon: Scale },
  // Dealer Manager read-only view (0120): dealer_manager +
  // Super Admin preview; accounting/policy reading only, no
  // entry, settlement or approval (canAccessMenu + 0120 RPCs).
  { key: "dealer-view", to: "/dealer-view", label: "Dealer Manager view", icon: Eye },
  // VAT / Mushak (0121, DEFAULT OFF): admins/accountant
  // manage, dealer manager read-only (canAccessMenu + RPCs).
  { key: "vat-mushak", to: "/vat-mushak", label: "VAT / Mushak", icon: Percent },
  // WhatsApp centre (0122): preview/approval queue, no fake
  // sent; managers all, SR own retailers, branch manager own
  // branch, sales limited (canAccessMenu + 0122 RPCs).
  { key: "whatsapp", to: "/whatsapp", label: "WhatsApp centre", icon: MessageCircle },
  // SIM/spare/bin/import (0123): canAccessMenu + RPCs enforce scope/cost.
  { key: "stock-extras", to: "/stock-extras", label: "SIM, spare, bins & import", icon: Boxes },
  // Payroll + retailer portal (0124): canAccessMenu + RPCs enforce privacy.
  { key: "payroll", to: "/payroll", label: "Payroll & retailer portal", icon: Wallet },
  { key: "installments", to: "/installments", label: "Installments", icon: CalendarClock },
  { key: "accounts", to: "/accounts", label: "Accounts", icon: Wallet },
  { key: "expenses", to: "/expenses", label: "Expenses", icon: ReceiptText },
  { key: "finance", to: "/finance", label: "Finance", icon: Landmark },
  { key: "employees", to: "/employees", label: "Employees", icon: IdCard },
  { key: "labels", to: "/labels", label: "Labels", icon: Barcode },
  { key: "reports", to: "/reports", label: "Reports", icon: FileBarChart },
  { key: "insights", to: "/insights", label: "AI insights", icon: Sparkles },
  { key: "boss", to: "/boss", label: "Owner dashboard", icon: Crown },
  // Full accounting (0097): canAccessMenu gates it to owner /
  // super_admin / accountant / auditor.
  { key: "accounting", to: "/accounting", label: "Accounting", icon: Landmark },
  // Nightly 11pm reports: Super Admin + branch/dealer-house managers
  // (canAccessMenu gates "nightly-reports"; RLS scopes managers).
  { key: "nightly-reports", to: "/nightly-reports", label: "Nightly reports", icon: MoonStar },
  { key: "branches", to: "/branches", label: "Branches", icon: Store, hq: true },
  { key: "users", to: "/users", label: "Users", icon: ShieldCheck, hq: true },
  { key: "sync", to: "/sync", label: "Offline sync", icon: RefreshCw },
  { key: "audit", to: "/audit", label: "Audit log", icon: History, hq: true },
  { key: "settings", to: "/settings", label: "Settings", icon: Settings, hq: true },
] as const;

function Layout() {
  const { data: me, isLoading } = useMe();
  const { t, lang, setLang } = useT();
  const { data: settings } = useSettings();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const activePath = navPathForLocation(path);
  const qc = useQueryClient();
  const navigate = useNavigate();

  async function signOut() {
    // H3: while still signed in (row delete needs my RLS rights),
    // drop this device's push subscription, badge, widget totals
    // and cached pages so the next account on this phone inherits
    // none of them. Never throws; sign-out proceeds regardless.
    await cleanupPushOnSignOut();
    clearChatSignedUrlCache();
    clearAvatarSignedUrlCache();
    await qc.cancelQueries();
    qc.clear();
    // The query cache is persisted to IndexedDB — drop it too, otherwise the
    // next user on this device could see the previous user's data.
    try {
      await idbDel(`erp-query-cache:${SUPABASE_PROJECT_ID}`);
    } catch {
      /* nothing persisted */
    }
    // The offline queue is not cleared: it holds sales that have not reached the
    // server yet. Every entry carries the user who made it, so the next user on
    // this device never sees or syncs them.
    await supabase.auth.signOut();
    navigate({ to: "/auth", replace: true });
  }

  const noAccess = me && me.roles.length === 0;
  const currentMenu = menuKeyForPath(path);
  const pageAccessAllowed = !currentMenu || (!!me && canAccessMenu(currentMenu, me));
  const permittedNav = nav.filter(
    (item) => (!("hq" in item) || me?.canWriteHq) && !!me && canAccessMenu(item.key, me),
  );
  // Manager menu simplification (2026-12-28): branch/dealer managers
  // see only the essential menus; a two-finger triple tap (mobile) or
  // Ctrl/Cmd+Shift+M reveals every menu they are already permitted
  // to see, repeating it or refreshing hides them again. Display
  // filter only — canAccessMenu/RBAC above decides permission.
  const [open, setOpen] = useState(false);
  const managerSimplified = !!me && isManagerMenuSimplified(me.roles);
  const {
    showAll: showAllMenus,
    tapCount: menuTapCount,
    toggleMenus: toggleAllMenus,
  } = useManagerMenuToggle(managerSimplified, (shown) => {
    // On mobile the sidebar is a drawer: open it so the revealed
    // menus are actually seen. Hiding keeps the drawer as it is.
    if (shown) setOpen(true);
  });
  // Backup for simplified managers (2026-12-28): long-press the
  // bottom Menu button (~0.8s) toggles all menus, for anyone who
  // finds the two-finger triple tap hard. A normal tap still just
  // opens/closes the drawer; the click after a long-press is
  // swallowed so the drawer does not toggle straight back.
  const menuPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuPressStart = useRef<{ x: number; y: number } | null>(null);
  const menuLongPressed = useRef(false);
  const cancelMenuPress = () => {
    if (menuPressTimer.current) clearTimeout(menuPressTimer.current);
    menuPressTimer.current = null;
    menuPressStart.current = null;
  };
  const visibleNav =
    managerSimplified && !showAllMenus ? filterEssentialNav(permittedNav) : permittedNav;
  useEffect(() => {
    setOpen(false);
  }, [path]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  const bottom = visibleNav.slice(0, 3);
  const online = useOnline();
  const box = useOutbox(me?.id);
  useEffect(() => {
    if (!online) return;
    const run = async () => {
      const r = await syncNow();
      if (r.applied) {
        toast.success(`${r.applied} offline entries synced`);
        qc.invalidateQueries();
      }
      if (r.conflicts)
        toast.error(`${r.conflicts} offline entries could not be applied — see Offline sync`);
    };
    void run();
    const id = setInterval(run, 60000);
    return () => clearInterval(id);
  }, [online, box.pending, qc]);

  // Owner fullscreen: the boss experience is the owner's whole app — no
  // sidebar, top bar or bottom nav around it. The boss page itself
  // carries the only way out (nightly settings + sign out, top right).
  // Every other role, and the owner on any other page (e.g. /settings),
  // keeps the normal layout below.
  const isOwner = (me?.roles ?? []).includes("owner");
  if (isOwner && path.startsWith("/boss")) {
    return (
      <div className="min-h-[100dvh]">
        <Outlet />
        {/* Messenger only — no FAB, no sidebar here: the boss page
            carries its own messages button in its top bar. */}
        <Messenger />
        {/* Missed 22:00/23:00 nightly delivery catch-up on open. */}
        <NightlyCatchupRunner />
        {/* Audio calls: always listening, even on the owner screen. */}
        <ChatCallProvider />
      </div>
    );
  }

  return (
    <div className="flex min-h-[100dvh]">
      {open && (
        <div
          className="fixed inset-0 z-40 bg-foreground/50 md:hidden print:hidden"
          onClick={() => setOpen(false)}
        />
      )}
      <aside
        className={`print:hidden fixed inset-y-0 left-0 z-50 flex h-[100dvh] w-64 shrink-0 flex-col bg-sidebar text-sidebar-foreground transition-transform duration-200 md:sticky md:top-0 md:w-60 md:translate-x-0 ${open ? "translate-x-0" : "-translate-x-full"}`}
      >
        <div className="flex items-center gap-2 px-5 py-5 font-display font-semibold">
          <img
            src={logoSrc(settings?.logo_url)}
            alt="Logo"
            className="h-8 w-8 rounded-md bg-card object-contain p-0.5"
          />{" "}
          <span className="flex-1 truncate">{settings?.company_name ?? "Dealer ERP"}</span>
          <button className="md:hidden" onClick={() => setOpen(false)} aria-label="Close menu">
            <X className="h-5 w-5" />
          </button>
        </div>
        <nav className="flex-1 space-y-0.5 overflow-y-auto px-3">
          {managerSimplified && showAllMenus && (
            <div className="mb-2 flex items-center gap-2 rounded-md bg-sidebar-accent px-3 py-1.5 text-xs font-semibold">
              <Eye className="h-3.5 w-3.5" /> {t("All menus shown")}
            </div>
          )}
          {visibleNav.map((n) => {
            const active = activePath.startsWith(n.to);
            return (
              <Link
                key={n.to}
                to={n.to}
                onClick={() => setOpen(false)}
                className={`flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors ${
                  active
                    ? "bg-sidebar-primary text-sidebar-primary-foreground font-semibold"
                    : "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                }`}
              >
                <n.icon className="h-4 w-4" /> {t(n.label)}
              </Link>
            );
          })}
          {/* Messages is an action, not a route: it opens the messenger
              panel (mounted below) instead of navigating. */}
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              openMessenger();
            }}
            className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          >
            <MessageSquare className="h-4 w-4" /> {t("Messages")}
          </button>
        </nav>
        <div className="space-y-3 border-t border-sidebar-border p-4 text-xs">
          <div className="flex rounded-md bg-sidebar-accent p-0.5">
            {(["en", "bn"] as const).map((l) => (
              <button
                key={l}
                onClick={() => setLang(l)}
                aria-pressed={lang === l}
                aria-label={l === "en" ? "Switch to English" : "Switch to Bangla"}
                className={`flex-1 rounded py-1 ${lang === l ? "bg-sidebar-primary text-sidebar-primary-foreground" : ""}`}
              >
                {l === "en" ? "English" : "বাংলা"}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <UserAvatar
              name={me?.full_name ?? me?.email ?? "?"}
              avatarPath={me?.avatar_url}
              className="h-9 w-9"
              textClassName="text-xs"
            />
            <div className="min-w-0">
              <div className="truncate font-medium text-sidebar-accent-foreground">
                {me?.full_name ?? me?.email}
              </div>
              <div className="opacity-60">
                {me?.roles.map((r) => roleLabel[r]).join(", ") || "No role"}
              </div>
            </div>
          </div>
          <button
            onClick={signOut}
            className="flex items-center gap-2 opacity-80 hover:opacity-100"
          >
            <LogOut className="h-3.5 w-3.5" /> {t("Sign out")}
          </button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-3 pb-24 sm:p-5 sm:pb-24 md:p-8 print:p-0">
        <header className="print:hidden mb-4 flex items-center gap-2">
          <GlobalSearch />
          <ChatBell />
        </header>
        {(!online || box.pending > 0 || box.conflicts > 0) && (
          <Link
            to="/sync"
            className={`print:hidden mb-4 flex items-center gap-2 rounded-md border px-3 py-2 text-sm ${online ? "border-accent bg-accent/15" : "border-warning bg-warning/15"}`}
          >
            {online ? (
              <Cloud className="h-4 w-4 shrink-0" />
            ) : (
              <CloudOff className="h-4 w-4 shrink-0" />
            )}
            <span className="min-w-0 flex-1">
              {online
                ? t("Online")
                : t(
                    "Offline — sales, retailer credit sales and collections, kisti and expenses are saved on this device",
                  )}
              {box.pending > 0 && ` · ${box.pending} ${t("waiting to sync")}`}
              {box.conflicts > 0 && ` · ${box.conflicts} ${t("need attention")}`}
            </span>
          </Link>
        )}
        {isLoading ? null : noAccess ? (
          <div className="mx-auto mt-24 max-w-md rounded-xl border bg-card p-8 text-center">
            <h2 className="text-xl font-semibold">Waiting for access</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              Your account is created. Ask the Super Admin to assign you a role and branch.
            </p>
            <Button variant="outline" className="mt-4" onClick={signOut}>
              {t("Sign out")}
            </Button>
          </div>
        ) : !pageAccessAllowed ? (
          <div className="mx-auto mt-24 max-w-md rounded-xl border bg-card p-8 text-center">
            <h2 className="text-xl font-semibold">{t("Menu access required")}</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              {t("Your role does not include this menu. Ask an admin to grant access if needed.")}
            </p>
            <Button
              variant="outline"
              className="mt-4"
              onClick={() =>
                navigate({
                  to: (me && canAccessMenu("dashboard", me)
                    ? "/dashboard"
                    : (visibleNav[0]?.to ?? "/dashboard")) as "/dashboard",
                })
              }
            >
              {me && canAccessMenu("dashboard", me) ? t("Go to dashboard") : t("Go to my page")}
            </Button>
          </div>
        ) : (
          <Outlet />
        )}
      </main>
      {managerSimplified && menuTapCount > 0 && (
        <div
          aria-live="polite"
          className="print:hidden pointer-events-none fixed inset-x-0 bottom-20 z-50 flex justify-center md:bottom-6"
        >
          <div className="flex items-center gap-2 rounded-full bg-foreground/85 px-4 py-2 text-xs font-semibold text-background shadow-lg">
            <span aria-hidden="true" className="flex gap-1">
              {[1, 2, 3].map((n) => (
                <span
                  key={n}
                  className={`h-2 w-2 rounded-full ${n <= menuTapCount ? "bg-background" : "bg-background/35"}`}
                />
              ))}
            </span>
            {t(
              menuTapCount === 1
                ? "Tap with two fingers 2 more times"
                : "Tap with two fingers 1 more time",
            )}
          </div>
        </div>
      )}
      <nav className="print:hidden fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t bg-card pb-[env(safe-area-inset-bottom)] md:hidden">
        {bottom.map((n) => {
          const active = activePath.startsWith(n.to);
          return (
            <Link
              key={n.to}
              to={n.to}
              className={`flex flex-col items-center gap-0.5 py-2 text-[11px] ${active ? "font-semibold text-primary" : "text-muted-foreground"}`}
            >
              <n.icon className="h-5 w-5" /> {t(n.label)}
            </Link>
          );
        })}
        <button
          onClick={() => {
            if (menuLongPressed.current) {
              menuLongPressed.current = false;
              return;
            }
            setOpen((o) => !o);
          }}
          onPointerDown={(e) => {
            if (!managerSimplified) return;
            menuLongPressed.current = false;
            menuPressStart.current = { x: e.clientX, y: e.clientY };
            menuPressTimer.current = setTimeout(() => {
              menuLongPressed.current = true;
              toggleAllMenus();
            }, MENU_LONG_PRESS_MS);
          }}
          onPointerMove={(e) => {
            const start = menuPressStart.current;
            if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 12) {
              cancelMenuPress();
            }
          }}
          onPointerUp={cancelMenuPress}
          onPointerLeave={cancelMenuPress}
          onPointerCancel={cancelMenuPress}
          onContextMenu={(e) => {
            if (managerSimplified) e.preventDefault();
          }}
          aria-label="Menu"
          className={`flex select-none flex-col items-center gap-0.5 py-2 text-[11px] [-webkit-touch-callout:none] ${open ? "font-semibold text-primary" : "text-muted-foreground"}`}
        >
          {open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />} {t("Menu")}
        </button>
      </nav>
      {/* In-app chat: the FAB (with the unread badge) and the panel
          itself, available on every page in the normal layout. */}
      <ChatFab />
      {/* Nightly report auto-save pass (no-op unless enabled). */}
      <NightlyAutoSaveRunner />
      <NightlyCatchupRunner />
      <Messenger />
      {/* Audio calls: incoming ring + call screen on every page. */}
      <ChatCallProvider />
    </div>
  );
}
