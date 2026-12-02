import { createFileRoute, Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/BranchPicker";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";

export const Route = createFileRoute("/_authenticated/installments")({
  head: () => ({ meta: [{ title: "Partner financing — Dealer ERP" }] }),
  component: PartnerFinancingNotice,
});

function PartnerFinancingNotice() {
  const { t } = useT();
  return (
    <div>
      <PageHeader title={t("Partner financing")} />
      <Card className="max-w-2xl space-y-3 p-6">
        <h2 className="text-lg font-semibold">
          {t("Customer installments are partner-collected")}
        </h2>
        <p className="text-sm text-muted-foreground">
          {t(
            "For new partner-financed sales, customers pay the down payment at the showroom. The partner pays the remaining balance to the dealer and collects monthly installments directly. Do not create showroom schedules or collect partner installments.",
          )}
        </p>
        <p className="text-sm text-muted-foreground">
          {t(
            "Older in-house installment schedules remain visible on customer profiles for reference only. Showroom collection is disabled — installments are collected directly by the finance partner. Use Finance to review and settle partner receivables.",
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <Link to="/finance">{t("Open Finance Partner Settlements")}</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link to="/customers">{t("Review legacy customer schedules")}</Link>
          </Button>
        </div>
      </Card>
    </div>
  );
}
