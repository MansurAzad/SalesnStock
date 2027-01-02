import { createFileRoute } from "@tanstack/react-router";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText } from "ai";
import type { Database } from "@/integrations/supabase/types";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "@/integrations/supabase/config";
import { dhakaDate, dhakaDayStartIso } from "@/lib/date";
import {
  canAccessInsights,
  dhakaDayOf,
  summariseExpenses,
  summariseOtherStock,
  summarisePartnerReceivables,
} from "@/lib/insights-facts";
import { canSeeCost, fetchItemCosts } from "@/lib/cost";
import { isZeroCostLine, lineCost, lineProductLabel, lineQty } from "@/lib/report-math";
import { untypedFrom } from "@/lib/paginated-query";

const RUN = "X-Lovable-AIG-Run-ID";

type InsightSaleRow = {
  created_at: string;
  total: number | string;
  paid: number | string;
  discount: number | string;
  sale_type: string;
  payment_method: string;
  branch_id: string;
  sale_items:
    | {
        price: number | string;
        qty?: number | string | null;
        unit_cost?: number | string | null;
        item_id?: string | null;
        product_id?: string | null;
        products?: { brand?: string | null; model?: string | null; variant?: string | null } | null;
        inventory_items?: {
          id?: string | null;
          products?: {
            brand?: string | null;
            model?: string | null;
            variant?: string | null;
          } | null;
        } | null;
      }[]
    | null;
};
type QtyStockRow = {
  id: string;
  qty_on_hand: number | string;
  qty_damaged: number | string;
  products?: { brand?: string | null; model?: string | null; variant?: string | null } | null;
};

