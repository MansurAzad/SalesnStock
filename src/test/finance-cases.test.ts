import { describe, expect, it } from "vitest";
import { canReverseSettlement, financeCaseReceived } from "@/routes/_authenticated/finance";

// M-16: the Received column (and the CSV export) shows the settled amount
// for settled AND reversed cases — a reversed case was settled first, so
// the money did arrive — and nothing for pending/cancelled cases.
// M-18: the "Reverse settlement" button is an HQ / branch-manager
// correction on the case's own branch, mirroring reverse_finance_
// settlement's can_approve_branch gate (0017; can_write_hq is included
// in it). The server enforces it; the button only hides it.

function receivedCase(overrides: { status: string; amount?: number; commission?: number }) {
  return {
    status: overrides.status,
    amount: overrides.amount ?? 10000,
    commission: overrides.commission ?? 0,
  };
}

function me(overrides: { canWriteHq?: boolean; roles?: string[]; branch_id?: string | null }) {
  return {
    canWriteHq: overrides.canWriteHq ?? false,
    roles: overrides.roles ?? [],
    branch_id: overrides.branch_id ?? null,
  };
}

const VIVO = "22222222-2222-2222-2222-222222222222";
const OTHER = "33333333-3333-3333-3333-333333333333";

describe("financeCaseReceived (M-16)", () => {
  it("shows the settled amount for a settled case", () => {
    expect(financeCaseReceived(receivedCase({ status: "settled" }))).toBe(10000);
  });

  it("shows the settled amount net of commission for a legacy partial settlement", () => {
    expect(
      financeCaseReceived(receivedCase({ status: "settled", amount: 129997, commission: 9997 })),
    ).toBe(120000);
  });

  it("shows the settled amount for a reversed case — the money did arrive before the return", () => {
    expect(financeCaseReceived(receivedCase({ status: "reversed" }))).toBe(10000);
    expect(
      financeCaseReceived(receivedCase({ status: "reversed", amount: 129997, commission: 9997 })),
    ).toBe(120000);
  });

  it("shows nothing for pending and cancelled cases", () => {
    expect(financeCaseReceived(receivedCase({ status: "pending" }))).toBeNull();
    expect(financeCaseReceived(receivedCase({ status: "cancelled" }))).toBeNull();
  });
});

describe("canReverseSettlement (M-18)", () => {
  it("allows HQ writers for any branch", () => {
    expect(canReverseSettlement(me({ canWriteHq: true }), { branch_id: OTHER })).toBe(true);
  });

  it("allows the own-branch branch manager", () => {
    expect(
      canReverseSettlement(me({ roles: ["branch_manager"], branch_id: VIVO }), { branch_id: VIVO }),
    ).toBe(true);
  });

  it("denies a branch manager for another branch's case", () => {
    expect(
      canReverseSettlement(me({ roles: ["branch_manager"], branch_id: VIVO }), {
        branch_id: OTHER,
      }),
    ).toBe(false);
  });

  it("denies sales and accountant roles on their own branch", () => {
    expect(
      canReverseSettlement(me({ roles: ["sales"], branch_id: VIVO }), { branch_id: VIVO }),
    ).toBe(false);
    expect(
      canReverseSettlement(me({ roles: ["accountant"], branch_id: VIVO }), { branch_id: VIVO }),
    ).toBe(false);
  });

  it("denies when nobody is signed in", () => {
    expect(canReverseSettlement(null, { branch_id: VIVO })).toBe(false);
    expect(canReverseSettlement(undefined, { branch_id: VIVO })).toBe(false);
  });
});
