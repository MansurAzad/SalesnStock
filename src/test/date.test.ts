import { describe, expect, it } from "vitest";
import { dhakaDayEndIso, dhakaDayStartIso } from "@/lib/date";

describe("Dhaka accounting day boundaries", () => {
  it("uses Bangladesh midnight regardless of the device timezone", () => {
    expect(dhakaDayStartIso("2026-11-30")).toBe("2026-11-29T18:00:00.000Z");
    expect(dhakaDayEndIso("2026-11-30")).toBe("2026-11-30T17:59:59.999Z");
  });

  it("keeps adjacent accounting days continuous with no overlap", () => {
    expect(dhakaDayEndIso("2026-11-30")).toBe(
      new Date(new Date(dhakaDayStartIso("2026-12-01")).getTime() - 1).toISOString(),
    );
  });
});
