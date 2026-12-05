import { Link } from "@tanstack/react-router";
import { AlertTriangle, ArrowRight } from "lucide-react";
import { Card } from "@/components/ui/card";

// One warning in the Dashboard "Needs attention" section.
export type NeedsAttentionAlert = {
  key: string;
  label: string;
  detail: string;
  to: string;
  danger: boolean;
};

// A single warning card. Mobile behaviour is the point of this component:
// the detail used to be `truncate` (one line + ellipsis), which cut the
// low-stock model list off mid-list on a phone — the one thing the card
// exists to show. It now wraps to at most two lines (`line-clamp-2`),
// so the full detail stays readable at ~360px while the card stays tidy
// on desktop. The link is `block` and the card `h-full`, so the whole
// card is the tap target and cards in a two-column row share a height.
export function NeedsAttentionCard({ alert }: { alert: NeedsAttentionAlert }) {
  return (
    <Link to={alert.to} className="block">
      <Card
        className={`flex h-full items-start gap-3 p-4 transition-colors hover:border-primary/60 ${
          alert.danger ? "border-destructive/40 bg-destructive/5" : ""
        }`}
      >
        <AlertTriangle
          className={`mt-0.5 h-5 w-5 shrink-0 ${alert.danger ? "text-destructive" : "text-muted-foreground"}`}
        />
        <div className="min-w-0 flex-1">
          <div className="font-medium">{alert.label}</div>
          <div className="line-clamp-2 break-words text-sm text-muted-foreground">
            {alert.detail}
          </div>
        </div>
        <ArrowRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      </Card>
    </Link>
  );
}
