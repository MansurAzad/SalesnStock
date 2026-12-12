import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Owner Dashboard responsive guard (2026-12-12): on the owner's phone
 * the summary numbers overflowed their cards for large branches and
 * the whole page wobbled sideways. Pin the fixes so a later restyle
 * cannot silently reintroduce fixed-size numbers or wide padding.
 */
const boss = readFileSync("src/routes/_authenticated/boss.tsx", "utf8");
const css = readFileSync("src/styles.css", "utf8");

describe("owner reports responsive layout", () => {
  it("summary numbers scale fluidly and cards can shrink", () => {
    expect(boss).toContain("owner-summary grid grid-cols-2 gap-2");
    expect(boss).toContain("min-w-0 rounded-xl border bg-card p-3");
    expect(boss).toContain("text-[clamp(0.95rem,4.6vw,1.5rem)]");
    expect(boss).toContain("owner-summary-value");
    // The old fixed 24px value is what overflowed a half-width card.
    expect(boss).not.toContain("mt-1 text-2xl font-bold tracking-tight tabular");
  });

  it("page and sections use slim phone padding, full width", () => {
    expect(boss).toContain("owner-reports mx-auto w-full max-w-6xl px-2 py-3");
    expect(boss).toContain("min-w-0 rounded-xl border bg-card p-2.5");
  });

  it("controls cannot force the page wider than the screen", () => {
    expect(boss).not.toContain("min-w-52 flex-1");
    expect(boss).toContain("w-full min-w-0 flex-col");
  });

  it("scoped CSS guards horizontal overflow and register-card fit", () => {
    expect(css).toMatch(/\.owner-reports \{\s*overflow-x: clip;/);
    expect(css).toContain(".owner-reports .card-table tbody tr");
    expect(css).toContain("margin: 0.5rem 0;");
    expect(css).toContain("overflow-wrap: anywhere;");
  });

  it("print rules stay intact", () => {
    // C-M6: landscape is scoped to register/report pages (named page),
    // not forced on every printed page.
    expect(css).toContain("@page register-landscape");
    expect(css).toMatch(/\.owner-reports,\s*\.reports-print \{\s*page: register-landscape;/);
    expect(css).toMatch(/\.owner-reports \.owner-summary-value \{\s*font-size: 18px !important;/);
  });
});
