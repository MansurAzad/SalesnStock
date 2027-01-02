import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { enqueue, isNetworkError, offlineSoldIds, useOutbox } from "@/lib/offline";
import { supabase } from "@/integrations/supabase/client";
import { BranchPicker, PageHeader } from "@/components/BranchPicker";
import { productLabel, taka, useBranches, useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { X } from "lucide-react";
import { ScanButton } from "@/components/BarcodeScanner";
import { ButtonPhonePosCard } from "@/components/ButtonPhoneSaleCards";
import { canSeeButtonPhonePosCard } from "@/lib/button-phone";
import { matchesImei } from "@/lib/imei";
import { dhakaDate, localToday } from "@/lib/date";
import { EntryDateField } from "@/components/EntryDateField";
import { applyEntryDate } from "@/lib/entry-date";
import { SALE_METHODS, methodLabel } from "@/lib/payment-methods";
import { fetchAllPages } from "@/lib/paginated-query";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { calculatePartnerFinancing } from "@/lib/partner-financing";
import { belowCostMessage, posDiscountNeedsApproval } from "@/lib/pos-discount";
import { itemBelowCost } from "@/lib/cost";
import { fetchPriceList, isBelowMinimum } from "@/lib/price-list";
import {
  canAdminCustomerDue,
  canUseCustomerDueAtBranch,
  dueNeedsOverride,
  fetchCustomerDueSummary,
  splitDownPayment,
} from "@/lib/customer-due";
import {
  CASHBACK_METHODS,
  computeAccrualPreview,
  recordPolicyAccrualsForSale,
  type PolicyMaster,
} from "@/lib/policy-incentive";
import type { SupabaseClient } from "@supabase/supabase-js";

export const Route = createFileRoute("/_authenticated/pos")({
  head: () => ({ meta: [{ title: "POS — Dealer ERP" }] }),
  component: POS,
});

type CartLine = {
  item_id: string;
  imei: string;
  label: string;
  // Brand/model/product for the policy-offer preview (0102).
  brand: string;
  model: string;
  product_id: string | null;
  price: number;
  list_price: number;
  // 0114 minimum selling price from the price list (null = none).
  min_price: number | null;
  // No cost field: purchase_price is not readable by the client at all
  // (migration 0091). The below-cost check asks the item_below_cost RPC,
  // which answers a boolean and reveals no amount.
};

function POS() {
  const { t } = useT();
  const { data: me } = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [branch, setBranch] = useState("");
  const [scan, setScan] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [discount, setDiscount] = useState("0");
  const [reason, setReason] = useState("");
  const [saleType, setSaleType] = useState<"cash" | "installment" | "due">("cash");
  // Customer due (বাকি, 0101+0108): admins any branch, a branch
  // manager only their own branch (cash due + down-payment due on
  // partner-financed sales). Sales staff never see it; the RPCs
  // deny them server-side too.
  const [paidNow, setPaidNow] = useState("0");
  const [downDue, setDownDue] = useState("0");
  const [dueDate, setDueDate] = useState(() =>
    new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
  );
  const [overrideReason, setOverrideReason] = useState("");
  const [entryDate, setEntryDate] = useState(() => localToday());
  const [entryReason, setEntryReason] = useState("");
  const [method, setMethod] = useState("cash");
  const [down, setDown] = useState("0");
  const [financePartner, setFinancePartner] = useState("");
  const [payerName, setPayerName] = useState("");
  const [phone, setPhone] = useState("");
  const [custName, setCustName] = useState("");
  const [nid, setNid] = useState("");
  const [busy, setBusy] = useState(false);
  // Optional cashback (0102): only when ticked does the cashback
  // enter the accounts as a brand receivable after the sale.
  const [cashbackGiven, setCashbackGiven] = useState(false);
  const [cashbackMethod, setCashbackMethod] = useState("cash");
  const busyRef = useRef(false);
  const canSell =
    !!me &&
    !!branch &&
    (me.canWriteHq ||
      (me.branch_id === branch &&
        me.roles.some((r) => ["branch_manager", "sales", "accountant"].includes(r))));

  const canGiveDue = canUseCustomerDueAtBranch(me, branch);
  const isDueAdmin = !!me && canAdminCustomerDue(me.roles);
  const box = useOutbox(me?.id);
  const { data: allStock = [] } = useQuery({
    queryKey: ["inventory", branch, "in_stock", "pos"],
    enabled: !!branch,
    queryFn: async () => {
      // No purchase_price: the column is revoked from authenticated
      // (0091), so selecting it would error for every cashier. The
      // below-cost check below uses the item_below_cost RPC instead.
      return fetchAllPages(
        supabase
          .from("inventory_items")
          .select("id,imei,imei2,products(id,brand,model,variant,sale_price)")
          .eq("branch_id", branch)
          .eq("status", "in_stock")
          .order("created_at", { ascending: true }),
        1000,
        { tiebreaker: "id" },
      );
    },
  });
  const { data: branches = [] } = useBranches();
  const { data: financePartners = [] } = useQuery({
    queryKey: ["finance-partners-active"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("finance_partners")
        .select("id,name")
        .eq("active", true)
        .order("name")
        .order("id");
      if (error) throw error;
      return data ?? [];
    },
  });
  const maxDiscountPct = Number(branches.find((b) => b.id === branch)?.max_discount_pct ?? 0);
  // 0114: retail price + minimum from the price list (fallback:
  // catalogue sale_price when offline / no price row).
  const priceList = useQuery({
    queryKey: ["price-list", "pos-default"],
    queryFn: () => fetchPriceList(),
    staleTime: 5 * 60_000,
  });
  const priceByProduct = new Map((priceList.data?.rows ?? []).map((r) => [r.product_id, r]));

  const soldOffline = offlineSoldIds(box.ops);
  const stock = allStock.filter((i) => !soldOffline.has(i.id));

  const debouncedPhone = useDebouncedValue(phone, 400);
  const phoneValid = phone === "" || /^01\d{9}$/.test(phone);
  const { data: existing } = useQuery({
    queryKey: ["customer-phone", branch, debouncedPhone],
    enabled: !!branch && debouncedPhone.length === 11,
    queryFn: async () => {
      // customers.phone is not unique, so take the first match instead of
      // maybeSingle() which errors out when duplicates exist.
      const { data, error } = await supabase
        .from("customers")
        .select("id,name,phone")
        .eq("branch_id", branch)
        .eq("phone", debouncedPhone)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .limit(1);
      if (error) throw error;
      return data?.[0] ?? null;
    },
  });

  // The debounced lookup can still hold the PREVIOUS phone's customer while
  // the cashier edits the number — only trust it when the phone still
  // matches exactly, otherwise checkout re-checks / queues without an id.
  const matchedExisting = existing && phone && existing.phone === phone ? existing : null;
  const { data: dueSummary } = useQuery({
    queryKey: ["customer-due-summary", matchedExisting?.id],
    enabled: canGiveDue && !!matchedExisting,
    queryFn: () => fetchCustomerDueSummary(matchedExisting!.id),
  });

  // Active policies for the offer preview (0102). RLS shows admins
  // everything and branch staff only active own/all-branch policies;
  // a failed read simply hides the offers, never blocks the sale.
  const { data: activePolicies = [] } = useQuery({
    queryKey: ["pos-active-policies", branch],
    enabled: !!branch,
    retry: false,
    staleTime: 60_000,
    refetchOnMount: "always",
    queryFn: async (): Promise<PolicyMaster[]> => {
      const { data, error } = await (supabase as unknown as SupabaseClient)
        .from("policy_master")
        .select("*")
        .eq("active", true);
      if (error) return [];
      return (data ?? []) as PolicyMaster[];
    },
  });
  const offerPreview =
    branch && cart.length > 0
      ? computeAccrualPreview(activePolicies, {
          branch_id: branch,
          sale_type: saleType === "due" ? "customer_credit" : saleType,
          date: dhakaDate(),
          items: cart.map((c) => ({
            imei: c.imei,
            product_id: c.product_id,
            brand: c.brand,
            model: c.model,
            price: c.price,
          })),
        })
      : [];
  const cashbackOffers = offerPreview.filter((l) => l.is_cashback);

  const num = (v: string) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const subtotal = cart.reduce((a, c) => a + c.price, 0);
  const listSubtotal = cart.reduce((a, c) => a + c.list_price, 0);
  const baseDownPayment =
    saleType === "installment" ? Math.min(Math.max(num(down), 0), subtotal) : 0;
  const discountAmount = Math.min(
    Math.max(num(discount), 0),
    saleType === "installment" ? baseDownPayment : subtotal,
  );
  const partnerAmounts =
    saleType === "installment" && baseDownPayment > 0 && baseDownPayment < subtotal
      ? calculatePartnerFinancing(subtotal, baseDownPayment, discountAmount)
      : null;
  const total = partnerAmounts?.netSaleTotal ?? Math.max(0, subtotal - discountAmount);
  // The server measures the discount against the catalogue price, so an edited line price
  // counts as a discount too and needs a reason.
  const effectiveDiscount = Math.max(listSubtotal - total, 0);
  // The server asks for a reason for any discount, and also when the total
  // falls below what the shop paid for the handsets (create_sale compares
  // the cart total with Σ purchase_price). The client can no longer read
  // purchase_price (0091), so each line's share of the total — allocated
  // in proportion to line price, the same split reports use — is checked
  // with the item_below_cost RPC, which reveals only a boolean. That is
  // stricter than the server's cart-level test in one case: a single line
  // priced below its own cost asks for a reason/manager even when the
  // cart total is above total cost. It never misses a below-cost cart:
  // if the total is below Σ cost, at least one line's share is below its
  // cost. The server re-checks at checkout either way.
  const belowCostSnapshot =
    cart.length === 0
      ? ""
      : JSON.stringify({
          total,
          lines: cart.map((c) => [c.item_id, c.price]),
        });
  const debouncedBelowCostSnapshot = useDebouncedValue(belowCostSnapshot, 400);
  const belowCostQuery = useQuery({
    queryKey: ["pos-below-cost", debouncedBelowCostSnapshot],
    enabled: debouncedBelowCostSnapshot !== "",
    retry: false,
    queryFn: async () => {
      const snap = JSON.parse(debouncedBelowCostSnapshot) as {
        total: number;
        lines: [string, number][];
      };
      const snapSubtotal = snap.lines.reduce((a, [, price]) => a + price, 0);
      const checks = await Promise.all(
        snap.lines.map(([itemId, price]) =>
          itemBelowCost(itemId, snapSubtotal > 0 ? (snap.total * price) / snapSubtotal : 0),
        ),
      );
      return checks.some(Boolean);
    },
  });
  // Unknown (still checking, or the RPC failed offline) reads as not
  // below cost for the warning/approval display, but checkout waits for
  // a pending check on the current cart; on RPC error checkout proceeds
  // and the server's own below-cost rule is the backstop (an offline
  // sale is re-checked when it syncs).
  const belowCost =
    cart.length > 0 &&
    debouncedBelowCostSnapshot === belowCostSnapshot &&
    belowCostQuery.data === true;
  const belowCostPending =
    cart.length > 0 &&
    (debouncedBelowCostSnapshot !== belowCostSnapshot || belowCostQuery.isLoading);
  const belowMinimum = cart.some((c) => isBelowMinimum(c.price, c.min_price));
  const needsReason = discountAmount > 0 || effectiveDiscount > 0 || belowCost || belowMinimum;
  // L-5: mirrors the server's own limit check (see src/lib/pos-discount.ts)
  // — effective discount vs the catalogue subtotal for cash sales, and for
  // partner sales the down-payment discount vs the down payment as well.
  // The server stays the final authority at checkout; this only stops the
  // POS demanding (or skipping) a manager approval the server would not.
  const needsApproval = posDiscountNeedsApproval({
    // A due (বাকি) sale discounts like a cash sale.
    saleType: saleType === "installment" ? "installment" : "cash",
    discountAmount,
    effectiveDiscount,
    listSubtotal,
    baseDownPayment,
    maxDiscountPct,
    belowCost,
  });
  const canApprove =
    !!me && (me.canWriteHq || (me.branch_id === branch && me.roles.includes("branch_manager")));
  const downPayment =
    partnerAmounts?.customerDownPayment ??
    (saleType === "installment" ? baseDownPayment - discountAmount : 0);
  const financed =
    partnerAmounts?.partnerReceivable ??
    (saleType === "installment" ? Math.max(0, subtotal - baseDownPayment) : 0);
  const duePaidNow = saleType === "due" ? Math.min(Math.max(num(paidNow), 0), total) : 0;
  const dueAmount = saleType === "due" ? Math.max(0, total - duePaidNow) : 0;
  const downSplit = splitDownPayment({
    subtotal,
    baseDownPayment,
    discount: discountAmount,
    due: saleType === "installment" ? Math.max(num(downDue), 0) : 0,
  });
  const downDueAmount = saleType === "installment" ? downSplit.due : 0;
  const dueOverrideNeeded =
    (saleType === "due" || downDueAmount > 0) &&
    dueNeedsOverride({
      existingDue: dueSummary?.due ?? 0,
      overdueDue: dueSummary?.overdue ?? 0,
      newDue: saleType === "due" ? dueAmount : downDueAmount,
      creditLimit: dueSummary?.credit_limit ?? null,
    });

  function add(imei: string) {
    const it = stock.find((s) => matchesImei(s.imei, imei) || matchesImei(s.imei2, imei));
    if (!it) {
      toast.error("IMEI not available in this branch");
      return;
    }
    if (cart.some((c) => c.item_id === it.id)) {
      toast.error("Already in cart");
      return;
    }
    setCart((cart) =>
      cart.some((c) => c.item_id === it.id)
        ? cart
        : [
            ...cart,
            {
              item_id: it.id,
              imei: it.imei,
              label: productLabel(it.products),
              brand: it.products?.brand ?? "",
              model: it.products?.model ?? "",
              product_id: it.products?.id ?? null,
              price: Number(
                (it.products?.id ? priceByProduct.get(it.products.id)?.retail_price : null) ??
                  it.products?.sale_price ??
                  0,
              ),
              list_price: Number(
                (it.products?.id ? priceByProduct.get(it.products.id)?.retail_price : null) ??
                  it.products?.sale_price ??
                  0,
              ),
              min_price: it.products?.id
                ? (priceByProduct.get(it.products.id)?.min_price ?? null)
                : null,
            },
          ],
    );
    setScan("");
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => e.key === "Enter" && add(scan);

  async function queueOffline(resolvedCustomerId?: string | null) {
    await enqueue(
      "sale",
      {
        branch,
        customer: resolvedCustomerId ?? matchedExisting?.id ?? "",
        phone,
        cust_name: custName.trim() || matchedExisting?.name || "",
        nid,
        items: cart.map((c) => ({
          item_id: c.item_id,
          price: c.price,
          list_price: c.list_price,
          min_price: c.min_price,
        })),
        discount: discountAmount,
        paid: saleType === "cash" ? total : downPayment,
        method,
        sale_type: saleType,
        months: "",
        discount_reason: reason.trim(),
        cashback_given: cashbackGiven && cashbackOffers.length > 0,
        cashback_method: cashbackMethod,
      },
      `Sale ${taka(total)} · ${cart.length} pcs${phone ? " · " + phone : ""}`,
      me?.id,
    );
    toast.success("Offline — sale saved on this device and will sync when internet returns");
    setCart([]);
    setDiscount("0");
    setReason("");
    setDown("0");
    setPhone("");
    setCustName("");
    setNid("");
  }

  async function checkout() {
    if (busyRef.current) return;
    // Validate before any network attempt so a bad entry is surfaced, never
    // queued offline where it would only fail again at sync time.
    if (cart.length === 0) return;
    if (!phoneValid) {
      toast.error("Phone must be 11 digits starting with 01.");
      return;
    }
    if (saleType === "cash" && total <= 0) {
      toast.error("Sale total must be greater than zero.");
      return;
    }
    busyRef.current = true;
    setBusy(true);
    let customerId: string | null = matchedExisting?.id ?? null;
    try {
      // Always attempt the server first: navigator.onLine alone must not
      // queue a sale (the link can be up while onLine lags, and a server
      // validation error must reach the cashier, not the outbox). Only a
      // genuine fetch failure below queues a cash sale.
      if (!customerId && phone) {
        // Re-check server-side: the debounced lookup may not have resolved
        // yet, or may hold a different phone's customer.
        const { data: dup, error: dupError } = await supabase
          .from("customers")
          .select("id")
          .eq("branch_id", branch)
          .eq("phone", phone)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .limit(1);
        if (dupError) throw dupError;
        customerId = dup?.[0]?.id ?? null;
      }
      if (!customerId && phone) {
        if (!custName.trim()) throw new Error("Customer name is required");
        const { data, error } = await supabase
          .from("customers")
          .insert({ branch_id: branch, name: custName.trim(), phone, nid: nid || null })
          .select("id")
          .single();
        if (error) throw error;
        customerId = data.id;
      }
      const saleArgs = {
        _branch: branch,
        _customer: customerId as string,
        _items: cart.map((c) => ({ item_id: c.item_id, price: c.price })),
        _discount: discountAmount,
        _paid: saleType === "cash" ? total : downPayment,
        _method: method,
        _sale_type: saleType,
        _months: null as unknown as number,
        _discount_reason: reason.trim(),
      };
      const { data: saleId, error } =
        saleType === "due"
          ? await (
              supabase as unknown as {
                rpc: (
                  name: string,
                  args: Record<string, unknown>,
                ) => Promise<{ data: string | null; error: Error | null }>;
              }
            ).rpc("create_customer_credit_sale", {
              _branch: branch,
              _customer: customerId as string,
              _items: cart.map((c) => ({ item_id: c.item_id, price: c.price })),
              _discount: discountAmount,
              _paid_now: duePaidNow,
              _method: method,
              _due_date: dueDate,
              _discount_reason: reason.trim() || null,
              _override_reason: overrideReason.trim() || null,
            })
          : saleType === "installment" && downDueAmount > 0
            ? await (
                supabase as unknown as {
                  rpc: (
                    name: string,
                    args: Record<string, unknown>,
                  ) => Promise<{ data: string | null; error: Error | null }>;
                }
              ).rpc("create_partner_financed_sale_with_due", {
                _branch: branch,
                _customer: customerId as string,
                _items: cart.map((c) => ({ item_id: c.item_id, price: c.price })),
                _down_payment: baseDownPayment,
                _down_payment_discount: discountAmount,
                _paid_now: downSplit.paidNow,
                _due_amount: downDueAmount,
                _due_date: dueDate,
                _method: method,
                _partner: financePartner,
                _payer_name: payerName.trim() || null,
                _ref: null,
                _discount_reason: reason.trim() || null,
                _override_reason: overrideReason.trim() || null,
              })
            : saleType === "installment"
              ? await supabase.rpc("create_partner_financed_sale", {
                  _branch: branch,
                  _customer: customerId as string,
                  _items: cart.map((c) => ({ item_id: c.item_id, price: c.price })),
                  _down_payment: baseDownPayment,
                  _down_payment_discount: discountAmount,
                  _method: method,
                  _partner: financePartner,
                  _payer_name: payerName.trim() || null,
                  _ref: null,
                  _discount_reason: reason.trim(),
                })
              : await supabase.rpc("create_sale", saleArgs);
      if (error) throw error;
      // Flexible entry date: shift sale + linked rows to that date.
      try {
        await applyEntryDate("sale", saleId, entryDate, entryReason);
      } catch (e) {
        toast.error(
          `Sale saved with today's date — backdating failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      toast.success("Sale completed");
      // Policy accruals (0102): additive and best-effort — a failure
      // here warns but never undoes or blocks the completed sale;
      // the sale can be calculated later from Policy & Incentive.
      if (saleId) {
        try {
          const recorded = await recordPolicyAccrualsForSale(
            saleId,
            cashbackGiven && cashbackOffers.length > 0,
            cashbackMethod,
          );
          if (recorded.created > 0)
            toast.success(
              `Policy accruals recorded: ${recorded.created} · ${taka(recorded.total)}`,
            );
        } catch {
          toast.warning(
            "Sale saved, but policy accruals could not be recorded — calculate this sale from Policy & Incentive.",
          );
        }
      }
      setCashbackGiven(false);
      setCart([]);
      setDiscount("0");
      setReason("");
      setDown("0");
      setDownDue("0");
      setPaidNow("0");
      setOverrideReason("");
      setPhone("");
      setCustName("");
      setNid("");
      qc.invalidateQueries();
      if (saleId) navigate({ to: "/receipt/$saleId", params: { saleId } });
    } catch (e) {
      if (isNetworkError(e)) {
        if (saleType === "installment" || saleType === "due") {
          toast.error(
            saleType === "due"
              ? "Due (বাকি) sales require an internet connection. Please reconnect before checkout."
              : "Partner-financed sales require an internet connection. Please reconnect before checkout.",
          );
          return;
        }
        if (entryDate !== localToday()) {
          toast.error(
            "Backdated sales require an internet connection. Please reconnect before checkout.",
          );
          return;
        }
        try {
          await queueOffline(customerId);
        } catch (queueError) {
          // Storage failed too: keep the cart so nothing is silently lost.
          toast.error(`Could not save the sale on this device: ${(queueError as Error).message}`);
        }
        return;
      }
      toast.error((e as Error).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <div>
      <PageHeader title={t("POS")}>
        <BranchPicker
          value={branch}
          onChange={(v) => {
            setBranch(v);
            setCart([]);
          }}
        />
      </PageHeader>
      {canSeeButtonPhonePosCard(me?.roles, branch, branches) && (
        <div className="mb-6">
          <ButtonPhonePosCard branch={branch} />
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
        <div className="space-y-4">
          <div className="flex gap-2">
            <Input
              autoFocus
              className="h-12 bg-card font-mono text-lg"
              placeholder={t("Scan or type IMEI") + " ⏎"}
              value={scan}
              onChange={(e) => setScan(e.target.value)}
              onKeyDown={onKey}
              list="imei-list"
            />
            <ScanButton continuous onScan={add} />
          </div>
          <datalist id="imei-list">
            {stock.slice(0, 200).map((s) => (
              <option key={s.id} value={s.imei}>
                {productLabel(s.products)}
              </option>
            ))}
          </datalist>
          <Card className="divide-y">
            {cart.length === 0 && (
              <div className="p-10 text-center text-muted-foreground">
                {t("Cart")} is empty — scan an IMEI
              </div>
            )}
            {cart.map((c, i) => (
              <div key={c.item_id} className="flex items-center gap-4 p-4">
                <div className="flex-1">
                  <div className="font-medium">{c.label}</div>
                  <div className="font-mono text-xs text-muted-foreground">{c.imei}</div>
                </div>
                <Input
                  type="number"
                  min={0}
                  aria-label={`Price for ${c.label}`}
                  className="w-32 text-right"
                  value={c.price}
                  onChange={(e) =>
                    setCart((prev) =>
                      prev.map((x, j) =>
                        j === i ? { ...x, price: Math.max(0, Number(e.target.value) || 0) } : x,
                      ),
                    )
                  }
                />
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove ${c.label} from cart`}
                  onClick={() => setCart((prev) => prev.filter((_, j) => j !== i))}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ))}
          </Card>
          <p className="text-sm text-muted-foreground">
            {stock.length} phones in stock at this branch
          </p>
        </div>

        <Card className="h-fit space-y-4 p-5">
          <div
            className={`grid gap-1 rounded-md bg-muted p-1 ${canGiveDue ? "grid-cols-3" : "grid-cols-2"}`}
          >
            {(canGiveDue
              ? (["cash", "installment", "due"] as const)
              : (["cash", "installment"] as const)
            ).map((s) => (
              <button
                key={s}
                onClick={() => setSaleType(s)}
                aria-pressed={saleType === s}
                className={`rounded py-1.5 text-sm font-medium ${saleType === s ? "bg-card shadow-sm" : "text-muted-foreground"}`}
              >
                {s === "cash" ? t("Cash") : s === "due" ? t("Due (বাকি)") : "Partner finance"}
              </button>
            ))}
          </div>
          <div className="space-y-2">
            <Label className="text-xs">
              {t("Customer")} {saleType === "cash" ? "(optional)" : "(required)"}
            </Label>
            <Input
              placeholder={t("Phone") + " 01XXXXXXXXX"}
              inputMode="numeric"
              maxLength={11}
              value={phone}
              onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 11))}
              aria-invalid={phone.length > 0 && !/^01\d{9}$/.test(phone)}
            />
            {phone.length > 0 && !/^01\d{9}$/.test(phone) && (
              <p className="text-xs text-destructive">Phone must be 11 digits starting with 01.</p>
            )}
            {matchedExisting ? (
              <div className="rounded-md bg-success/10 px-3 py-2 text-sm">
                {matchedExisting.name} · existing customer
              </div>
            ) : phone ? (
              <>
                <Input
                  placeholder={t("Name")}
                  value={custName}
                  onChange={(e) => setCustName(e.target.value)}
                />
                {saleType === "installment" && (
                  <Input placeholder="NID" value={nid} onChange={(e) => setNid(e.target.value)} />
                )}
              </>
            ) : null}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label className="text-xs" htmlFor="pos-discount">
                {saleType === "installment" ? "Down payment discount" : t("Discount")}
              </Label>
              <Input
                id="pos-discount"
                type="number"
                min={0}
                value={discount}
                onChange={(e) => setDiscount(e.target.value)}
              />
            </div>
            {needsReason && (
              <div className="col-span-full">
                <Label className="text-xs" htmlFor="pos-reason">
                  Discount reason
                </Label>
                <Input
                  id="pos-reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. Eid campaign, loyal customer"
                />
                {belowMinimum && (
                  <p className="mt-1 text-xs text-destructive">
                    Below minimum selling price — give an override reason. The server also checks
                    this.
                  </p>
                )}
                {belowCost && (
                  <p className="mt-1 text-xs text-destructive">
                    {/* L-21 + 0091: the client never holds the amount
                        the shop paid, so the warning is always the
                        generic wording with no ৳ figure. */}
                    {belowCostMessage(false, "")}
                  </p>
                )}
              </div>
            )}
            <div>
              <Label className="text-xs" htmlFor="pos-method">
                Method
              </Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger id="pos-method">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SALE_METHODS.map((m) => (
                    <SelectItem key={m} value={m}>
                      {methodLabel(m)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          {saleType === "due" && canGiveDue && (
            <div className="space-y-2">
              {dueSummary && dueSummary.due > 0 && (
                <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm">
                  {t("Existing due")} {taka(dueSummary.due)}
                  {dueSummary.overdue > 0 && ` · ${t("Overdue")} ${taka(dueSummary.overdue)}`}
                  {dueSummary.credit_limit !== null &&
                    ` · ${t("Credit limit")} ${taka(dueSummary.credit_limit)}`}
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Label className="text-xs" htmlFor="pos-paid-now">
                    {t("Paid now")}
                  </Label>
                  <Input
                    id="pos-paid-now"
                    type="number"
                    min={0}
                    value={paidNow}
                    onChange={(e) => setPaidNow(e.target.value)}
                  />
                </div>
                <div>
                  <Label className="text-xs" htmlFor="pos-due-date">
                    {t("Due date")}
                  </Label>
                  <Input
                    id="pos-due-date"
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                  />
                </div>
              </div>
              {dueOverrideNeeded && !isDueAdmin && (
                <p className="text-xs text-destructive">
                  {t(
                    "Credit limit exceeded or old due is overdue — only Super Admin or Dealer House Admin can approve this due sale.",
                  )}
                </p>
              )}
              {dueOverrideNeeded && isDueAdmin && (
                <div>
                  <Label className="text-xs" htmlFor="pos-override">
                    {t("Credit limit exceeded or old due overdue — override reason (required)")}
                  </Label>
                  <Input
                    id="pos-override"
                    value={overrideReason}
                    onChange={(e) => setOverrideReason(e.target.value)}
                  />
                </div>
              )}
            </div>
          )}
          {saleType === "installment" && (
            <div className="space-y-2">
              <div>
                <Label className="text-xs">Financial partner</Label>
                <Select value={financePartner} onValueChange={setFinancePartner}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select financial partner" />
                  </SelectTrigger>
                  <SelectContent>
                    {financePartners.map((partner) => (
                      <SelectItem key={partner.id} value={partner.id}>
                        {partner.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label className="text-xs">Payment sender / settlement brand (optional)</Label>
                <Input
                  value={payerName}
                  onChange={(e) => setPayerName(e.target.value)}
                  placeholder="If payment comes under another brand"
                />
              </div>
              <div>
                <Label className="text-xs" htmlFor="pos-down">
                  Down payment
                </Label>
                <Input
                  id="pos-down"
                  type="number"
                  min={0}
                  value={down}
                  onChange={(e) => setDown(e.target.value)}
                />
              </div>
              {canGiveDue && (
                <div className="space-y-2">
                  {dueSummary && dueSummary.due > 0 && (
                    <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm">
                      {t("Existing due")} {taka(dueSummary.due)}
                      {dueSummary.overdue > 0 && ` · ${t("Overdue")} ${taka(dueSummary.overdue)}`}
                      {dueSummary.credit_limit !== null &&
                        ` · ${t("Credit limit")} ${taka(dueSummary.credit_limit)}`}
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <Label className="text-xs" htmlFor="pos-down-due">
                        {t("Due from down payment (বাকি)")}
                      </Label>
                      <Input
                        id="pos-down-due"
                        type="number"
                        min={0}
                        value={downDue}
                        onChange={(e) => setDownDue(e.target.value)}
                      />
                    </div>
                    <div>
                      <Label className="text-xs" htmlFor="pos-down-due-date">
                        {t("Due date")}
                      </Label>
                      <Input
                        id="pos-down-due-date"
                        type="date"
                        value={dueDate}
                        onChange={(e) => setDueDate(e.target.value)}
                      />
                    </div>
                  </div>
                  {downDueAmount > 0 && !downSplit.valid && (
                    <p className="text-xs text-destructive">{downSplit.error}</p>
                  )}
                  {downDueAmount > 0 && dueOverrideNeeded && isDueAdmin && (
                    <div>
                      <Label className="text-xs" htmlFor="pos-down-override">
                        {t("Credit limit exceeded or old due overdue — override reason (required)")}
                      </Label>
                      <Input
                        id="pos-down-override"
                        value={overrideReason}
                        onChange={(e) => setOverrideReason(e.target.value)}
                      />
                    </div>
                  )}
                  {downDueAmount > 0 && dueOverrideNeeded && !isDueAdmin && (
                    <p className="text-xs text-destructive">
                      {t(
                        "Credit limit exceeded or old due is overdue — only Super Admin or Dealer House Admin can approve this due sale.",
                      )}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
          {offerPreview.length > 0 && (
            <div className="space-y-2 rounded-md bg-accent/10 px-3 py-2 text-sm">
              <div className="font-medium">{t("Active offers")}</div>
              {offerPreview.map((l, i) => (
                <div key={i} className="flex justify-between gap-2">
                  <span>
                    {l.policy_name} · {l.beneficiary.replace(/_/g, " ")}
                    {l.imei ? ` · ${l.imei}` : ""}
                  </span>
                  <span className="tabular">{taka(l.amount)}</span>
                </div>
              ))}
              {cashbackOffers.length > 0 && (
                <div className="space-y-2 border-t pt-2">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={cashbackGiven}
                      onChange={(e) => setCashbackGiven(e.target.checked)}
                    />
                    {t("Cashback given to customer")} (
                    {taka(cashbackOffers.reduce((a, l) => a + l.amount, 0))})
                  </label>
                  {cashbackGiven && (
                    <Select value={cashbackMethod} onValueChange={setCashbackMethod}>
                      <SelectTrigger aria-label="Cashback method">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {CASHBACK_METHODS.map((m) => (
                          <SelectItem key={m} value={m}>
                            {m === "price_reduction" ? "Price reduction" : methodLabel(m)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="space-y-1 border-t pt-3 text-sm tabular">
            {saleType === "installment" ? (
              <>
                {/* Discount comes ONLY from the down payment — the
                    product price stays unchanged (user rule
                    2027-01-02; it previously read as deducted from
                    both the price and the down payment). */}
                <Row l="Product price" v={taka(subtotal)} big />
                {effectiveDiscount > discountAmount && (
                  <Row l="Price adjustment" v={"− " + taka(effectiveDiscount - discountAmount)} />
                )}
                <Row l="Down payment" v={taka(baseDownPayment)} />
                <Row l="Down payment discount" v={"− " + taka(discountAmount)} />
                <Row
                  l="Actual down payment received"
                  v={taka(downDueAmount > 0 ? downSplit.paidNow : downPayment)}
                />
                {downDueAmount > 0 && (
                  <Row l={t("Due from down payment (বাকি)")} v={taka(downDueAmount)} />
                )}
                <Row l="Receivable from financial partner" v={taka(financed)} />
                <Row l="Total to receive" v={taka(total)} />
              </>
            ) : (
              <>
                <Row l="Subtotal" v={taka(listSubtotal)} />
                {effectiveDiscount > discountAmount && (
                  <Row l="Price adjustment" v={"− " + taka(effectiveDiscount - discountAmount)} />
                )}
                <Row l={t("Discount")} v={"− " + taka(discountAmount)} />
                <Row l={t("Total")} v={taka(total)} big />
                {saleType === "due" && (
                  <>
                    <Row l={t("Paid now")} v={taka(duePaidNow)} />
                    <Row l={t("Due (বাকি)")} v={taka(dueAmount)} />
                  </>
                )}
              </>
            )}
          </div>
          <EntryDateField
            value={entryDate}
            onChange={setEntryDate}
            reason={entryReason}
            onReasonChange={setEntryReason}
            id="pos-entry-date"
          />
          <Button
            size="lg"
            className="w-full"
            disabled={
              busy ||
              belowCostPending ||
              cart.length === 0 ||
              !canSell ||
              !phoneValid ||
              (saleType === "cash" && total <= 0) ||
              (needsReason && !reason.trim()) ||
              (needsApproval && !canApprove) ||
              (saleType === "installment" &&
                (!/^01\d{9}$/.test(phone) ||
                  financed <= 0 ||
                  (downDueAmount > 0
                    ? !canGiveDue ||
                      !downSplit.valid ||
                      !dueDate ||
                      (dueOverrideNeeded && (!isDueAdmin || !overrideReason.trim()))
                    : downPayment <= 0) ||
                  !financePartner ||
                  (!matchedExisting && !custName.trim()))) ||
              (saleType === "due" &&
                (!canGiveDue ||
                  !/^01\d{9}$/.test(phone) ||
                  dueAmount <= 0 ||
                  !dueDate ||
                  (dueOverrideNeeded && (!isDueAdmin || !overrideReason.trim())) ||
                  (!matchedExisting && !custName.trim())))
            }
            onClick={checkout}
          >
            {t("Checkout")} ·{" "}
            {taka(
              saleType === "cash"
                ? total
                : saleType === "due"
                  ? duePaidNow
                  : downDueAmount > 0
                    ? downSplit.paidNow
                    : downPayment,
            )}
          </Button>
          {!canSell && (
            <p className="text-xs text-muted-foreground">
              Your account cannot sell at this branch — ask the admin for a sales role.
            </p>
          )}
          {canSell && needsApproval && !canApprove && (
            <p className="text-xs text-destructive">
              This discount is above the {maxDiscountPct}% limit of this showroom — a branch manager
              has to complete the sale.
            </p>
          )}
        </Card>
      </div>
    </div>
  );
}

function Row({ l, v, big }: { l: string; v: string; big?: boolean }) {
  return (
    <div
      className={`flex justify-between ${big ? "font-display text-xl font-semibold" : "text-muted-foreground"}`}
    >
      <span>{l}</span>
      <span>{v}</span>
    </div>
  );
}
