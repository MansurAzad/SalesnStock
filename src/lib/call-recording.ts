import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { formatFileSize } from "@/lib/chat";

/**
 * Call recording (migration 0085) — TRANSPARENT, never secret.
 *
 * Both phones show "কল রেকর্ড হচ্ছে" for the whole connected call
 * (ChatCallProvider). Each side records the mixed audio on its own
 * device: my mic (through a gain node that follows the mute button,
 * so a muted mic is silent in the recording) + the remote voice,
 * mixed with WebAudio into a MediaRecorder. After hangup the file
 * uploads to the private 'call-recordings' bucket at
 * `<call-id>/<my-id>.<ext>` and record_call_recording() writes the
 * metadata row. Only Super Admin can list/play/download/delete
 * recordings (RLS + RPC checks server-side).
 *
 * Recording must NEVER break the call: every failure here is caught,
 * the call proceeds normally, and an upload failure after one retry
 * surfaces as a Bangla toast to the recorder — never silent loss.
 */

// call_recordings + its RPCs are not in the generated Database type
// yet (migration 0085); same one-place untyped handle as chat.ts.
const db = supabase as unknown as SupabaseClient;

export const CALL_RECORDINGS_BUCKET = "call-recordings";
/**
 * Stop-and-keep cap. At the 32 kbps opus rate below, 50 MB is
 * roughly 3.5 hours of talk — far beyond any real staff call, while
 * still bounding a forgotten open call's upload on mobile data.
 * When the cap hits, recording stops, what exists is uploaded, and
 * the user is told (the call itself continues).
 */
export const RECORDING_MAX_BYTES = 50 * 1024 * 1024;
/** Voice-grade bitrate: clear speech, ~14 MB per hour per side. */
export const RECORDING_BITS_PER_SECOND = 32_000;
/** MediaRecorder chunk cadence (ms) — bounds memory spikes. */
export const RECORDING_TIMESLICE_MS = 5_000;

// ------------------------------------------------------------------ pure
// Pure helpers — unit-tested in src/test/call-recording.test.ts.

/** Mime candidates in preference order: opus/webm, then mp4 (Safari). */
export const RECORDING_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/x-m4a",
  "audio/ogg;codecs=opus",
  "audio/ogg",
] as const;

/**
 * First mime type this browser's MediaRecorder supports, or null
 * when recording is unsupported (call then proceeds unrecorded on
 * this side; the other side still records).
 */
export function pickRecordingMime(isTypeSupported: (mime: string) => boolean): string | null {
  for (const mime of RECORDING_MIME_CANDIDATES) {
    try {
      if (isTypeSupported(mime)) return mime;
    } catch {
      // A throwing probe counts as "not supported" for that type.
    }
  }
  return null;
}

/** File extension for a recording mime type ("audio/webm;…" -> "webm"). */
export function recordingExtension(mime: string): string {
  const base = mime.split(";")[0]!.trim().toLowerCase();
  if (base === "audio/webm") return "webm";
  if (base === "audio/mp4") return "mp4";
  if (base === "audio/x-m4a") return "m4a";
  if (base === "audio/ogg") return "ogg";
  if (base === "audio/mpeg") return "mp3";
  return "webm";
}

/** Storage path of my recording of a call: `<call-id>/<my-id>.<ext>`. */
export function recordingPathFor(callId: string, userId: string, mime: string): string {
  return `${callId}/${userId}.${recordingExtension(mime)}`;
}

export interface RecordingMetadata {
  callId: string;
  storagePath: string;
  mime: string;
  sizeBytes: number;
  durationSeconds: number;
}

/**
 * Shape the record_call_recording() arguments from a finished
 * recording. Duration is clamped to the RPC's accepted range so a
 * clock glitch can never make the metadata write fail.
 */
export function shapeRecordingMetadata(input: {
  callId: string;
  userId: string;
  mime: string;
  sizeBytes: number;
  durationSeconds: number;
}): RecordingMetadata {
  return {
    callId: input.callId,
    storagePath: recordingPathFor(input.callId, input.userId, input.mime),
    mime: input.mime.split(";")[0]!.trim().toLowerCase(),
    sizeBytes: Math.max(0, Math.floor(input.sizeBytes)),
    durationSeconds: Math.min(
      18_000,
      Math.max(0, Math.round(Number.isFinite(input.durationSeconds) ? input.durationSeconds : 0)),
    ),
  };
}

/** One recording row as list_call_recordings() returns it. */
export interface CallRecordingListItem {
  id: string;
  callId: string;
  recordedBy: string;
  recordedByName: string;
  callerId: string;
  callerName: string;
  calleeId: string;
  calleeName: string;
  /** The side that recorded, in plain words: "কল করেছেন" / "কল ধরেছেন". */
  recordedBySide: "caller" | "callee";
  callStartedAt: string;
  storagePath: string;
  mime: string;
  sizeBytes: number;
  durationSeconds: number;
  createdAt: string;
}

