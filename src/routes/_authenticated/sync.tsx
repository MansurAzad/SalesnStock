import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Download, Upload } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { SUPABASE_PROJECT_ID } from "@/integrations/supabase/config";
import { PageHeader } from "@/components/BranchPicker";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  claimOutboxOperation,
  dismiss,
  syncNow,
  useOnline,
  useOutbox,
  deviceName,
  getOwnedOutboxOperations,
  restoreOwnedOutboxOperations,
} from "@/lib/offline";
import { decryptOfflineOperations, encryptOfflineOperations } from "@/lib/offline-backup";
import { resolveOfflineRetailerCreditSale } from "@/lib/retailer-credit";
import { useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { fetchAllPages } from "@/lib/paginated-query";

export const Route = createFileRoute("/_authenticated/sync")({
  head: () => ({
    meta: [
      { title: "Offline sync — Dealer ERP" },
      { name: "description", content: "Entries saved without internet and sync conflicts." },
    ],
  }),
  component: SyncPage,
});

function SyncPage() {
  const { t } = useT();
  const online = useOnline();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const canResolve = !!me && (me.canWriteHq || me.roles.includes("branch_manager"));
  // Dealer approvers (server: is_dealer_approver) may apply an SR's
  // conflicted offline retailer credit sale with an override reason.
  const canDealerApprove =
    !!me &&
    me.roles.some((role) => ["super_admin", "dealer_admin", "dealer_manager"].includes(role));
  // Unknown-owner entries are shown for explicit review, but are never auto-synced.
  const box = useOutbox(me?.id);
  // deviceName() writes to localStorage — resolve it once, not on every render.
  const [device] = useState(deviceName);
  const [backupPassphrase, setBackupPassphrase] = useState("");
  const [backupPassphraseConfirm, setBackupPassphraseConfirm] = useState("");
  const [offlineBackupFile, setOfflineBackupFile] = useState<File | null>(null);
  const [offlineBackupBusy, setOfflineBackupBusy] = useState(false);
  const ownedEntries = box.ops.filter((operation) => operation.user_id === me?.id).length;
  const { data: conflicts = [], error } = useQuery({
    queryKey: ["offline-conflicts"],
    queryFn: async () => {
      return fetchAllPages(
        supabase
          .from("offline_ops")
          .select("*")
          .eq("status", "conflict")
          .eq("resolved", false)
          .order("synced_at", { ascending: false }),
        1000,
        { tiebreaker: "client_ref" },
      );
    },
  });

  const busyRef = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const acquireBusy = (key: string) => {
    if (busyRef.current.has(key)) return false;
    busyRef.current.add(key);
    setBusyKeys(new Set(busyRef.current));
    return true;
  };
  const releaseBusy = (key: string) => {
    busyRef.current.delete(key);
    setBusyKeys(new Set(busyRef.current));
  };

  async function run() {
    const r = await syncNow();
    if (r.error) toast.error(r.error);
    else if (r.applied || r.conflicts)
      toast.success(`${r.applied} synced${r.conflicts ? `, ${r.conflicts} conflicts` : ""}`);
    else toast.info("Nothing to sync");
    qc.invalidateQueries();
  }
  async function dismissOp(ref: string, label: string) {
    // Dismissing a conflict permanently discards the entry — confirm first.
    if (
      !window.confirm(
        `Dismiss "${label}" permanently? This offline entry will be deleted from this device and cannot be recovered.`,
      )
    )
      return;
    if (!acquireBusy(`dismiss:${ref}`)) return;
    try {
      await dismiss(ref);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      releaseBusy(`dismiss:${ref}`);
    }
  }
  async function claimAndSync(ref: string) {
    if (!me?.id || !canResolve) return;
    if (!window.confirm(t("Claiming an ownerless entry confirmation"))) return;
    if (!acquireBusy(`claim:${ref}`)) return;
    try {
      await claimOutboxOperation(ref, me.id);
      if (!online) {
        toast.info(t("Entry claimed; it will sync when online."));
        return;
      }
      const result = await syncNow();
      if (result.error) {
        toast.error(result.error);
      } else if (result.applied || result.conflicts) {
        toast.success(
          `${result.applied} synced${result.conflicts ? `, ${result.conflicts} conflicts` : ""}`,
        );
      } else {
        toast.info(t("Entry claimed; it will sync when online."));
      }
      qc.invalidateQueries();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      releaseBusy(`claim:${ref}`);
    }
  }
  async function resolve(ref: string) {
    if (!acquireBusy(`resolve:${ref}`)) return;
    try {
      const { error } = await supabase
        .from("offline_ops")
        .update({ resolved: true, resolved_by: me?.id ?? null })
        .eq("client_ref", ref);
      if (error) {
        toast.error(error.message);
        return;
      }
      qc.invalidateQueries({ queryKey: ["offline-conflicts"] });
    } finally {
      releaseBusy(`resolve:${ref}`);
    }
  }

  function kindLabel(kind: string): string {
    const labels: Record<string, string> = {
      sale: "POS sale",
      kisti: "Kisti collection",
      expense: "Expense",
      retailer_credit_sale: "Retailer credit sale (offline)",
      retailer_collection: "Retailer collection (offline)",
      accessory_sale: "Accessory sale (offline)",
      sales_order: "Sales order (offline)",
      sr_visit: "SR field visit (offline)",
      sr_consignment_sale: "SR consignment route sale (offline)",
    };
    return t(labels[kind] ?? kind);
  }

  async function approveRetailerSale(ref: string) {
    const reason = window.prompt(
      t(
        "Override reason — apply this offline retailer credit sale despite the credit limit / overdue clash?",
      ),
    );
    if (!reason?.trim()) return;
    if (!acquireBusy(`approve:${ref}`)) return;
    try {
      const result = await resolveOfflineRetailerCreditSale({
        clientRef: ref,
        overrideReason: reason,
      });
      toast.success(`${t("Retailer credit sale applied")} ${result.invoice_no ?? ""}`.trim());
      qc.invalidateQueries();
    } catch (e) {
      // e.g. the IMEI was sold first — first sync wins, stays conflict.
      toast.error((e as Error).message);
    } finally {
      releaseBusy(`approve:${ref}`);
    }
  }

  async function exportOfflineQueue() {
    if (!me?.id) return;
    if (backupPassphrase.length < 12) {
      toast.error(t("Use a passphrase with at least 12 characters."));
      return;
    }
    if (backupPassphrase !== backupPassphraseConfirm) {
      toast.error(t("The passphrases do not match."));
      return;
    }
    setOfflineBackupBusy(true);
    try {
      const operations = await getOwnedOutboxOperations(me.id);
      if (operations.length === 0) {
        toast.info(t("There are no operations owned by your account to export."));
        return;
      }
      const encrypted = await encryptOfflineOperations(
        operations,
        SUPABASE_PROJECT_ID,
        me.id,
        backupPassphrase,
      );
      const url = URL.createObjectURL(
        new Blob([encrypted], { type: "application/json;charset=utf-8" }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `salesnstock-offline-queue-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      toast.success(t("Encrypted offline backup downloaded."));
      setBackupPassphrase("");
      setBackupPassphraseConfirm("");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setOfflineBackupBusy(false);
    }
  }

  async function restoreOfflineQueue() {
    if (!me?.id || !offlineBackupFile) return;
    setOfflineBackupBusy(true);
    try {
      const operations = await decryptOfflineOperations(
        await offlineBackupFile.text(),
        SUPABASE_PROJECT_ID,
        me.id,
        backupPassphrase,
      );
      const added = await restoreOwnedOutboxOperations(me.id, operations);
      toast.success(`${added} ${t("offline operations restored to this device.")}`);
      setBackupPassphrase("");
      setBackupPassphraseConfirm("");
      setOfflineBackupFile(null);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setOfflineBackupBusy(false);
    }
  }

  return (
    <div>
      <PageHeader title={t("Offline sync")}>
        <Badge variant={online ? "default" : "destructive"}>
          {online ? t("Online") : "Offline"}
        </Badge>
        <Button onClick={() => void run()} disabled={!online || box.pending === 0 || box.syncing}>
          Sync now
        </Button>
      </PageHeader>
      {box.error && (
        <p className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {box.error} Entries shown may be incomplete — do not clear browser data; try Sync now
          again.
        </p>
      )}
      <p className="mb-4 text-sm text-muted-foreground">
        Device: <span className="font-mono">{device}</span>.{" "}
        {t(
          "Without internet, POS sales, retailer credit sales and collections, kisti collections and expenses are saved here and sent automatically when the connection returns.",
        )}{" "}
        {t("Entries without a recorded owner are held for review and will not sync automatically.")}{" "}
        {t(
          "If the same phone was sold elsewhere first, the later sale is rejected and listed below for a manager.",
        )}
      </p>
      <h2 className="mb-2 font-semibold">On this device</h2>
      <Card className="mb-8">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Saved</TableHead>
              <TableHead>Entry</TableHead>
              <TableHead>Status</TableHead>
              <TableHead></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {box.ops.map((o) => (
              <TableRow key={o.client_ref}>
                <TableCell className="whitespace-nowrap text-xs">
                  {new Date(o.queued_at).toLocaleString()}
                </TableCell>
                <TableCell>
                  {o.label}
                  <span className="block text-xs text-muted-foreground">{kindLabel(o.kind)}</span>
                </TableCell>
                <TableCell>
                  {!o.user_id ? (
                    <span className="text-sm text-destructive">{t(o.error ?? "")}</span>
                  ) : o.state === "pending" ? (
                    <span className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">Waiting</Badge>
                      {!!o.attempts && (
                        <span className="text-xs text-muted-foreground">
                          {o.attempts} failed attempt{o.attempts === 1 ? "" : "s"}
                          {o.error ? ` — ${o.error}` : ""}; will retry
                        </span>
                      )}
                    </span>
                  ) : (
                    <span className="text-sm text-destructive">{o.error}</span>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  {!o.user_id ? (
                    canResolve ? (
                      <div className="flex justify-end gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyKeys.has(`claim:${o.client_ref}`)}
                          onClick={() => void claimAndSync(o.client_ref)}
                        >
                          {t("Claim & sync")}
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={busyKeys.has(`dismiss:${o.client_ref}`)}
                          onClick={() => {
                            if (
                              window.confirm(
                                t(
                                  "Discard this ownerless offline entry permanently? This cannot be undone.",
                                ),
                              )
                            ) {
                              if (!acquireBusy(`dismiss:${o.client_ref}`)) return;
                              void dismiss(o.client_ref)
                                .catch((e: Error) => toast.error(e.message))
                                .finally(() => releaseBusy(`dismiss:${o.client_ref}`));
                            }
                          }}
                        >
                          {t("Discard")}
                        </Button>
                      </div>
                    ) : (
                      <span className="text-sm text-muted-foreground">
                        {t("Needs manager review")}
                      </span>
                    )
                  ) : o.state === "conflict" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busyKeys.has(`dismiss:${o.client_ref}`)}
                      onClick={() => void dismissOp(o.client_ref, o.label)}
                    >
                      Dismiss
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
            {box.ops.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                  Nothing waiting.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      <Card className="mb-8 space-y-4 p-5">
        <div>
          <h2 className="font-semibold">{t("Encrypted recovery for this device")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(
              "Scheduled server backups cannot see a device while it is offline. Export your own unsynced operations to an encrypted file and keep it in a separate secure location.",
            )}
          </p>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor="offline-backup-passphrase" className="text-sm font-medium">
              {t("Backup passphrase (at least 12 characters)")}
            </label>
            <Input
              id="offline-backup-passphrase"
              type="password"
              autoComplete="new-password"
              value={backupPassphrase}
              onChange={(event) => setBackupPassphrase(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <label htmlFor="offline-backup-confirm" className="text-sm font-medium">
              {t("Confirm export passphrase")}
            </label>
            <Input
              id="offline-backup-confirm"
              type="password"
              autoComplete="new-password"
              value={backupPassphraseConfirm}
              onChange={(event) => setBackupPassphraseConfirm(event.target.value)}
            />
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() => void exportOfflineQueue()}
            disabled={offlineBackupBusy || ownedEntries === 0 || !me?.id}
          >
            <Download className="mr-2 h-4 w-4" />
            {t("Encrypt and export my offline entries")}
          </Button>
          <span className="self-center text-xs text-muted-foreground">
            {ownedEntries} {t("entries owned by this account")}
          </span>
        </div>
        <div className="grid gap-3 border-t pt-4 sm:grid-cols-[1fr_auto]">
          <Input
            key={offlineBackupFile?.name ?? "no-offline-backup"}
            type="file"
            accept=".json,application/json"
            aria-label={t("Encrypted offline backup file")}
            onChange={(event) => setOfflineBackupFile(event.target.files?.[0] ?? null)}
          />
          <Button
            onClick={() => void restoreOfflineQueue()}
            disabled={offlineBackupBusy || !offlineBackupFile || !me?.id}
          >
            <Upload className="mr-2 h-4 w-4" />
            {t("Decrypt and restore to this device")}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {t(
            "Import merges by operation ID and never replaces an existing local entry. The passphrase and project account must match the export.",
          )}
        </p>
      </Card>
      <h2 className="mb-2 font-semibold">Rejected on sync (all devices)</h2>
      {error && (
        <p className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Could not load the rejected entries: {error.message}
        </p>
      )}
      <Card>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Made offline</TableHead>
              <TableHead>Device</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Reason</TableHead>
              <TableHead></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {conflicts.map((c) => (
              <TableRow key={c.client_ref}>
                <TableCell className="whitespace-nowrap text-xs">
                  {new Date(c.queued_at).toLocaleString()}
                </TableCell>
                <TableCell className="font-mono text-xs">{c.device}</TableCell>
                <TableCell>{kindLabel(c.kind)}</TableCell>
                <TableCell className="text-sm text-destructive">{c.error}</TableCell>
                <TableCell className="text-right">
                  <div className="flex flex-wrap justify-end gap-2">
                    {canDealerApprove && c.kind === "retailer_credit_sale" && (
                      <Button
                        size="sm"
                        disabled={busyKeys.has(`approve:${c.client_ref}`)}
                        onClick={() => void approveRetailerSale(c.client_ref)}
                      >
                        {t("Approve & apply")}
                      </Button>
                    )}
                    {canResolve && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyKeys.has(`resolve:${c.client_ref}`)}
                        onClick={() => void resolve(c.client_ref)}
                      >
                        Mark handled
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
            {conflicts.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                  No conflicts.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
