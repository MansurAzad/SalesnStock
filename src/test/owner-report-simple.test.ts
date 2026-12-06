import { createElement, type ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { buildDailySummary, compareText, compareToPrevious } from "@/lib/manager-report";
import { LangProvider, useT } from "@/lib/i18n";
import { ComparisonRow, SummaryCard } from "@/components/boss/deck-shared";

// Owner-side daily simplicity (feature/owner-report-simple): the
// 2-line summary + yesterday comparison on the brand-shop and
// dealer-house daily screens, and the plain Bangla profit labels.
// Pure-function gaps only — what src/test/manager-report.test.ts
// already covers (normal summary, zero-sales/zero-dues day, basic
// up/down/same maths, day/month steps) is not repeated here.

describe("owner daily summary — dues line", () => {
  it("counts partner pending inside the dues line (dues + partner, one total)", () => {
    // The screens pass duesTotal = dues.total + partnerPending.total:
    // ৳20,000 kisti dues + ৳15,000 partner receivable = ৳35,000 due.
    const s = buildDailySummary(
      {
        phones: 5,
        invoices: 5,
        salesTotal: 80000,
        cashCollected: 45000,
        duesTotal: 20000 + 15000,
        customersOwing: 3,
      },
      "bn",
    );
    expect(s.line2).toBe("বাকি আছে ৳৩৫,০০০ — ৩ জন কাস্টমারের কাছে।");
  });

  it("says the same in English", () => {
    const s = buildDailySummary(
      {
        phones: 5,
        invoices: 5,
        salesTotal: 80000,
        cashCollected: 45000,
        duesTotal: 35000,
        customersOwing: 3,
      },
      "en",
    );
    expect(s.line2).toBe("৳35,000 still due — from 3 customers.");
  });

  it("says plainly when nothing sold but money is still due", () => {
    const s = buildDailySummary(
      {
        phones: 0,
        invoices: 0,
        salesTotal: 0,
        cashCollected: 0,
        duesTotal: 15000,
        customersOwing: 2,
      },
      "bn",
    );
    expect(s.line1).toBe("আজ এখনো কোনো ফোন বিক্রি হয়নি।");
    expect(s.line2).toBe("বাকি আছে ৳১৫,০০০ — ২ জন কাস্টমারের কাছে।");
  });
});

describe("owner comparison maths — edge cases", () => {
  it("zero vs zero is 'same' with no percentage (no division crash)", () => {
    const c = compareToPrevious(0, 0);
    expect(c).toEqual({ diff: 0, pct: null, direction: "same" });
    expect(compareText(c, 0, "day", "bn")).toBe("গতকালের মতোই");
    expect(compareText(c, 0, "day", "en")).toBe("Same as yesterday");
  });

  it("handles a negative previous figure mathematically", () => {
    // A day that ended negative (e.g. refunds outweighed sales):
    // 10,000 now vs −5,000 yesterday is up by 15,000.
    const up = compareToPrevious(10000, -5000);
    expect(up).toEqual({ diff: 15000, pct: -300, direction: "up" });
    expect(compareText(up, up.diff, "day", "bn")).toBe("গতকালের চেয়ে ৳১৫,০০০ বেশি");
    // −8,000 vs −5,000 is down by 3,000.
    const down = compareToPrevious(-8000, -5000);
    expect(down).toEqual({ diff: -3000, pct: 60, direction: "down" });
    expect(compareText(down, down.diff, "day", "en")).toBe("৳3,000 less than yesterday");
  });
});

describe("owner shared blocks", () => {
  it("SummaryCard renders both lines", () => {
    render(
      createElement(SummaryCard, {
        line1: "আজ ১২টা ফোন বিক্রি হয়েছে, ৳১,২০,০০০ পেয়েছি।",
        line2: "বাকি আছে ৳৩৫,০০০ — ৩ জন কাস্টমারের কাছে।",
      }),
    );
    expect(screen.getByText("আজ ১২টা ফোন বিক্রি হয়েছে, ৳১,২০,০০০ পেয়েছি।")).toBeInTheDocument();
    expect(screen.getByText("বাকি আছে ৳৩৫,০০০ — ৩ জন কাস্টমারের কাছে।")).toBeInTheDocument();
  });

  it("ComparisonRow colours up green, down red, same muted", () => {
    const { rerender } = render(
      createElement(ComparisonRow, {
        label: "Today's sales",
        text: "৳20,000 more than yesterday",
        direction: "up",
      }),
    );
    expect(screen.getByText("৳20,000 more than yesterday").className).toContain("text-emerald-700");
    rerender(
      createElement(ComparisonRow, {
        label: "Today's sales",
        text: "৳20,000 less than yesterday",
        direction: "down",
      }),
    );
    expect(screen.getByText("৳20,000 less than yesterday").className).toContain("text-red-700");
    rerender(
      createElement(ComparisonRow, {
        label: "Today's sales",
        text: "Same as yesterday",
        direction: "same",
      }),
    );
    expect(screen.getByText("Same as yesterday").className).toContain("text-muted-foreground");
  });
});

// The Bangla dictionary itself is not exported from src/lib/i18n.tsx —
// t() only exists inside the LangProvider context — so the labels are
// asserted through a real provider, the way the screens consume them.
function Probe({ keys }: { keys: string[] }): ReactElement {
  const { t } = useT();
  return createElement(
    "div",
    null,
    keys.map((k) => createElement("span", { key: k }, t(k))),
  );
}

describe("owner plain Bangla labels", () => {
  const keys = [
    "Profit (on paper)",
    "Profit (cash in hand)",
    "Today's sales",
    "Cash collected",
    "Partner receivable today",
    "Compared with yesterday",
  ];

  it("maps the profit labels to plain Bangla", () => {
    localStorage.setItem("lang", "bn");
    render(createElement(LangProvider, null, createElement(Probe, { keys })));
    expect(screen.getByText("হিসাবের লাভ")).toBeInTheDocument();
    expect(screen.getByText("নগদ লাভ")).toBeInTheDocument();
    localStorage.removeItem("lang");
  });

  it("maps the renamed daily labels to plain Bangla", () => {
    localStorage.setItem("lang", "bn");
    render(createElement(LangProvider, null, createElement(Probe, { keys })));
    expect(screen.getByText("আজকের বিক্রি")).toBeInTheDocument();
    expect(screen.getByText("নগদ পেলাম")).toBeInTheDocument();
    expect(screen.getByText("বাকি আছে")).toBeInTheDocument();
    expect(screen.getByText("গতকালের সঙ্গে তুলনা")).toBeInTheDocument();
    localStorage.removeItem("lang");
  });

  it("leaves the English keys untouched in English", () => {
    localStorage.setItem("lang", "en");
    render(createElement(LangProvider, null, createElement(Probe, { keys })));
    for (const k of keys) expect(screen.getByText(k)).toBeInTheDocument();
    localStorage.removeItem("lang");
  });
});
