import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Copy, Download, Printer } from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/BranchPicker";
import { useMe } from "@/lib/erp";
import { useT } from "@/lib/i18n";
import { downloadCsv } from "@/lib/csv";
import { RecordExportButtons } from "@/components/ListTools";
import {
  approvePayroll,
  canViewPayroll,
  createPortalToken,
  editPayrollLine,
  fetchPay8Centre,
  generatePayroll,
  giveAdvance,
  payPayroll,
  revokePortalToken,
  upsertSalaryStructure,
  voidPayroll,
  type PayrollLine,
  type PayrollRun,
} from "@/lib/payroll-portal";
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
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export const Route = createFileRoute("/_authenticated/payroll")({
  head: () => ({ meta: [{ title: "Payroll & retailer portal — Dealer ERP" }] }),
  component: PayrollPage,
});

const METHODS = ["cash", "bkash", "nagad", "bank", "cheque", "rocket", "card", "online"];
const taka = (n: number) => `৳${Number(n).toLocaleString("en-IN")}`;
const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function printPayslip(run: PayrollRun, line: PayrollLine) {
  const w = window.open("", "_blank");
  if (!w) return;
  w.document.write(
    `<html><head><title>Payslip ${esc(line.payslip_no)}</title><style>
     body{font-family:sans-serif;padding:24px;color:#111}
     table{border-collapse:collapse;width:100%;max-width:520px}
     td{border:1px solid #999;padding:6px}</style></head><body>
     <h2>Payslip ${esc(line.payslip_no)}</h2>
     <p>${esc(line.employee_name)} · ${esc(run.branch_name)} · ${esc(run.period)}</p>
     <table>
     <tr><td>Basic salary</td><td>${taka(line.basic_salary)}</td></tr>
     <tr><td>Allowances</td><td>${taka(line.allowances + line.other_allowance)}</td></tr>
     <tr><td>Attendance deduction (${line.absent_days} absent, ${line.leave_days} leave)</td><td>-${taka(line.attendance_deduction)}</td></tr>
     <tr><td>Fixed / other deduction</td><td>-${taka(line.fixed_deduction + line.other_deduction)}</td></tr>
     <tr><td>Advance / loan deduction</td><td>-${taka(line.advance_deduction + line.loan_deduction)}</td></tr>
     <tr><td><b>Net pay (${esc(line.method)})</b></td><td><b>${taka(line.net)}</b></td></tr>
     </table>
     <p>SR commission reference (paid separately, not in net): ${taka(line.commission_reference)}</p>
     </body></html>`,
  );
  w.document.close();
  w.print();
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Label className="text-xs">{label}</Label>
      {children}
    </div>
  );
}

