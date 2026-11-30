import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptOfflineOperations, encryptOfflineOperations } from "@/lib/offline-backup";
import type { OutboxOp } from "@/lib/offline";

const operation: OutboxOp = {
  client_ref: "offline-ref-1",
  kind: "sale",
  payload: { phone: "01712345678", items: [{ item_id: "imei-1" }] },
  queued_at: "2026-11-30T12:00:00.000Z",
  label: "Sale for confidential customer",
  state: "pending",
  user_id: "user-1",
};

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("encrypted offline queue backup", () => {
  it("round-trips an operation without exposing its contents in the file", async () => {
    const encrypted = await encryptOfflineOperations(
      [operation],
      "project-1",
      "user-1",
      "a long enough secret",
    );

    expect(encrypted).not.toContain(operation.label);
    expect(encrypted).not.toContain("01712345678");
    await expect(
      decryptOfflineOperations(encrypted, "project-1", "user-1", "a long enough secret"),
    ).resolves.toEqual([operation]);
  });

  it("rejects a wrong passphrase, project, or account", async () => {
    const encrypted = await encryptOfflineOperations(
      [operation],
      "project-1",
      "user-1",
      "a long enough secret",
    );

    await expect(
      decryptOfflineOperations(encrypted, "project-1", "user-1", "another secret value"),
    ).rejects.toThrow("Could not decrypt offline backup");
    await expect(
      decryptOfflineOperations(encrypted, "project-2", "user-1", "a long enough secret"),
    ).rejects.toThrow("different project or user");
    await expect(
      decryptOfflineOperations(encrypted, "project-1", "user-2", "a long enough secret"),
    ).rejects.toThrow("different project or user");
  });

  it("rejects tampered encrypted data and operations owned by another user", async () => {
    const encrypted = await encryptOfflineOperations(
      [operation],
      "project-1",
      "user-1",
      "a long enough secret",
    );
    const tampered = JSON.parse(encrypted) as { ciphertext: string };
    tampered.ciphertext = `${tampered.ciphertext.startsWith("A") ? "B" : "A"}${tampered.ciphertext.slice(1)}`;

    await expect(
      decryptOfflineOperations(
        JSON.stringify(tampered),
        "project-1",
        "user-1",
        "a long enough secret",
      ),
    ).rejects.toThrow("Could not decrypt offline backup");
    await expect(
      encryptOfflineOperations(
        [{ ...operation, user_id: "user-2" }],
        "project-1",
        "user-1",
        "a long enough secret",
      ),
    ).rejects.toThrow("differently owned");
  });
});
