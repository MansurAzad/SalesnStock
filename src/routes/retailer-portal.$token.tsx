import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Printer } from "lucide-react";
import { toast } from "sonner";
import { fetchPortalView, placePortalOrder } from "@/lib/payroll-portal";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export const Route = createFileRoute("/retailer-portal/$token")({
  head: () => ({ meta: [{ title: "Retailer account — Firoza Enterprise" }] }),
  component: RetailerPortalPage,
});

const taka = (n: number) => `৳${Number(n).toLocaleString("en-IN")}`;

function RetailerPortalPage() {
  const { token } = Route.useParams();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["retailer-portal", token],
    queryFn: () => fetchPortalView(token),
    retry: false,
  });
  const data = query.data;
  const [assignmentId, setAssignmentId] = useState("");
  const [qty, setQty] = useState<Record<string, string>>({});
  const orderMut = useMutation({
    mutationFn: () => {
      const lines = Object.entries(qty)
        .filter(([, v]) => Number(v) > 0)
        .map(([product_id, v]) => ({ product_id, qty: Number(v) }));
      if (!assignmentId) throw new Error("Choose your brand account first");
      if (!lines.length) throw new Error("Enter quantity for at least one product");
      return placePortalOrder({ token, assignment_id: assignmentId, lines });
    },
    onSuccess: (r) => {
      toast.success(`Order ${r.order_no} sent for approval · ${taka(r.total)}`);
      setQty({});
      qc.invalidateQueries({ queryKey: ["retailer-portal", token] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const assignment = useMemo(
    () => data?.assignments.find((a) => a.id === assignmentId),
    [data, assignmentId],
  );
  const orderProducts = (data?.price_list ?? []).filter(
    (p) => !assignment || p.brand.toLowerCase() === assignment.brand.toLowerCase(),
  );

  if (query.isLoading) return <div className="p-6 text-center text-sm">Loading your account…</div>;
  if (query.error || !data)
    return (
      <div className="mx-auto max-w-md p-6 text-center">
        <h1 className="mb-2 text-lg font-semibold">Link not valid</h1>
        <p className="text-sm text-muted-foreground">
          {(query.error as Error | null)?.message ??
            "This link is expired or revoked. Please ask the shop for a new link."}
        </p>
      </div>
    );

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4">
      <header className="space-y-1">
        <h1 className="text-xl font-bold">{data.company}</h1>
        <p className="text-sm text-muted-foreground">
          {data.retailer.shop_name} · {data.retailer.phone}
          {data.retailer.area ? ` · ${data.retailer.area}` : ""}
        </p>
        <div className="flex flex-wrap gap-2">
          <Badge variant={data.total_balance > 0 ? "destructive" : "secondary"}>
            Balance due: {taka(data.total_balance)}
          </Badge>
          <Badge variant="secondary">Credit limit: {taka(data.retailer.credit_limit)}</Badge>
          <Badge variant="secondary">Payment days: {data.retailer.payment_days}</Badge>
          <Button size="sm" variant="outline" onClick={() => window.print()}>
            <Printer className="mr-1 h-4 w-4" /> Print / save PDF
          </Button>
        </div>
        {data.assignments.map((a) => (
          <p key={a.id} className="text-sm">
            {a.brand}: <b>{taka(a.balance)}</b>
            {a.sr_name ? ` · SR ${a.sr_name}` : ""}
          </p>
        ))}
      </header>

      <Tabs defaultValue="statement">
        <TabsList>
          <TabsTrigger value="statement">Statement</TabsTrigger>
          <TabsTrigger value="invoices">Invoices & receipts</TabsTrigger>
          <TabsTrigger value="orders">Orders</TabsTrigger>
          <TabsTrigger value="prices">Price list & order</TabsTrigger>
        </TabsList>

        <TabsContent value="statement">
          <Card className="overflow-x-auto p-4">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="p-2">Date</th>
                  <th className="p-2">Type</th>
                  <th className="p-2">Debit</th>
                  <th className="p-2">Credit</th>
                  <th className="p-2">Balance</th>
                </tr>
              </thead>
              <tbody>
                {data.ledger.map((l, i) => (
                  <tr key={i} className="border-t">
                    <td className="p-2">{l.entry_date}</td>
                    <td className="p-2">
                      {l.entry_type}
                      {l.brand ? ` · ${l.brand}` : ""}
                    </td>
                    <td className="p-2">{l.debit ? taka(l.debit) : "—"}</td>
                    <td className="p-2">{l.credit ? taka(l.credit) : "—"}</td>
                    <td className="p-2">{taka(l.balance_after)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </TabsContent>

        <TabsContent value="invoices" className="space-y-4">
          <Card className="overflow-x-auto p-4">
            <h3 className="mb-2 font-semibold">Invoices</h3>
            <table className="w-full text-sm">
              <tbody>
                {data.invoices.map((s) => (
                  <tr key={s.id} className="border-t">
                    <td className="p-2">{s.invoice_no}</td>
                    <td className="p-2">{s.created_at.slice(0, 10)}</td>
                    <td className="p-2">{taka(s.total)}</td>
                    <td className="p-2">Paid {taka(s.paid)}</td>
                    <td className="p-2">Due {taka(s.due)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <Card className="overflow-x-auto p-4">
            <h3 className="mb-2 font-semibold">Receipts</h3>
            <table className="w-full text-sm">
              <tbody>
                {data.receipts.map((r) => (
                  <tr key={r.receipt_no} className="border-t">
                    <td className="p-2">{r.receipt_no}</td>
                    <td className="p-2">{r.collected_on}</td>
                    <td className="p-2">{taka(r.amount)}</td>
                    <td className="p-2">
                      {r.method}
                      {r.cheque_status === "pending" ? " (cheque pending)" : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </TabsContent>

        <TabsContent value="orders">
          <Card className="overflow-x-auto p-4">
            <table className="w-full text-sm">
              <tbody>
                {data.orders.map((o) => (
                  <tr key={o.id} className="border-t">
                    <td className="p-2">{o.order_no}</td>
                    <td className="p-2">{o.brand}</td>
                    <td className="p-2">{o.order_date}</td>
                    <td className="p-2">{taka(o.total)}</td>
                    <td className="p-2">
                      <Badge variant="secondary">{o.status}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </TabsContent>

        <TabsContent value="prices" className="space-y-4">
          <Card className="space-y-3 p-4">
            <div className="space-y-1">
              <Label className="text-xs">Brand account for order</Label>
              <Select value={assignmentId} onValueChange={setAssignmentId}>
                <SelectTrigger className="w-64">
                  <SelectValue placeholder="Choose brand" />
                </SelectTrigger>
                <SelectContent>
                  {data.assignments
                    .filter((a) => a.active)
                    .map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {a.brand} · due {taka(a.balance)}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="p-2">Product</th>
                  <th className="p-2">Your price</th>
                  <th className="p-2">Retail</th>
                  <th className="p-2">Order qty</th>
                </tr>
              </thead>
              <tbody>
                {orderProducts.map((p) => (
                  <tr key={p.product_id} className="border-t">
                    <td className="p-2">
                      {p.brand} {p.model}
                      {p.variant ? ` ${p.variant}` : ""}
                    </td>
                    <td className="p-2 font-medium">{taka(p.retailer_price)}</td>
                    <td className="p-2">{taka(p.retail_price)}</td>
                    <td className="p-2">
                      <Input
                        className="w-20"
                        inputMode="numeric"
                        value={qty[p.product_id] ?? ""}
                        onChange={(e) => setQty((q) => ({ ...q, [p.product_id]: e.target.value }))}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Button disabled={orderMut.isPending} onClick={() => orderMut.mutate()}>
              Send order request
            </Button>
            <p className="text-xs text-muted-foreground">
              Orders need shop approval and credit check before delivery.
            </p>
          </Card>
        </TabsContent>
      </Tabs>
      <p className="text-center text-xs text-muted-foreground">
        Secure link expires {data.expires_at.slice(0, 10)}. Do not share this link.
      </p>
    </div>
  );
}