export const Route = createFileRoute("/api/insights")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (!token) return new Response("Sign in required", { status: 401 });
        const sb = createClient<Database>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });
        const { data: u } = await sb.auth.getUser(token);
        if (!u.user) return new Response("Sign in required", { status: 401 });

        const body = (await request.json().catch(() => ({}))) as {
          question?: string;
          branchId?: string | null;
          days?: number;
        };
        const question = String(body.question ?? "")
          .slice(0, 2000)
          .trim();
        if (!question) return new Response("Please type a question", { status: 400 });
        const days = Math.min(Math.max(Number(body.days) || 30, 1), 365);
        // M-9: ONE Dhaka calendar window for every period table. The
        // window starts at Dhaka midnight `days` ago: sales, transactions
        // and purchases filter on the equivalent UTC instant, expenses
        // filter on the Dhaka date itself (expense_date is a date
        // column). Kisti has no date filter and is labelled all_time in
        // the facts below; inventory is current stock by design.
        // Exactly `days` Dhaka calendar days including today.
        const sinceDay = dhakaDate(new Date(Date.now() - (days - 1) * 86400000));
        const sinceInstant = dhakaDayStartIso(sinceDay);

        // L-21: role/menu gate — mirror the Insights page gate
        // (canAccessMenu("insights", me) in _authenticated/route.tsx via
        // ROLE_MENU_DEFAULTS in src/lib/erp.ts). The facts below contain
        // cost/profit aggregates, so `sales` and `branch_manager` users
        // must not reach them through the API even though the UI hides
        // the page from them. user_roles is readable for one's own rows
        // ("read own or hq roles", 0000:209), so this query works for
        // every signed-in user. Fail closed on any error.
        const { data: roleRows, error: rolesError } = await sb
          .from("user_roles")
          .select("role,extra_menus")
          .eq("user_id", u.user.id);
        if (rolesError || !roleRows) {
          return new Response("Insights access required", { status: 403 });
        }
        const roles = roleRows.map((r) => r.role);
        const menuGrants = roleRows.flatMap((r) => r.extra_menus ?? []);
        const canWriteHq = roles.some((r) => r === "super_admin" || r === "dealer_admin");
        // Cost/profit facts follow can_see_cost (0091), which is narrower
        // than the insights gate: a branch_manager/sales user granted the
        // insights menu gets the report without profit or stock-at-cost.
        // This route runs as the signed-in user (publishable key + their
        // bearer token), not service role, so purchase_price cannot be
        // selected directly — costs come from the inventory_item_costs
        // RPC on this same client, which returns nothing for other roles.
        const seeCost = canSeeCost(roles);
        if (!canAccessInsights({ roles, canWriteHq, menuGrants })) {
          return new Response("Insights access required", { status: 403 });
        }

        // L-10: explicit server-side branch check — do not rely on RLS
        // alone. A branch user asking for another branch's branchId gets
        // 403 here instead of a silent 200 with empty/partial facts.
        // can_access_branch (0043) is HQ, own branch, or a dealer-house
        // manager (L-18, intentional); RLS stays as the second layer on
        // every query below.
        if (body.branchId) {
          const { data: branchAllowed, error: branchError } = await sb.rpc("can_access_branch", {
            _uid: u.user.id,
            _branch: body.branchId,
          });
          if (branchError || branchAllowed !== true) {
            return new Response("Branch access denied", { status: 403 });
          }
        }

        // All reads run as the signed-in user, so branch permissions apply.
        const itemCols = seeCost
          ? "sale_items(price,qty,unit_cost,item_id,product_id,products(brand,model,variant),inventory_items(id,products(brand,model,variant)))"
          : "sale_items(price,qty,item_id,product_id,products(brand,model,variant),inventory_items(id,products(brand,model,variant)))";
        let salesQ = sb
          .from("sales")
          .select(
            `created_at,total,paid,discount,sale_type,payment_method,branch_id,${itemCols}` as never,
            { count: "exact" },
          )
          .neq("status", "returned")
          .gte("created_at", sinceInstant)
          .order("created_at", { ascending: false })
          .order("id", { ascending: true })
          .limit(3000);
        let invQ = sb
          .from("inventory_items")
          .select("id,status,created_at,branch_id,products(brand,model,variant,sale_price)", {
            count: "exact",
          })
          // M-15: damaged / in-transit rows are fetched too so their
          // cost value gets its own facts lines; only in_stock rows
          // feed the by-model stock table below. The status domain is
          // exactly the five values in the 0000 CHECK constraint, so
          // excluding sold/returned is the same set as
          // in_stock/damaged/in_transit.
          .neq("status", "sold")
          .neq("status", "returned")
          .order("created_at", { ascending: false })
          .order("id", { ascending: true })
          .limit(5000);
        let expQ = sb
          .from("expenses")
          .select("amount,category,method,status,expense_date,branch_id", { count: "exact" })
          .gte("expense_date", sinceDay)
          .order("expense_date", { ascending: false })
          .order("id", { ascending: true })
          .limit(2000);
        let txQ = sb
          .from("transactions")
          .select("kind,category,amount,method,branch_id,created_at", { count: "exact" })
          .gte("created_at", sinceInstant)
          .order("created_at", { ascending: false })
          .order("id", { ascending: true })
          .limit(3000);
        let instQ = sb
          .from("installments")
          .select("amount,paid_amount,due_date,branch_id", { count: "exact" })
          .eq("cancelled", false)
          .order("due_date", { ascending: true })
          .order("id", { ascending: true })
          .limit(4000);
        let purQ = sb
          .from("purchases")
          .select("total,paid,returned,branch_id,created_at", { count: "exact" })
          .gte("created_at", sinceInstant)
          .order("created_at", { ascending: false })
          .order("id", { ascending: true })
          .limit(5000);
        // M-10: partner receivables — pending finance cases (what the
        // partner still owes the showroom) and settlement cash received
        // inside the same Dhaka window (finance_partner_ledger).
        let casesQ = sb
          .from("finance_cases")
          .select("status,amount,partner_id,branch_id,sale_id,sales(total,paid,status)", {
            count: "exact",
          })
          .eq("status", "pending")
          .order("created_at", { ascending: false })
          .order("id", { ascending: true })
          .limit(2000);
        let ledgerQ = sb
          .from("finance_partner_ledger")
          .select("kind,amount,partner_id,branch_id,created_at", { count: "exact" })
          .eq("kind", "received")
          .gte("created_at", sinceInstant)
          .order("created_at", { ascending: false })
          .order("id", { ascending: true })
          .limit(2000);
        let qtyStockQ = untypedFrom(sb, "accessory_stock")
          .select("id,branch_id,qty_on_hand,qty_damaged,created_at,products(brand,model,variant)", {
            count: "exact",
          })
          .order("created_at", { ascending: false })
          .order("id", { ascending: true })
          .limit(5000);
        const partnersQ = sb
          .from("finance_partners")
          .select("id,name", { count: "exact" })
          .order("name")
          .order("id", { ascending: true })
          .limit(1000);
        let branchesQ = sb
          .from("branches")
          .select("id,name", { count: "exact" })
          .order("name")
          .order("id", { ascending: true })
          .limit(1000);
        if (body.branchId) {
          salesQ = salesQ.eq("branch_id", body.branchId);
          invQ = invQ.eq("branch_id", body.branchId);
          expQ = expQ.eq("branch_id", body.branchId);
          txQ = txQ.eq("branch_id", body.branchId);
          instQ = instQ.eq("branch_id", body.branchId);
          purQ = purQ.eq("branch_id", body.branchId);
          casesQ = casesQ.eq("branch_id", body.branchId);
          ledgerQ = ledgerQ.eq("branch_id", body.branchId);
          branchesQ = branchesQ.eq("id", body.branchId);
          qtyStockQ = qtyStockQ.eq("branch_id", body.branchId);
        }
        const [
          salesResult,
          inventoryResult,
          branchesResult,
          expensesResult,
          transactionsResult,
          installmentsResult,
          purchasesResult,
          casesResult,
          ledgerResult,
          partnersResult,
          qtyStockResult,
        ] = await Promise.all([
          salesQ,
          invQ,
          branchesQ,
          expQ,
          txQ,
          instQ,
          purQ,
          casesQ,
          ledgerQ,
          partnersQ,
          qtyStockQ,
        ]);
        const queryErrors = [
          { query: "sales", error: salesResult.error },
          { query: "inventory", error: inventoryResult.error },
          { query: "branches", error: branchesResult.error },
          { query: "expenses", error: expensesResult.error },
          { query: "transactions", error: transactionsResult.error },
          { query: "installments", error: installmentsResult.error },
          { query: "purchases", error: purchasesResult.error },
          { query: "finance_cases", error: casesResult.error },
          { query: "finance_partner_ledger", error: ledgerResult.error },
          { query: "finance_partners", error: partnersResult.error },
          { query: "accessory_stock", error: qtyStockResult.error },
        ].filter(({ error }) => error !== null);
        if (queryErrors.length) {
          console.error(
            "Insights data query failed",
            queryErrors.map(({ query, error }) => ({ query, message: error?.message })),
          );
          return new Response("Could not load complete data for AI insights. Please try again.", {
            status: 502,
          });
        }

        const sales = (salesResult.data ?? []) as unknown as InsightSaleRow[];
        const inv = inventoryResult.data ?? [];
        const itemCosts = seeCost
          ? await fetchItemCosts(
              [
                ...sales.flatMap((sale) =>
                  (sale.sale_items ?? []).map((i) => i.inventory_items?.id),
                ),
                ...inv.map((i) => i.id),
              ],
              sb as unknown as SupabaseClient,
            ).catch((e: unknown) => {
              console.error("Insights cost RPC failed", e);
              return null;
            })
          : new Map<string, number>();
        if (itemCosts === null) {
          return new Response("Could not load complete data for AI insights. Please try again.", {
            status: 502,
          });
        }
        const branches = branchesResult.data ?? [];
        const expenses = expensesResult.data ?? [];
        const tx = transactionsResult.data ?? [];
        const inst = installmentsResult.data ?? [];
        const purchases = purchasesResult.data ?? [];
        const cases = casesResult.data ?? [];
        const ledger = ledgerResult.data ?? [];
        const partners = partnersResult.data ?? [];
        const limitReached = {
          sales:
            salesResult.count === null ? sales.length >= 3000 : salesResult.count > sales.length,
          inventory:
            inventoryResult.count === null
              ? inv.length >= 5000
              : inventoryResult.count > inv.length,
          expenses:
            expensesResult.count === null
              ? expenses.length >= 2000
              : expensesResult.count > expenses.length,
          transactions:
            transactionsResult.count === null
              ? tx.length >= 3000
              : transactionsResult.count > tx.length,
          installments:
            installmentsResult.count === null
              ? inst.length >= 4000
              : installmentsResult.count > inst.length,
          purchases:
            purchasesResult.count === null
              ? purchases.length >= 5000
              : purchasesResult.count > purchases.length,
          finance_cases:
            casesResult.count === null ? cases.length >= 2000 : casesResult.count > cases.length,
          finance_partner_ledger:
            ledgerResult.count === null
              ? ledger.length >= 2000
              : ledgerResult.count > ledger.length,
          finance_partners:
            partnersResult.count === null
              ? partners.length >= 1000
              : partnersResult.count > partners.length,
          branches:
            branchesResult.count === null
              ? branches.length >= 1000
              : branchesResult.count > branches.length,
        };
        const bName = new Map((branches ?? []).map((b) => [b.id, b.name]));
        const pName = new Map((partners ?? []).map((p) => [p.id, p.name]));

        type Agg = { units: number; revenue: number; profit: number };
        const byModel: Record<string, Agg> = {},
          byBranch: Record<string, Agg & { sales: number }> = {},
          byDay: Record<string, number> = {};
        const mix: Record<string, number> = {};
        let revenue = 0,
          paid = 0,
          discount = 0,
          zeroCostUnits = 0;
        for (const s of sales ?? []) {
          const total = Number(s.total);
          const items = s.sale_items ?? [];
          const sumPrice = items.reduce((a, it) => a + Number(it.price), 0);
          revenue += total;
          paid += Number(s.paid);
          discount += Number(s.discount);
          mix[`${s.sale_type}/${s.payment_method}`] =
            (mix[`${s.sale_type}/${s.payment_method}`] ?? 0) + 1;
          const d = dhakaDayOf(s.created_at);
          byDay[d] = (byDay[d] ?? 0) + total;
          const bn = bName.get(s.branch_id) ?? "?";
          const b = (byBranch[bn] ??= { units: 0, revenue: 0, profit: 0, sales: 0 });
          b.sales++;
          b.revenue += total;
          for (const it of items) {
            const m = lineProductLabel(it) === "—" ? "Unknown" : lineProductLabel(it);
            const g = (byModel[m] ??= { units: 0, revenue: 0, profit: 0 });
            // Spread the amount actually charged over the lines, so model revenue
            // adds up to the invoice total even when the invoice carried a discount.
            const share = sumPrice > 0 ? (total * Number(it.price)) / sumPrice : 0;
            const cost = lineCost(
              it,
              it.inventory_items?.id
                ? Number(itemCosts.get(it.inventory_items.id) ?? 0)
                : undefined,
            );
            if (
              seeCost &&
              isZeroCostLine(
                it,
                it.inventory_items?.id
                  ? Number(itemCosts.get(it.inventory_items.id) ?? 0)
                  : undefined,
              )
            ) {
              zeroCostUnits += lineQty(it);
            }
            g.units += lineQty(it);
            g.revenue += share;
            g.profit += share - cost;
            b.units += lineQty(it);
            b.profit += share - cost;
          }
        }
        const stock: Record<string, { qty: number; value: number; oldestDays: number }> = {};
        // M-15: damaged / in-transit value at cost, separate from in-stock.
        const otherStock = summariseOtherStock(
          (inv ?? []).map((i) => ({
            status: i.status,
            purchase_price: itemCosts.get(i.id) ?? 0,
          })),
        );
        for (const i of inv ?? []) {
          if (i.status !== "in_stock") continue;
          const p = i.products;
          const m = p ? `${p.brand} ${p.model}${p.variant ? " " + p.variant : ""}` : "Unknown";
          const g = (stock[m] ??= { qty: 0, value: 0, oldestDays: 0 });
          g.qty++;
          g.value += Number(itemCosts.get(i.id) ?? 0);
          g.oldestDays = Math.max(
            g.oldestDays,
            Math.floor((Date.now() - new Date(i.created_at).getTime()) / 86400000),
          );
        }
        // Quantity/button/accessory stock folds into the same
        // by-model stock table; damaged quantity joins otherStock.
        const qtyStock = (qtyStockResult.data ?? []) as unknown as QtyStockRow[];
        const qtyCosts = new Map<string, number>();
        if (seeCost && qtyStock.length > 0) {
          const { data: costData } = await (
            sb as unknown as {
              rpc: (
                n: string,
                a: Record<string, unknown>,
              ) => Promise<{ data: { id: string; avg_cost: number | string }[] | null }>;
            }
          ).rpc("accessory_costs", { _ids: qtyStock.map((x) => x.id) });
          for (const c of costData ?? []) qtyCosts.set(c.id, Number(c.avg_cost ?? 0));
        }
        for (const x of qtyStock) {
          const p = x.products;
          const m = p ? `${p.brand} ${p.model}${p.variant ? " " + p.variant : ""}` : "Unknown";
          const g = (stock[m] ??= { qty: 0, value: 0, oldestDays: 0 });
          g.qty += Number(x.qty_on_hand ?? 0);
          g.value += Number(x.qty_on_hand ?? 0) * (qtyCosts.get(x.id) ?? 0);
          otherStock.damaged.units += Number(x.qty_damaged ?? 0);
          otherStock.damaged.value_cost += Number(x.qty_damaged ?? 0) * (qtyCosts.get(x.id) ?? 0);
        }
        const r = (n: number) => Math.round(n);

        // Expenses — where the money went besides stock.
        // L-16: rejected expenses are now counted alongside pending and
        // approved (same window/scope — the rows are already filtered).
        const expSummary = summariseExpenses(expenses ?? []);
        const expTotal = expSummary.total;
        const expByCategory = expSummary.by_category;
        const expByMethod = expSummary.by_method;
        const expPending = expSummary.pending_count;
        const expPendingAmount = expSummary.pending_amount;
        const expRejected = expSummary.rejected_count;
        const expRejectedAmount = expSummary.rejected_amount;

        // Cash book — inflow and outflow per cash box.
        const cashIn: Record<string, number> = {};
        const cashOut: Record<string, number> = {};
        let inflow = 0;
        let outflow = 0;
        for (const t of tx ?? []) {
          const amt = Number(t.amount);
          const m = t.method || "cash";
          if (t.kind === "income") {
            inflow += amt;
            cashIn[m] = (cashIn[m] ?? 0) + amt;
          } else {
            outflow += amt;
            cashOut[m] = (cashOut[m] ?? 0) + amt;
          }
        }
        const cashByMethod: Record<string, { in: number; out: number; net: number }> = {};
        for (const m of new Set([...Object.keys(cashIn), ...Object.keys(cashOut)])) {
          const i = cashIn[m] ?? 0;
          const o = cashOut[m] ?? 0;
          cashByMethod[m] = { in: r(i), out: r(o), net: r(i - o) };
        }

        // Kisti — billed, collected, and what is late.
        const today = dhakaDate();
        let kistiBilled = 0;
        let kistiCollected = 0;
        let kistiOutstanding = 0;
        let kistiOverdue = 0;
        let kistiOverdueCount = 0;
        const kistiByMonth: Record<string, number> = {};
        for (const i of inst ?? []) {
          const due = Math.max(0, Number(i.amount) - Number(i.paid_amount));
          kistiBilled += Number(i.amount);
          kistiCollected += Number(i.paid_amount);
          kistiOutstanding += due;
          if (due > 0 && i.due_date < today) {
            kistiOverdue += due;
            kistiOverdueCount++;
          }
          const month = i.due_date.slice(0, 7);
          kistiByMonth[month] = (kistiByMonth[month] ?? 0) + due;
        }

        // Purchases — totals only; supplier identities are not sent to the AI provider.
        let purTotal = 0;
        let purPaid = 0;
        let purDue = 0;
        for (const p of purchases ?? []) {
          const total = Number(p.total);
          const paid = Number(p.paid);
          const returned = Number(p.returned ?? 0);
          purTotal += total;
          purPaid += paid;
          // What the supplier still has to be paid: total minus what came back.
          purDue += Math.max(0, total - returned - paid);
        }

        // Partner receivables (M-10): pending cases are what the partner
        // still owes the showroom; settlement cash is the ledger's
        // `received` rows inside the window. Partner names are business
        // names (like branch names above), not customer/supplier identity.
        const receivables = summarisePartnerReceivables({
          cases,
          ledger,
          partnerNames: pName,
          branchNames: bName,
        });

        const facts = {
          period_days: days,
          // M-9: the Dhaka calendar day the period window starts. Every
          // period table except legacy_installments covers this window.
          period_start_day: sinceDay,
          branch: body.branchId
            ? (bName.get(body.branchId) ?? "selected")
            : "all accessible branches",
          totals: {
            sales: (sales ?? []).length,
            revenue: r(revenue),
            collected: r(paid),
            discount: r(discount),
            ...(seeCost ? { zero_cost_units_sold: zeroCostUnits } : {}),
          },
          sale_mix: mix,
          daily_revenue: Object.fromEntries(Object.entries(byDay).sort()),
          // Profit and stock-at-cost are can_see_cost facts (0091); a
          // menu-grant-only user gets units/revenue/qty without them.
          by_branch: seeCost
            ? byBranch
            : Object.fromEntries(
                Object.entries(byBranch).map(([k, v]) => [
                  k,
                  { units: v.units, revenue: v.revenue, sales: v.sales },
                ]),
              ),
          by_model: Object.entries(byModel)
            .sort((a, b) => b[1].revenue - a[1].revenue)
            .slice(0, 40)
            .map(([k, v]) => (seeCost ? [k, v] : [k, { units: v.units, revenue: v.revenue }])),
          stock_on_hand: Object.entries(stock)
            .sort((a, b) => b[1].value - a[1].value)
            .slice(0, 60)
            .map(([k, v]) => (seeCost ? [k, v] : [k, { qty: v.qty, oldestDays: v.oldestDays }])),
          // M-15: owned stock that is not in-stock value — damaged and
          // in-transit phones at cost.
          stock_other_values: {
            damaged: {
              units: otherStock.damaged.units,
              ...(seeCost ? { value_cost: r(otherStock.damaged.value_cost) } : {}),
            },
            in_transit: {
              units: otherStock.in_transit.units,
              ...(seeCost ? { value_cost: r(otherStock.in_transit.value_cost) } : {}),
            },
          },
          partner_receivables: {
            pending_cases: receivables.pending_cases,
            pending_amount: r(receivables.pending_amount),
            by_partner: receivables.by_partner.map((p) => ({
              ...p,
              amount: r(p.amount),
            })),
            by_branch: Object.fromEntries(
              Object.entries(receivables.by_branch).map(([k, v]) => [
                k,
                { cases: v.cases, amount: r(v.amount) },
              ]),
            ),
            settled_cash_in_window: {
              amount: r(receivables.settled_cash_in_window.amount),
              events: receivables.settled_cash_in_window.events,
              by_partner: receivables.settled_cash_in_window.by_partner.map((p) => ({
                ...p,
                amount: r(p.amount),
              })),
            },
          },
          data_limits_reached: Object.entries(limitReached)
            .filter(([, reached]) => reached)
            .map(([table]) => table),
          expenses: {
            total: r(expTotal),
            by_category: Object.fromEntries(
              Object.entries(expByCategory)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 25),
            ),
            by_method: expByMethod,
            pending_count: expPending,
            pending_amount: r(expPendingAmount),
            rejected_count: expRejected,
            rejected_amount: r(expRejectedAmount),
          },
          cash: {
            inflow: r(inflow),
            outflow: r(outflow),
            net: r(inflow - outflow),
            by_method: cashByMethod,
          },
          legacy_installments: {
            // M-9: kisti has no date filter — these totals cover all time.
            window: "all_time",
            billed: r(kistiBilled),
            collected: r(kistiCollected),
            outstanding: r(kistiOutstanding),
            overdue_amount: r(kistiOverdue),
            overdue_count: kistiOverdueCount,
            due_by_month: Object.fromEntries(Object.entries(kistiByMonth).sort()),
          },
          purchases: {
            count: (purchases ?? []).length,
            total: r(purTotal),
            paid: r(purPaid),
            due: r(purDue),
          },
        };

        const apiKey = process.env["LOVABLE_API_KEY"];
        if (!apiKey) return new Response("AI is not configured", { status: 500 });
        let runId: string | undefined;
        const provider = createOpenAI({
          baseURL: "https://ai.gateway.lovable.dev/v1",
          apiKey,
          headers: { "Lovable-API-Key": apiKey, "X-Lovable-AIG-SDK": "vercel-ai-sdk" },
          fetch: async (input, init) => {
            const res = await fetch(input, init);
            runId ??= res.headers.get(RUN) ?? undefined;
            if (!res.ok) {
              const txt = await res
                .clone()
                .text()
                .catch(() => "");
              throw Object.assign(new Error(txt.slice(0, 300) || `AI error ${res.status}`), {
                status: res.status,
              });
            }
            return res;
          },
        });
        const result = streamText({
          model: provider.responses("openai/gpt-6-astra"),
          maxRetries: 0,
          abortSignal: request.signal,
          system:
            "You are a retail analyst for a Bangladeshi mobile phone showroom chain. Amounts are in BDT (৳). Answer using ONLY the JSON facts provided. The facts contain aggregated sales, stock, expenses, cash-book totals, legacy in-house installment totals, purchase totals, and partner receivables; customer and supplier names are intentionally excluded. Partner-financed sales are owed to the showroom by the partner — পার্টনার শোরুমের কাছে পাওনা; cash received on settlement belongs to the showroom — সেটলমেন্টের নগদ শোরুমের. period_start_day is the Dhaka calendar day the period window starts; every period table covers that window except legacy_installments, which covers all time. If data_limits_reached is non-empty, explicitly say the affected figures are partial and avoid firm totals or recommendations based on them. Be concise, use short markdown sections: **Summary**, **Trends**, **Opportunities**. Reply in the same language as the question (English or Bangla). If data is insufficient, say so.",
          messages: [
            { role: "user", content: `Question: ${question}\n\nFacts:\n${JSON.stringify(facts)}` },
          ],
          providerOptions: {
            openai: {
              store: false,
              forceReasoning: true,
              reasoningEffort: "low",
              reasoningSummary: "auto",
              include: ["reasoning.encrypted_content"],
            },
          },
          onError: ({ error }) => console.error("insights AI error", error),
        });
        const res = result.toTextStreamResponse({
          headers: { "Cache-Control": "no-cache, no-transform" },
        });
        if (runId) res.headers.set(RUN, runId);
        return res;
      },
    },
  },
});
