import { logoSrc } from "@/lib/brand";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ArrowLeft, Printer } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { canAccessMenu, productLabel, taka, useBranches, useMe, useSettings } from "@/lib/erp";
import { receiptDiscountRows } from "@/lib/receipt-math";
import { Button } from "@/components/ui/button";
import { SaleDetailButton } from "@/components/SalePurchaseDetail";

export const Route = createFileRoute("/_authenticated/receipt/$saleId")({
  head: () => ({
    meta: [
      { title: "Print sale — Dealer ERP" },
      { name: "description", content: "Printable receipt, voucher, invoice and pad." },
    ],
  }),
  component: ReceiptPage,
});

const FORMATS = {
  receipt: { name: "Receipt (80mm)", page: "80mm auto", width: "76mm" },
  voucher: { name: "Voucher (A5)", page: "A5", width: "100%" },
  invoice: { name: "Invoice (A4)", page: "A4", width: "100%" },
  pad: { name: "Pad (A4)", page: "A4", width: "100%" },
} as const;
type Fmt = keyof typeof FORMATS;
const PREFIX: Record<string, string> = {
  receipt: "RCP",
  voucher: "VCH",
  invoice: "INV",
  pad: "PAD",
};
const BN: Record<string, string> = {
  "Sales Receipt": "বিক্রয় রসিদ",
  "Money Receipt / Voucher": "মানি রসিদ / ভাউচার",
  Invoice: "ইনভয়েস",
  Pad: "প্যাড",
  "Doc no": "ক্রমিক নং",
  "Invoice no": "ইনভয়েস নং",
  "Date & time": "তারিখ ও সময়",
  Type: "ধরন",
  "Cash sale": "নগদ বিক্রয়",
  "Partner-financed sale": "পার্টনার ফাইন্যান্স বিক্রয়",
  Customer: "ক্রেতা",
  Phone: "ফোন",
  NID: "এনআইডি",
  Address: "ঠিকানা",
  "Walk-in": "সাধারণ ক্রেতা",
  "Walk-in customer": "সাধারণ ক্রেতা",
  "Item / IMEI": "পণ্য / IMEI",
  Price: "মূল্য",
  Subtotal: "উপমোট",
  Discount: "ছাড়",
  Total: "সর্বমোট",
  Paid: "পরিশোধিত",
  "Down payment": "ডাউন পেমেন্ট",
  "Financed (kisti)": "কিস্তিতে বাকি",
  Due: "বকেয়া",
  "Partner receivable": "ফাইন্যান্স পার্টনারের পাওনা",
  "Product price": "পণ্যের মূল্য",
  "Down payment discount": "ডাউন পেমেন্টের ছাড়",
  "Total to receive": "মোট পাওয়া যাবে",
  "Price adjustment": "মূল্য সমন্বয়",
  "Financial partner": "ফাইন্যান্স পার্টনার",
  "Kisti schedule": "কিস্তির তালিকা",
  "Due date": "নির্ধারিত তারিখ",
  Amount: "পরিমাণ",
  Signature: "স্বাক্ষর",
  "Customer signature": "ক্রেতার স্বাক্ষর",
  "Authorised signature": "কর্তৃপক্ষের স্বাক্ষর",
  "Thank you for shopping with us.": "আমাদের সাথে কেনাকাটার জন্য ধন্যবাদ।",
  To: "প্রতি",
  Printed: "প্রিন্টের সময়",
};

