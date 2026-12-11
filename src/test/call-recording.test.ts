import { describe, expect, it } from "vitest";
import {
  RECORDING_MAX_BYTES,
  formatRecordingSize,
  formatRecordingTime,
  pickRecordingMime,
  recordingExtension,
  recordingPathFor,
  shapeRecordingListItem,
  shapeRecordingMetadata,
} from "@/lib/call-recording";

describe("call recording helpers (0085)", () => {
  it("prefers opus/webm, falls back to mp4 (Safari), then gives up", () => {
    expect(pickRecordingMime(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickRecordingMime((m) => m === "audio/mp4")).toBe("audio/mp4");
    expect(pickRecordingMime((m) => m === "audio/webm")).toBe("audio/webm");
    expect(pickRecordingMime(() => false)).toBeNull();
    expect(
      pickRecordingMime((m) => {
        if (m.includes("webm")) throw new Error("probe blew up");
        return m === "audio/ogg";
      }),
    ).toBe("audio/ogg");
  });

  it("maps mime types to file extensions", () => {
    expect(recordingExtension("audio/webm;codecs=opus")).toBe("webm");
    expect(recordingExtension("audio/mp4")).toBe("mp4");
    expect(recordingExtension("audio/x-m4a")).toBe("m4a");
    expect(recordingExtension("audio/ogg;codecs=opus")).toBe("ogg");
    expect(recordingExtension("audio/mpeg")).toBe("mp3");
  });

  it("builds the <call-id>/<user-id>.<ext> storage path", () => {
    expect(recordingPathFor("call-1", "user-1", "audio/webm;codecs=opus")).toBe(
      "call-1/user-1.webm",
    );
    expect(recordingPathFor("call-1", "user-2", "audio/mp4")).toBe("call-1/user-2.mp4");
  });

  it("shapes metadata for record_call_recording, clamping duration", () => {
    expect(
      shapeRecordingMetadata({
        callId: "call-1",
        userId: "user-1",
        mime: "audio/webm;codecs=opus",
        sizeBytes: 12345.9,
        durationSeconds: 61.6,
      }),
    ).toEqual({
      callId: "call-1",
      storagePath: "call-1/user-1.webm",
      mime: "audio/webm",
      sizeBytes: 12345,
      durationSeconds: 62,
    });
    // A clock glitch must never make the RPC reject the row.
    expect(
      shapeRecordingMetadata({
        callId: "c",
        userId: "u",
        mime: "audio/mp4",
        sizeBytes: 10,
        durationSeconds: 999_999,
      }).durationSeconds,
    ).toBe(18_000);
    expect(
      shapeRecordingMetadata({
        callId: "c",
        userId: "u",
        mime: "audio/mp4",
        sizeBytes: 10,
        durationSeconds: Number.NaN,
      }).durationSeconds,
    ).toBe(0);
  });

  it("size cap is 50 MB", () => {
    expect(RECORDING_MAX_BYTES).toBe(50 * 1024 * 1024);
  });

  it("shapes a recordings-list row, naming the recording side", () => {
    const row = {
      id: "r1",
      call_id: "call-1",
      recorded_by: "user-2",
      recorded_by_name: "Bilal",
      caller_id: "user-1",
      caller_name: "Amina",
      callee_id: "user-2",
      callee_name: "Bilal",
      call_started_at: "2026-12-12T08:32:00.000Z",
      storage_path: "call-1/user-2.mp4",
      mime: "audio/mp4",
      size_bytes: "204800",
      duration_seconds: "125",
      created_at: "2026-12-12T08:35:00.000Z",
    };
    const item = shapeRecordingListItem(row);
    expect(item.recordedBySide).toBe("callee");
    expect(item.callerName).toBe("Amina");
    expect(item.calleeName).toBe("Bilal");
    expect(item.sizeBytes).toBe(204800);
    expect(item.durationSeconds).toBe(125);

    const callerSide = shapeRecordingListItem({ ...row, recorded_by: "user-1" });
    expect(callerSide.recordedBySide).toBe("caller");

    const anonymous = shapeRecordingListItem({
      ...row,
      recorded_by_name: null,
      caller_name: null,
    });
    expect(anonymous.recordedByName).toBe("Unknown");
    expect(anonymous.callerName).toBe("Unknown");
  });

  it("formats Dhaka time and size for the list", () => {
    // 08:32 UTC = 14:32 in Dhaka.
    expect(formatRecordingTime("2026-12-12T08:32:00.000Z", "en")).toContain("14:32");
    expect(formatRecordingTime("not-a-date", "en")).toBe("");
    expect(formatRecordingSize(3.4 * 1024 * 1024)).toBe("3.4 MB");
    expect(formatRecordingSize(0)).toBe("0 KB");
  });
});