function PayrollPage() {
  const { t } = useT();
  const qc = useQueryClient();
  const { data: me } = useMe();
  const roles = me?.roles ?? [];
  const canView = canViewPayroll(roles);
  const [branch, setBranch] = useState("all");
  const query = useQuery({
    queryKey: ["pay8-centre", branch],
    queryFn: () => fetchPay8Centre(branch === "all" ? undefined : branch),
    enabled: canView,
  });
  const centre = query.data;
  const invalidate = () => qc.invalidateQueries({ queryKey: ["pay8-centre"] });
  const mut = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      toast.success(t("Saved"));
      invalidate();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const run = (fn: () => Promise<unknown>) => mut.mutate(fn);

  const [empId, setEmpId] = useState("");
  const [form, setForm] = useState<Record<string, string>>({ payment_method: "cash" });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const [period, setPeriod] = useState(() => new Date().toISOString().slice(0, 7));
  const [leaveDeduct, setLeaveDeduct] = useState(false);
  const [genBranch, setGenBranch] = useState("");
  const [editLine, setEditLine] = useState<string>("");
  const [editForm, setEditForm] = useState<Record<string, string>>({});
  const [retailerId, setRetailerId] = useState("");
  const [tokenDays, setTokenDays] = useState("90");
  const [newLink, setNewLink] = useState("");

  if (!canView)
    return (
      <div className="p-4">
        <PageHeader title={t("Payroll & retailer portal")} />
        <p className="text-sm text-muted-foreground">
          {t("Payroll is private — you do not have access to this page.")}
        </p>
      </div>
    );

  const branches = centre?.branches ?? [];
  const defaultBranch = genBranch || (branch !== "all" ? branch : (branches[0]?.id ?? ""));
  const employee = centre?.employees.find((e) => e.id === empId);

  return (
    <div className="space-y-4 p-4">
      <PageHeader title={t("Payroll & retailer portal")} />
      <Select value={branch} onValueChange={setBranch}>
        <SelectTrigger className="w-56">
          <SelectValue placeholder={t("All branches")} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">{t("All branches")}</SelectItem>
          {branches.map((b) => (
            <SelectItem key={b.id} value={b.id}>
              {b.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {query.error && <p className="text-sm text-destructive">{(query.error as Error).message}</p>}

      <Tabs defaultValue="payroll">
        <TabsList>
          <TabsTrigger value="payroll">{t("Payroll")}</TabsTrigger>
          {centre?.can_portal && (
            <TabsTrigger value="portal">{t("Retailer portal links")}</TabsTrigger>
          )}
        </TabsList>

        <TabsContent value="payroll" className="space-y-4">
          <Card className="space-y-3 p-4">
            <h3 className="font-semibold">{t("Monthly payroll run")}</h3>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t("Branch")}>
                <Select value={defaultBranch} onValueChange={setGenBranch}>
                  <SelectTrigger className="w-52">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label={t("Month (YYYY-MM)")}>
                <Input value={period} onChange={(e) => setPeriod(e.target.value)} />
              </Field>
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={leaveDeduct} onCheckedChange={setLeaveDeduct} />
                {t("Deduct leave days too")}
              </label>
              <Button
                disabled={mut.isPending || !defaultBranch}
                onClick={() =>
                  run(() =>
                    generatePayroll({
                      branch_id: defaultBranch,
                      period,
                      leave_deduct: leaveDeduct,
                    }),
                  )
                }
              >
                {t("Generate draft")}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {t(
                "Absent days deduct basic/30 per day. Advance balance is deducted automatically. SR commission is shown as reference only — it is paid through commission payout, never added to net. Super Admin approves before payment.",
              )}
            </p>
          </Card>

          {(centre?.runs ?? []).map((r) => (
            <Card key={r.id} className="space-y-3 overflow-x-auto p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">
                  {r.branch_name} · {r.period}
                </span>
                <Badge>{r.status}</Badge>
                <Badge variant="secondary">
                  {t("Net")}: {taka(r.total_net)}
                </Badge>
                {r.status === "draft" && centre?.is_super && (
                  <Button
                    size="sm"
                    disabled={mut.isPending}
                    onClick={() => run(() => approvePayroll(r.id))}
                  >
                    {t("Approve (Super Admin)")}
                  </Button>
                )}
                {r.status === "approved" && centre?.can_manage && (
                  <Button
                    size="sm"
                    disabled={mut.isPending}
                    onClick={() => run(() => payPayroll(r.id))}
                  >
                    {t("Pay salaries")}
                  </Button>
                )}
                {r.status !== "void" && centre?.is_super && (
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={mut.isPending}
                    onClick={() => {
                      const reason = window.prompt(t("Reason to void this payroll"));
                      if (reason) run(() => voidPayroll(r.id, reason));
                    }}
                  >
                    {t("Void")}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    downloadCsv(
                      r.lines.map((l) => ({
                        payslip: l.payslip_no,
                        employee: l.employee_name,
                        gross: l.gross,
                        deductions:
                          l.attendance_deduction +
                          l.fixed_deduction +
                          l.advance_deduction +
                          l.loan_deduction +
                          l.other_deduction,
                        commission_reference: l.commission_reference,
                        net: l.net,
                        method: l.method,
                      })),
                      `payroll-${r.period}.csv`,
                    )
                  }
                >
                  <Download className="mr-1 h-4 w-4" /> Excel/CSV
                </Button>
                <RecordExportButtons
                  title="Payroll"
                  rows={r.lines.map((l) => ({
                    payslip: l.payslip_no,
                    employee: l.employee_name,
                    gross: l.gross,
                    deductions:
                      l.attendance_deduction +
                      l.fixed_deduction +
                      l.advance_deduction +
                      l.loan_deduction +
                      l.other_deduction,
                    commission_reference: l.commission_reference,
                    net: l.net,
                    method: l.method,
                  }))}
                />
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th className="p-2">{t("Employee")}</th>
                    <th className="p-2">{t("Gross")}</th>
                    <th className="p-2">{t("Attendance")}</th>
                    <th className="p-2">{t("Advance")}</th>
                    <th className="p-2">{t("Commission (ref)")}</th>
                    <th className="p-2">{t("Net")}</th>
                    <th className="p-2" />
                  </tr>
                </thead>
                <tbody>
                  {r.lines.map((l) => (
                    <tr key={l.id} className="border-t">
                      <td className="p-2">
                        {l.employee_name}
                        <span className="block text-xs text-muted-foreground">
                          {l.payslip_no} · {l.method}
                        </span>
                      </td>
                      <td className="p-2">{taka(l.gross + l.other_allowance)}</td>
                      <td className="p-2">
                        -{taka(l.attendance_deduction)}
                        <span className="block text-xs text-muted-foreground">
                          {l.absent_days} {t("absent")}, {l.leave_days} {t("leave")}
                        </span>
                      </td>
                      <td className="p-2">-{taka(l.advance_deduction + l.loan_deduction)}</td>
                      <td className="p-2">{taka(l.commission_reference)}</td>
                      <td className="p-2 font-medium">{taka(l.net)}</td>
                      <td className="p-2">
                        <div className="flex gap-1">
                          <Button size="sm" variant="ghost" onClick={() => printPayslip(r, l)}>
                            <Printer className="h-4 w-4" />
                          </Button>
                          {r.status === "draft" && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setEditLine(l.id);
                                setEditForm({
                                  attendance_deduction: String(l.attendance_deduction),
                                  advance_deduction: String(l.advance_deduction),
                                  loan_deduction: String(l.loan_deduction),
                                  other_deduction: String(l.other_deduction),
                                  other_allowance: String(l.other_allowance),
                                });
                              }}
                            >
                              {t("Edit")}
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {editLine && r.lines.some((l) => l.id === editLine) && (
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  {(
                    [
                      "attendance_deduction",
                      "advance_deduction",
                      "loan_deduction",
                      "other_deduction",
                      "other_allowance",
                    ] as const
                  ).map((k) => (
                    <Field key={k} label={t(k)}>
                      <Input
                        inputMode="decimal"
                        value={editForm[k] ?? ""}
                        onChange={(e) => setEditForm((f) => ({ ...f, [k]: e.target.value }))}
                      />
                    </Field>
                  ))}
                  <Field label={t("Reason (required)")}>
                    <Input
                      value={editForm["reason"] ?? ""}
                      onChange={(e) => setEditForm((f) => ({ ...f, reason: e.target.value }))}
                    />
                  </Field>
                  <Button
                    disabled={mut.isPending}
                    onClick={() => run(() => editPayrollLine({ line_id: editLine, ...editForm }))}
                  >
                    {t("Save line")}
                  </Button>
                </div>
              )}
            </Card>
          ))}

          <Card className="space-y-3 p-4">
            <h3 className="font-semibold">{t("Salary structure & advance")}</h3>
            <Field label={t("Employee")}>
              <Select value={empId} onValueChange={setEmpId}>
                <SelectTrigger className="w-72">
                  <SelectValue placeholder={t("Choose employee")} />
                </SelectTrigger>
                <SelectContent>
                  {(centre?.employees ?? [])
                    .filter((e) => e.active)
                    .map((e) => (
                      <SelectItem key={e.id} value={e.id}>
                        {e.name} · {e.branch_name}
                        {e.advance_balance > 0
                          ? ` · ${t("advance due")} ${taka(e.advance_balance)}`
                          : ""}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </Field>
            {employee && (
              <>
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  {(
                    [
                      ["basic_salary", "Basic salary"],
                      ["house_allowance", "House allowance"],
                      ["transport_allowance", "Transport allowance"],
                      ["other_allowance", "Other allowance"],
                      ["fixed_deduction", "Fixed deduction"],
                      ["payment_reference", "Payment reference (bKash/bank)"],
                    ] as const
                  ).map(([k, label]) => (
                    <Field key={k} label={t(label)}>
                      <Input
                        inputMode={k === "payment_reference" ? "text" : "decimal"}
                        placeholder={
                          employee.structure
                            ? String(employee.structure[k as keyof typeof employee.structure] ?? "")
                            : k === "basic_salary"
                              ? String(employee.salary)
                              : ""
                        }
                        value={form[k] ?? ""}
                        onChange={(e) => set(k, e.target.value)}
                      />
                    </Field>
                  ))}
                  <Field label={t("Payment method")}>
                    <Select
                      value={form["payment_method"] ?? "cash"}
                      onValueChange={(v) => set("payment_method", v)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {METHODS.map((m) => (
                          <SelectItem key={m} value={m}>
                            {m}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label={t("Advance amount")}>
                    <Input
                      inputMode="decimal"
                      value={form["advance_amount"] ?? ""}
                      onChange={(e) => set("advance_amount", e.target.value)}
                    />
                  </Field>
                </div>
                <div className="flex flex-wrap gap-2">
                  {centre?.can_manage && (
                    <Button
                      disabled={mut.isPending}
                      onClick={() =>
                        run(() => upsertSalaryStructure({ employee_id: empId, ...form }))
                      }
                    >
                      {t("Save salary structure")}
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    disabled={mut.isPending || !form["advance_amount"]}
                    onClick={() =>
                      run(() =>
                        giveAdvance({
                          employee_id: empId,
                          amount: form["advance_amount"],
                          method: form["payment_method"] ?? "cash",
                        }),
                      )
                    }
                  >
                    {t("Give advance")}
                  </Button>
                </div>
              </>
            )}
            <table className="w-full text-sm">
              <tbody>
                {(centre?.advances ?? []).slice(0, 30).map((a) => (
                  <tr key={a.id} className="border-t">
                    <td className="p-2">{a.given_on}</td>
                    <td className="p-2">{a.employee_name}</td>
                    <td className="p-2">{taka(a.amount)}</td>
                    <td className="p-2">
                      {t("Balance")}: {taka(a.balance)}
                    </td>
                    <td className="p-2">{a.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </TabsContent>

        {centre?.can_portal && (
          <TabsContent value="portal" className="space-y-4">
            <Card className="space-y-3 p-4">
              <h3 className="font-semibold">{t("Retailer self-service link")}</h3>
              <p className="text-xs text-muted-foreground">
                {t(
                  "The retailer sees only their own balance, statement, invoices, receipts, orders and retailer prices — never dealer price or cost. The link expires and can be revoked anytime. The full link is shown only once.",
                )}
              </p>
              <div className="flex flex-wrap items-end gap-3">
                <Field label={t("Retailer")}>
                  <Select value={retailerId} onValueChange={setRetailerId}>
                    <SelectTrigger className="w-64">
                      <SelectValue placeholder={t("Choose retailer")} />
                    </SelectTrigger>
                    <SelectContent>
                      {(centre?.retailers ?? []).map((r) => (
                        <SelectItem key={r.id} value={r.id}>
                          {r.shop_name} · {r.phone}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label={t("Valid days")}>
                  <Input
                    inputMode="numeric"
                    value={tokenDays}
                    onChange={(e) => setTokenDays(e.target.value)}
                  />
                </Field>
                <Button
                  disabled={mut.isPending || !retailerId}
                  onClick={async () => {
                    try {
                      const r = await createPortalToken({
                        retailer_id: retailerId,
                        days: Number(tokenDays || 90),
                      });
                      setNewLink(`${window.location.origin}${r.path}`);
                      invalidate();
                    } catch (e) {
                      toast.error((e as Error).message);
                    }
                  }}
                >
                  {t("Create secure link")}
                </Button>
              </div>
              {newLink && (
                <div className="flex items-center gap-2 rounded-md border p-3">
                  <span className="break-all font-mono text-xs">{newLink}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      void navigator.clipboard.writeText(newLink);
                      toast.success(t("Link copied"));
                    }}
                  >
                    <Copy className="mr-1 h-4 w-4" /> {t("Copy")}
                  </Button>
                </div>
              )}
              <table className="w-full text-sm">
                <tbody>
                  {(centre?.portal_tokens ?? []).map((tk) => (
                    <tr key={tk.id} className="border-t">
                      <td className="p-2">{tk.retailer_name}</td>
                      <td className="p-2">
                        {tk.revoked_at
                          ? t("Revoked")
                          : `${t("Expires")} ${tk.expires_at.slice(0, 10)}`}
                      </td>
                      <td className="p-2">
                        {t("Used")}: {tk.access_count}
                      </td>
                      <td className="p-2">
                        {!tk.revoked_at && (
                          <Button
                            size="sm"
                            variant="destructive"
                            disabled={mut.isPending}
                            onClick={() => run(() => revokePortalToken(tk.id))}
                          >
                            {t("Revoke")}
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
