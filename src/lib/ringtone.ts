/**
 * Call ringtone (incoming) + ringback (outgoing), WebAudio-generated.
 *
 * Why rings were silent before: the old code created a brand-new
 * AudioContext at ring time with no user gesture, so the browser
 * autoplay policy left it "suspended" and resume() was rejected —
 * the tone never sounded (and outgoing calls had no ringback at
 * all). Fix: one shared context, unlocked on the first tap/keypress
 * anywhere in the app (installRingtoneUnlock), reused for every ring.
 * If it is still locked when a call arrives, the first tap on the
 * call screen unlocks it and the loop starts sounding immediately;
 * vibration + push notification cover the locked case.
 */

export type RingKind = "incoming" | "outgoing";

/** Tone pattern per kind: [freqA, freqB, onMs, cycleMs, gain]. */
export const RING_PATTERNS: Record<
  RingKind,
  { freqs: [number, number]; onMs: number; cycleMs: number; gain: number; vibrate: number[] }
> = {
  // Loud dual-tone trill, 1.2s on / 0.8s off, strong vibration.
  incoming: { freqs: [880, 1108], onMs: 1200, cycleMs: 2000, gain: 0.5, vibrate: [500, 200, 500] },
  // Classic ringback: 440+480 Hz, 2s on / 4s off, no vibration.
  outgoing: { freqs: [440, 480], onMs: 2000, cycleMs: 6000, gain: 0.22, vibrate: [] },
};

let ctx: AudioContext | null = null;
let unlockInstalled = false;

function getCtx(): AudioContext | null {
  try {
    if (!ctx) {
      const AC =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
    }
    return ctx;
  } catch {
    return null;
  }
}

/** Resume the shared context; call from any user gesture. */
export function unlockRingtone(): void {
  const c = getCtx();
  if (c && c.state !== "running") void c.resume().catch(() => {});
}

/** Unlock on the first interaction anywhere; safe to call repeatedly. */
export function installRingtoneUnlock(): void {
  if (unlockInstalled || typeof window === "undefined") return;
  unlockInstalled = true;
  const unlock = () => unlockRingtone();
  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock);
  window.addEventListener("touchstart", unlock, { passive: true });
}

export function ringtoneState(): string {
  return ctx?.state ?? "none";
}

/**
 * Start looping ring/ringback. Returns a stop function (idempotent).
 * Sound starts as soon as the context is running; if locked, each
 * cycle retries resume so a tap mid-ring makes it audible at once.
 */
export function startRing(kind: RingKind): () => void {
  const pattern = RING_PATTERNS[kind];
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let nodes: { osc: OscillatorNode; gain: GainNode }[] = [];

  const burst = () => {
    if (stopped) return;
    try {
      if (pattern.vibrate.length) navigator.vibrate?.(pattern.vibrate);
    } catch {
      // best-effort
    }
    const c = getCtx();
    if (!c) return;
    if (c.state !== "running") {
      void c.resume().catch(() => {});
      return; // locked for now; next cycle retries after a tap
    }
    try {
      const t = c.currentTime;
      const onSec = pattern.onMs / 1000;
      nodes = pattern.freqs.map((freq) => {
        const osc = c.createOscillator();
        const gain = c.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(pattern.gain / 2, t + 0.04);
        gain.gain.setValueAtTime(pattern.gain / 2, t + Math.max(0.05, onSec - 0.08));
        gain.gain.exponentialRampToValueAtTime(0.0001, t + onSec);
        osc.connect(gain).connect(c.destination);
        osc.start(t);
        osc.stop(t + onSec + 0.05);
        return { osc, gain };
      });
    } catch {
      // Audio unavailable; vibration/push still alert.
    }
  };

  burst();
  timer = setInterval(burst, pattern.cycleMs);

  return () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    for (const n of nodes) {
      try {
        n.osc.stop();
      } catch {
        // already stopped
      }
      try {
        n.gain.disconnect();
      } catch {
        // ignore
      }
    }
    nodes = [];
    try {
      navigator.vibrate?.(0);
    } catch {
      // ignore
    }
  };
}
