import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { localToday } from "@/lib/date";
import { useT } from "@/lib/i18n";
import { formatEntryDate, isFutureEntryDate, parseFlexibleDate } from "@/lib/entry-date";

/**
 * Entry-date field for every entry form: default today, flexible
 * DD/MM/YYYY typing (5, 5/1, 050126, 05/01/2026) plus a calendar.
 * Backdated entries show in that date's accounts; future is blocked.
 * When the date is not today a reason box appears (required by SQL
 * for cash into an already-counted day).
 */
export function EntryDateField({
  value,
  onChange,
  reason,
  onReasonChange,
  id = "entry-date",
}: {
  value: string;
  onChange: (iso: string) => void;
  reason?: string;
  onReasonChange?: (reason: string) => void;
  id?: string;
}) {
  const { t } = useT();
  const [text, setText] = useState(() => formatEntryDate(value));
  const today = localToday();
  const invalid = parseFlexibleDate(text, today) === null;
  const future = !invalid && isFutureEntryDate(value, today);
  const backdated = value !== today;
  return (
    <div className="space-y-1">
      <Label className="text-xs" htmlFor={id}>
        {t("Entry date")} (DD/MM/YYYY)
      </Label>
      <div className="flex gap-2">
        <Input
          id={id}
          inputMode="numeric"
          placeholder="DD/MM/YYYY"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const parsed = parseFlexibleDate(e.target.value, today);
            if (parsed) onChange(parsed);
          }}
          onBlur={() => setText(formatEntryDate(value))}
        />
        <Input
          type="date"
          aria-label={t("Entry date")}
          className="w-40"
          max={today}
          value={value}
          onChange={(e) => {
            if (!e.target.value) return;
            onChange(e.target.value);
            setText(formatEntryDate(e.target.value));
          }}
        />
      </div>
      {invalid ? (
        <p className="text-xs text-destructive">{t("Invalid date")}</p>
      ) : future ? (
        <p className="text-xs text-destructive">{t("Entry date cannot be in the future")}</p>
      ) : backdated ? (
        <p className="text-xs text-muted-foreground">
          {t("This entry will show in the accounts of")} {formatEntryDate(value)}
        </p>
      ) : null}
      {backdated && onReasonChange ? (
        <Input
          placeholder={t("Reason for backdated entry (required if cash already counted)")}
          value={reason ?? ""}
          onChange={(e) => onReasonChange(e.target.value)}
        />
      ) : null}
    </div>
  );
}