function ReceiptPage() {
  const { saleId } = Route.useParams();
  const [fmt, setFmt] = useState<Fmt>("invoice");
  const [lang, setLang] = useState<"en" | "bn">("en");
  const { data: s } = useSettings();
  const { data: me } = useMe();
  const canViewService = !!me && canAccessMenu("inventory", me);
  useEffect(() => {
    void (async () => {
      const { data: u } = await supabase.auth.getUser();
      if (!u.user) return;
      const { data: p } = await supabase
        .from("profiles")
        .select("print_lang")
        .eq("id", u.user.id)
        .maybeSingle();
      if (p?.print_lang === "en" || p?.print_lang === "bn") setLang(p.print_lang);
      else if (s?.default_print_lang === "bn") setLang("bn");
    })();
  }, [s?.default_print_lang]);
  const chooseLang = async (l: "en" | "bn") => {
    setLang(l);
    const { data: u } = await supabase.auth.getUser();
    if (u.user) await supabase.from("profiles").update({ print_lang: l }).eq("id", u.user.id);
  };
  const T = (x: string) => (lang === "bn" ? (BN[x] ?? x) : x);
  const { data: branches = [] } = useBranches();
  const { data, isLoading } = useQuery({
    queryKey: ["sale-print", saleId],
    queryFn: async () => {
      const { data: sale, error } = await supabase
        .from("sales")
        .select(
          "*, customers(name,phone,nid,address), retailers(shop_name,owner_name,phone,address), sale_items(id, price, qty, product_id, products(brand,model,variant), inventory_items(imei, imei2, status, products(brand,model,variant)))",
        )
        .eq("id", saleId)
        .maybeSingle();
      if (error) throw error;
      const { data: financeCase } = await supabase
        .from("finance_cases")
        .select("amount, payer_name, finance_partners(name)")
        .eq("sale_id", saleId)
        .maybeSingle();
      // Down-payment due (0108): RLS shows the obligation only to
      // admins and the own-branch manager; everyone else gets none
      // and the receipt keeps its previous shape.
      const { data: obligation } = await (
        supabase as unknown as {
          from: (t: string) => {
            select: (c: string) => {
              eq: (
                c: string,
                v: string,
              ) => {
                maybeSingle: () => Promise<{
                  data: {
                    amount: number;
                    due_date: string;
                    paid_now_amount: number;
                  } | null;
                }>;
              };
            };
          };
        }
      )
        .from("customer_due_obligations")
        .select("amount, due_date, paid_now_amount")
        .eq("sale_id", saleId)
        .maybeSingle();
      return { sale, financeCase, obligation };
    },
  });
  if (isLoading) return <p className="p-8 text-sm text-muted-foreground">Loading receipt…</p>;
  const sale = data?.sale;
  if (!sale) return <p>Sale not found.</p>;
  const financeCase = data?.financeCase;
  const obligation = data?.obligation;
  const branch = branches.find((b) => b.id === sale.branch_id);
  const due = Number(sale.total) - Number(sale.paid);
  // Partner-financed: discount comes only from the down payment, so
  // the printed item price is the product price unchanged. Stored
  // item prices are net of the discount; add it back for display.
  const isPartnerSale = sale.sale_type === "installment";
  const dpDiscount = isPartnerSale ? Number(sale.down_payment_discount ?? 0) : 0;
  const itemNetSum = sale.sale_items.reduce((a, i) => a + Number(i.price), 0);
  const grossItemPrice = (net: number) =>
    dpDiscount > 0 && itemNetSum > 0 ? net + (dpDiscount * net) / itemNetSum : net;
  const f = FORMATS[fmt];
  const small = fmt === "receipt";
  const docTitle = T(
    { receipt: "Sales Receipt", voucher: "Money Receipt / Voucher", invoice: "Invoice", pad: "" }[
      fmt
    ],
  );
  const docNo = `${PREFIX[fmt]}-${String(sale.seq_no ?? 0).padStart(6, "0")}`;
  const when = new Date(sale.created_at).toLocaleString(lang === "bn" ? "bn-BD" : "en-GB", {
    dateStyle: "medium",
    timeStyle: "medium",
  });
  const Meta = (
    <div className="my-2 flex justify-between text-xs">
      <span>
        <b>{T("Doc no")}:</b> <span className="font-mono">{docNo}</span>
      </span>
      <span>
        <b>{T("Date & time")}:</b> {when}
      </span>
    </div>
  );

  const Header = (
    <div
      className={`flex items-center gap-2 ${small ? "flex-col text-center" : "border-b-2 border-foreground pb-2"}`}
    >
      <img
        src={logoSrc(s?.logo_url)}
        alt="Company logo"
        className={small ? "h-6 w-16 shrink-0 object-contain" : "h-7 w-24 shrink-0 object-contain"}
      />
      <div className={small ? "" : "flex-1"}>
        <div className={small ? "text-base font-bold" : "text-2xl font-bold"}>
          {s?.company_name ?? "Dealer ERP"}
        </div>
        {s?.tagline && <div className="text-xs">{s.tagline}</div>}
        <div className="text-xs">
          {branch?.name}
          {branch?.address ? `, ${branch.address}` : ""}
        </div>
        <div className="text-xs">
          {[branch?.phone, s?.phone].filter(Boolean).join(" · ")}
          {s?.address && !small ? ` · ${s.address}` : ""}
        </div>
      </div>
    </div>
  );

  const Info = (
    <div className={`my-3 grid gap-1 text-xs ${small ? "" : "grid-cols-2"}`}>
      <div>
        <div>
          <b>{T("Invoice no")}:</b> {sale.invoice_no}
        </div>
        <div>
          <b>{T("Type")}:</b>{" "}
          {T(
            sale.sale_type === "cash"
              ? "Cash sale"
              : sale.sale_type === "customer_credit"
                ? "Due (বাকি) sale"
                : sale.sale_type === "retailer_credit"
                  ? "Retailer credit sale"
                  : "Partner-financed sale",
          )}{" "}
          <span>· {sale.payment_method}</span>
        </div>
        {financeCase?.finance_partners?.name && (
          <div>
            <b>{T("Financial partner")}:</b> {financeCase.finance_partners.name}
            {financeCase.payer_name ? " · " + financeCase.payer_name : ""}
          </div>
        )}
      </div>
      <div className={small ? "" : "text-right"}>
        <div>
          <b>{T("Customer")}:</b>{" "}
          {sale.customers?.name ??
            (sale as { retailers?: { shop_name?: string } | null }).retailers?.shop_name ??
            T("Walk-in")}
        </div>
        {sale.customers?.phone && (
          <div>
            <b>{T("Phone")}:</b> {sale.customers.phone}
          </div>
        )}
        {sale.customers?.nid && (
          <div>
            <b>{T("NID")}:</b> {sale.customers.nid}
          </div>
        )}
        {sale.customers?.address && (
          <div>
            <b>{T("Address")}:</b> {sale.customers.address}
          </div>
        )}
      </div>
    </div>
  );

  const Items = (
    <table className="w-full text-xs">
      <thead>
        <tr className="border-y border-foreground text-left">
          <th className="py-1">#</th>
          <th>{T("Item / IMEI")}</th>
          <th className="text-right">{T("Price")}</th>
        </tr>
      </thead>
      <tbody>
        {sale.sale_items.map((i, k) => (
          <tr key={i.id ?? k} className="border-b border-dashed align-top">
            <td className="py-1 pr-1">{k + 1}</td>
            <td>
              {productLabel(
                i.inventory_items?.products ??
                  (
                    i as unknown as {
                      products?: { brand: string; model: string; variant: string | null };
                    }
                  ).products,
              )}{" "}
              × {(i as { qty?: number }).qty ?? 1} pcs
              <div className="font-mono text-[10px]">
                {i.inventory_items?.imei
                  ? `IMEI: ${i.inventory_items.imei}`
                  : "Button phone / accessory (IMEI ছাড়া)"}
                {i.inventory_items?.imei2 ? ` / ${i.inventory_items.imei2}` : ""}
                {canViewService &&
                  sale.status !== "returned" &&
                  i.inventory_items?.status === "sold" &&
                  i.inventory_items.imei && (
                    <Link
                      to="/service"
                      search={{ imei: i.inventory_items.imei }}
                      className="ml-2 text-primary hover:underline print:hidden"
                    >
                      {T("Service history")}
                    </Link>
                  )}
              </div>
            </td>
            <td className="text-right tabular">{taka(grossItemPrice(Number(i.price)))}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  // L-4: the discount lines are derived from the `subtotal - total` gap, so
  // they always add up to Total (see src/lib/receipt-math.ts). The old split
  // used `sales.discount - down_payment_discount`, which is 0 when the till
  // prices were edited above catalogue and understated the discount lines.
  const discountRows = receiptDiscountRows({
    saleType: sale.sale_type,
    subtotal: Number(sale.subtotal),
    total: Number(sale.total),
    downPaymentDiscount: Number(sale.down_payment_discount),
  });
  const summaryRows: [string, number][] = isPartnerSale
    ? [
        ["Product price", Number(sale.subtotal)],
        ["Down payment", Number(sale.paid) + dpDiscount + Number(obligation?.amount ?? 0)],
        ["Down payment discount", -dpDiscount || 0],
      ]
    : [["Subtotal", Number(sale.subtotal)], ...discountRows, ["Total", Number(sale.total)]];

  const Pay = (
    <div className={`mt-2 text-xs tabular ${small ? "" : "ml-auto w-64"}`}>
      {summaryRows.map(([l, v]) => (
        <div
          key={String(l)}
          className={`flex justify-between ${l === "Total" ? "border-t border-foreground pt-1 font-bold" : ""}`}
        >
          <span>{T(String(l))}</span>
          <span>{taka(v as number)}</span>
        </div>
      ))}
      <div className="flex justify-between">
        <span>
          {T(
            sale.sale_type === "cash"
              ? "Paid"
              : sale.sale_type === "customer_credit" || sale.sale_type === "retailer_credit"
                ? "Paid now"
                : "Down payment",
          )}{" "}
          ({sale.payment_method})
        </span>
        <span>{taka(sale.paid)}</span>
      </div>
      {obligation ? (
        <>
          <div className="flex justify-between font-semibold">
            <span>
              {T("Due from down payment (বাকি)")} · {obligation.due_date}
            </span>
            <span>{taka(obligation.amount)}</span>
          </div>
          {financeCase && (
            <div className="flex justify-between font-semibold">
              <span>{T("Partner receivable")}</span>
              <span>{taka(financeCase.amount)}</span>
            </div>
          )}
        </>
      ) : (
        due > 0 && (
          <div className="flex justify-between font-semibold">
            <span>{T(financeCase ? "Partner receivable" : "Due")}</span>
            <span>{taka(due)}</span>
          </div>
        )
      )}
      {isPartnerSale && (
        <div className="flex justify-between border-t border-foreground pt-1 font-bold">
          <span>{T("Total to receive")}</span>
          <span>{taka(sale.total)}</span>
        </div>
      )}
    </div>
  );

  const Sign = !small && (
    <div className="mt-12 flex justify-between text-xs">
      <div className="w-40 border-t border-foreground pt-1 text-center">
        {T("Customer signature")}
      </div>
      <div className="w-40 border-t border-foreground pt-1 text-center">
        {T("Authorised signature")}
      </div>
    </div>
  );

  return (
    <div>
      <style>{`@media print { @page { size: ${f.page}; margin: ${small ? "3mm" : "12mm"}; } }`}</style>
      <div className="mb-4 flex flex-wrap items-center gap-2 print:hidden">
        <Button variant="ghost" asChild>
          <Link to="/sales">
            <ArrowLeft className="mr-1 h-4 w-4" /> Sales
          </Link>
        </Button>
        {(Object.keys(FORMATS) as Fmt[]).map((k) => (
          <Button key={k} variant={fmt === k ? "default" : "outline"} onClick={() => setFmt(k)}>
            {FORMATS[k].name}
          </Button>
        ))}
        <div className="ml-auto flex rounded-md border p-0.5">
          {(["en", "bn"] as const).map((l) => (
            <Button
              key={l}
              size="sm"
              variant={lang === l ? "default" : "ghost"}
              onClick={() => chooseLang(l)}
            >
              {l === "en" ? "English" : "বাংলা"}
            </Button>
          ))}
        </div>
        <SaleDetailButton saleId={sale.id} />
        <Button onClick={() => window.print()}>
          <Printer className="mr-1 h-4 w-4" /> Print
        </Button>
      </div>
      <div
        className="mx-auto bg-card p-6 text-card-foreground shadow print:p-0 print:shadow-none"
        style={{
          width: small ? f.width : undefined,
          maxWidth: small ? undefined : fmt === "voucher" ? "148mm" : "210mm",
        }}
      >
        {Header}
        {docTitle && (
          <div className="my-2 text-center text-sm font-bold uppercase tracking-wide">
            {docTitle}
          </div>
        )}
        {Meta}
        {fmt === "pad" ? (
          <>
            <div className="my-1 text-xs">
              {T("Invoice no")}: {sale.invoice_no}
            </div>
            <p className="text-xs">
              {T("To")}, <b>{sale.customers?.name ?? T("Walk-in customer")}</b>
              {sale.customers?.phone ? `, ${sale.customers.phone}` : ""}
            </p>
            <p className="my-3 text-xs">
              {lang === "bn"
                ? "এই মর্মে নিশ্চিত করা যাচ্ছে যে, নিম্নোক্ত হ্যান্ডসেট(সমূহ) আমাদের শোরুম থেকে ক্রয় করা হয়েছে।"
                : "This is to confirm the purchase of the following handset(s) from our showroom."}
            </p>
            {Items}
            {Pay}
            <div className="min-h-[60mm]" />
            {Sign}
          </>
        ) : fmt === "voucher" ? (
          <>
            {Info}
            <p className="text-sm">
              {lang === "bn" ? (
                <>
                  জনাব <b>{sale.customers?.name ?? T("Walk-in customer")}</b> এর নিকট হতে{" "}
                  {sale.invoice_no} বাবদ {sale.payment_method} মাধ্যমে <b>{taka(sale.paid)}</b>{" "}
                  সধন্যবাদে গৃহীত হলো।
                </>
              ) : (
                <>
                  Received with thanks from <b>{sale.customers?.name ?? T("Walk-in customer")}</b>{" "}
                  the sum of <b>{taka(sale.paid)}</b> by {sale.payment_method} against{" "}
                  {sale.invoice_no}.
                </>
              )}
            </p>
            {Items}
            {Pay}
            {Sign}
          </>
        ) : (
          <>
            {Info}
            {Items}
            {Pay}
            {Sign}
          </>
        )}
        {s?.invoice_footer && (
          <div
            className={`mt-4 border-t pt-2 text-center ${small ? "text-[10px]" : "text-xs"} whitespace-pre-line`}
          >
            {s.invoice_footer}
          </div>
        )}
        <div className="mt-2 text-center text-[9px] text-muted-foreground">
          {T("Thank you for shopping with us.")}
        </div>
      </div>
    </div>
  );
}