interface RecordingRow {
  id: string;
  call_id: string;
  recorded_by: string;
  recorded_by_name: string | null;
  caller_id: string;
  caller_name: string | null;
  callee_id: string;
  callee_name: string | null;
  call_started_at: string;
  storage_path: string;
  mime: string;
  size_bytes: number | string;
  duration_seconds: number | string;
  created_at: string;
}

/** Map one list_call_recordings() row into the UI shape. */
export function shapeRecordingListItem(row: RecordingRow): CallRecordingListItem {
  return {
    id: row.id,
    callId: row.call_id,
    recordedBy: row.recorded_by,
    recordedByName: row.recorded_by_name || "Unknown",
    callerId: row.caller_id,
    callerName: row.caller_name || "Unknown",
    calleeId: row.callee_id,
    calleeName: row.callee_name || "Unknown",
    recordedBySide: row.recorded_by === row.caller_id ? "caller" : "callee",
    callStartedAt: row.call_started_at,
    storagePath: row.storage_path,
    mime: row.mime,
    sizeBytes: Number(row.size_bytes) || 0,
    durationSeconds: Number(row.duration_seconds) || 0,
    createdAt: row.created_at,
  };
}

/** Dhaka date+time for the recordings list, e.g. "12 Dec 2026, 14:32". */
export function formatRecordingTime(iso: string, lang: "en" | "bn" = "bn"): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(lang === "bn" ? "bn-BD" : "en-GB", {
    timeZone: "Asia/Dhaka",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

/** "3.4 MB" label for a recording size (reuses the chat formatter). */
export function formatRecordingSize(bytes: number): string {
  return formatFileSize(bytes) || "0 KB";
}

// ---------------------------------------------------------------- recorder
export interface FinishedRecording {
  blob: Blob;
  mime: string;
  durationSeconds: number;
  /** True when the 50 MB cap stopped recording before hangup. */
  truncated: boolean;
}

/**
 * Mixed-audio recorder for one call. Construct, start() once the
 * call is connected and both streams exist, setMuted() with the mute
 * button, stop() at hangup. Any failure leaves `started` false and
 * the call untouched.
 */
export class CallRecorder {
  private ctx: AudioContext | null = null;
  private localGain: GainNode | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private bytes = 0;
  private startedAtMs = 0;
  private truncated = false;
  private stopPromise: Promise<FinishedRecording | null> | null = null;
  readonly mime: string | null;

  constructor(
    private onTruncated?: () => void,
    /** Fired when recording stops on its own (size cap), so the
     * banner can stop claiming the call is being recorded (M6). */
    private onStopped?: () => void,
  ) {
    this.mime =
      typeof MediaRecorder !== "undefined"
        ? pickRecordingMime((m) => MediaRecorder.isTypeSupported(m))
        : null;
  }

  get supported(): boolean {
    return this.mime !== null;
  }

  get started(): boolean {
    return this.recorder !== null;
  }

  /** True only while audio is actually being captured (M6). */
  get recording(): boolean {
    return this.recorder?.state === "recording";
  }

  /**
   * Begin recording local + remote. Returns false (call proceeds
   * normally) when unsupported or anything throws. `muted` seeds the
   * local gain so joining muted never leaks the first seconds.
   */
  start(localStream: MediaStream, remoteStream: MediaStream, muted: boolean): boolean {
    if (!this.mime || this.recorder) return false;
    try {
      const Ctx =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return false;
      const ctx = new Ctx();
      this.ctx = ctx;
      void ctx.resume().catch(() => {});

      const destination = ctx.createMediaStreamDestination();

      // My mic through a gain node: mute sets gain 0, so muted speech
      // is silent in the recording regardless of how the browser
      // treats a disabled track in WebAudio.
      const localSource = ctx.createMediaStreamSource(localStream);
      this.localGain = ctx.createGain();
      this.localGain.gain.value = muted ? 0 : 1;
      localSource.connect(this.localGain).connect(destination);

      const remoteSource = ctx.createMediaStreamSource(remoteStream);
      remoteSource.connect(destination);

      const recorder = new MediaRecorder(destination.stream, {
        mimeType: this.mime,
        audioBitsPerSecond: RECORDING_BITS_PER_SECOND,
      });
      this.recorder = recorder;
      this.chunks = [];
      this.bytes = 0;
      this.truncated = false;
      this.startedAtMs = Date.now();
      recorder.ondataavailable = (event) => {
        if (!event.data || event.data.size === 0) return;
        this.chunks.push(event.data);
        this.bytes += event.data.size;
        if (this.bytes >= RECORDING_MAX_BYTES && recorder.state === "recording") {
          this.truncated = true;
          try {
            recorder.stop();
          } catch {
            // Already stopping; stop() below still finalizes.
          }
          this.onTruncated?.();
          this.onStopped?.();
        }
      };
      recorder.start(RECORDING_TIMESLICE_MS);
      return true;
    } catch (e) {
      console.warn("[call-recording] could not start:", e instanceof Error ? e.message : e);
      this.teardown();
      return false;
    }
  }

  /** Follow the mute button: muted mic = silence in the recording. */
  setMuted(muted: boolean): void {
    if (this.localGain && this.ctx) {
      this.localGain.gain.setValueAtTime(muted ? 0 : 1, this.ctx.currentTime);
    }
  }

  /**
   * Stop and return the finished recording (null when nothing was
   * recorded). Safe to call more than once; never throws.
   */
  stop(): Promise<FinishedRecording | null> {
    if (this.stopPromise) return this.stopPromise;
    const recorder = this.recorder;
    if (!recorder || !this.mime) {
      this.teardown();
      return Promise.resolve(null);
    }
    const mime = this.mime;
    const startedAtMs = this.startedAtMs;
    this.stopPromise = new Promise<FinishedRecording | null>((resolve) => {
      const finish = () => {
        const durationSeconds = Math.max(0, (Date.now() - startedAtMs) / 1000);
        const blob = new Blob(this.chunks, { type: mime });
        const truncated = this.truncated;
        this.teardown();
        resolve(blob.size > 0 ? { blob, mime, durationSeconds, truncated } : null);
      };
      if (recorder.state === "inactive") {
        // Cap already stopped it; final chunk was delivered then.
        finish();
        return;
      }
      recorder.onstop = finish;
      try {
        recorder.stop();
      } catch {
        finish();
      }
    });
    return this.stopPromise;
  }

  private teardown(): void {
    this.recorder = null;
    this.localGain = null;
    this.chunks = [];
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

// ------------------------------------------------------------- data layer
/**
 * Upload a finished recording + write its metadata row. One retry
 * after a short pause (flaky mobile data at hangup is common), then
 * throw — the caller toasts in Bangla so the loss is never silent.
 *
 * No storage upsert: SELECT on the bucket is Super-Admin-only, and
 * RLS UPDATE needs the row visible, so a participant cannot
 * overwrite. Instead the retry tolerates "already exists" (the
 * first attempt's identical file landed; only the metadata write
 * failed) and proceeds to the RPC, which upserts the row.
 */
export async function uploadCallRecording(
  callId: string,
  userId: string,
  finished: FinishedRecording,
): Promise<void> {
  const meta = shapeRecordingMetadata({
    callId,
    userId,
    mime: finished.mime,
    sizeBytes: finished.blob.size,
    durationSeconds: finished.durationSeconds,
  });
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 3_000));
    try {
      const { error: uploadError } = await supabase.storage
        .from(CALL_RECORDINGS_BUCKET)
        .upload(meta.storagePath, finished.blob, {
          contentType: meta.mime,
          upsert: false,
        });
      if (uploadError && !/already exists|duplicate|409/i.test(uploadError.message ?? "")) {
        throw new Error(uploadError.message || "upload failed");
      }
      const { error } = await db.rpc("record_call_recording", {
        _call_id: meta.callId,
        _storage_path: meta.storagePath,
        _mime: meta.mime,
        _size_bytes: meta.sizeBytes,
        _duration_seconds: meta.durationSeconds,
      });
      if (error) throw new Error(error.message || "metadata failed");
      return;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastError ?? new Error("কল রেকর্ডিং আপলোড করা যায়নি");
}

/** Super Admin: one page of recordings, newest first. */
export async function fetchCallRecordings(
  limit = 50,
  offset = 0,
): Promise<CallRecordingListItem[]> {
  const { data, error } = await db.rpc("list_call_recordings", {
    _limit: limit,
    _offset: offset,
  });
  if (error) throw new Error(error.message || "রেকর্ডিংয়ের তালিকা পাওয়া যায়নি");
  return ((data ?? []) as RecordingRow[]).map(shapeRecordingListItem);
}

/** Super Admin: 1-hour signed URL to play/download one recording. */
export async function getRecordingSignedUrl(path: string): Promise<string> {
  const { data, error } = await supabase.storage
    .from(CALL_RECORDINGS_BUCKET)
    .createSignedUrl(path, 3600);
  if (error || !data?.signedUrl) {
    throw new Error(error?.message || "রেকর্ডিংটি চালানো যায়নি");
  }
  return data.signedUrl;
}

/**
 * Super Admin: delete one recording — storage object first, then the
 * metadata row, so a storage failure leaves the row visible to retry
 * (removing an already-missing object succeeds, so a retry after a
 * half-finished delete still completes).
 */
export async function deleteCallRecording(item: CallRecordingListItem): Promise<void> {
  const { error: removeError } = await supabase.storage
    .from(CALL_RECORDINGS_BUCKET)
    .remove([item.storagePath]);
  if (removeError) throw new Error(removeError.message || "রেকর্ডিং মুছা যায়নি");
  const { error } = await db.rpc("delete_call_recording", { _id: item.id });
  if (error) throw new Error(error.message || "রেকর্ডিং মুছা যায়নি");
}
