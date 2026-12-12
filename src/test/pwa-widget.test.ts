import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildWidgetTotals, WIDGET_TAG } from "@/lib/widget-data";

/**
 * PWA shortcuts + Windows 11 widget (2026-12-12, user-approved both).
 * Android gets long-press shortcuts (no true home-screen widget for
 * PWAs); Windows 11 gets a Widgets Board Adaptive Card fed only by
 * totals the signed-in dashboard already shows — no server endpoint.
 */
const manifest = JSON.parse(readFileSync("public/manifest.webmanifest", "utf8")) as {
  start_url: string;
  display: string;
  shortcuts: { name: string; short_name: string; url: string; icons: { src: string }[] }[];
  widgets: {
    name: string;
    tag: string;
    template: string;
    ms_ac_template: string;
    data: string;
    screenshots: { src: string; sizes: string }[];
    update: number;
  }[];
};
const template = JSON.parse(readFileSync("public/widgets/firoza-today-template.json", "utf8")) as {
  type: string;
  body: unknown[];
  actions: { verb: string }[];
};
const placeholder = JSON.parse(
  readFileSync("public/widgets/firoza-today-data.json", "utf8"),
) as Record<string, string>;
const widgetSw = readFileSync("public/widget-sw-v1.js", "utf8");
const viteConfig = readFileSync("vite.config.ts", "utf8");

describe("PWA shortcuts", () => {
  it("keeps start_url/display and adds four Bangla shortcuts to real routes", () => {
    expect(manifest.start_url).toBe("/dashboard");
    expect(manifest.display).toBe("fullscreen");
    expect(manifest.shortcuts.map((s) => s.url)).toEqual([
      "/sales",
      "/nightly-reports",
      "/dashboard?chat=list",
      "/boss",
    ]);
    for (const s of manifest.shortcuts) {
      expect(s.name.length).toBeGreaterThan(0);
      expect(s.short_name.length).toBeGreaterThan(0);
      expect(s.icons[0]?.src).toBe("/icon-192.png");
    }
  });
});

describe("Windows 11 widget", () => {
  it("manifest widget entry is complete per Microsoft's required fields", () => {
    expect(manifest.widgets).toHaveLength(1);
    const w = manifest.widgets[0]!;
    expect(w.name).toBe("Firoza আজকের হিসাব");
    expect(w.tag).toBe(WIDGET_TAG);
    expect(w.template).toBe("firoza-today-template");
    expect(w.ms_ac_template).toBe("widgets/firoza-today-template.json");
    expect(w.data).toBe("widgets/firoza-today-data.json");
    expect(w.screenshots[0]).toMatchObject({ src: "/icon-512.png", sizes: "512x512" });
    expect(w.update).toBe(3600);
  });

  it("template is an Adaptive Card whose bindings match the data shape", () => {
    expect(template.type).toBe("AdaptiveCard");
    const raw = JSON.stringify(template);
    for (const key of ["scope", "todaySales", "partnerDue", "kistiOverdue", "updatedAt"]) {
      expect(raw).toContain(`\${${key}}`);
      expect(placeholder[key]).toBeTruthy();
    }
    expect(template.actions.map((a) => a.verb)).toEqual(["open-app", "open-dues"]);
  });

  it("service worker handles the widget lifecycle and is imported", () => {
    for (const ev of ["widgetinstall", "widgetuninstall", "widgetresume", "widgetclick"]) {
      expect(widgetSw).toContain(`"${ev}"`);
    }
    expect(widgetSw).toContain("updateByTag");
    expect(widgetSw).toContain('"widget-data"');
    expect(viteConfig).toContain('importScripts: ["push-sw-v5.js", "widget-sw-v1.js"]');
    expect(viteConfig).toContain('"widgets/*.json"');
  });

  it("totals are formatted taka with a Dhaka update time, totals only", () => {
    const totals = buildWidgetTotals({
      scope: "সব শাখা",
      todaySales: 119398,
      partnerDue: 192467,
      kistiOverdue: 0,
      now: new Date("2026-12-12T01:19:00Z"),
    });
    expect(totals.todaySales).toBe("৳1,19,398");
    expect(totals.partnerDue).toBe("৳1,92,467");
    expect(totals.kistiOverdue).toBe("৳0");
    expect(totals.updatedAt).toContain("সর্বশেষ হালনাগাদ:");
    expect(Object.keys(totals).sort()).toEqual(
      ["kistiOverdue", "partnerDue", "scope", "todaySales", "updatedAt"].sort(),
    );
  });
});
