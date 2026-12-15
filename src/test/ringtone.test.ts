import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { RING_PATTERNS } from "@/lib/ringtone";

describe("ringtone patterns", () => {
  it("incoming is loud, dual-tone, vibrating, looping", () => {
    const p = RING_PATTERNS.incoming;
    expect(p.freqs).toHaveLength(2);
    expect(p.gain).toBeGreaterThanOrEqual(0.4);
    expect(p.onMs).toBeLessThan(p.cycleMs);
    expect(p.vibrate.length).toBeGreaterThan(0);
  });
  it("outgoing ringback is classic 440+480, quieter, no vibration", () => {
    const p = RING_PATTERNS.outgoing;
    expect(p.freqs).toEqual([440, 480]);
    expect(p.gain).toBeLessThan(RING_PATTERNS.incoming.gain);
    expect(p.vibrate).toEqual([]);
    expect(p.cycleMs).toBeGreaterThan(p.onMs);
  });
  it("provider unlocks on gesture and rings both directions", () => {
    const src = readFileSync("src/components/ChatCallProvider.tsx", "utf8");
    expect(src).toContain("installRingtoneUnlock()");
    expect(src).toContain('screen === "incoming" ? "incoming"');
    expect(src).toContain('screen === "outgoing" ? "outgoing"');
    expect(src).toContain("startRing(ringKind)");
  });
});
