import { describe, expect, it } from "vitest";
import { partnerBalance } from "@/components/PartnerAccounts";

describe("partner balance", () => {
  it("pending case amount is owed by the partner", () => {
    expect(partnerBalance([{ amount: 50000, commission: 0, status: "pending" }], [])).toBe(50000);
  });
  it("settled historical case with recorded receipt leaves nothing owed", () => {
    expect(
      partnerBalance(
        [{ amount: 50000, commission: 2000, status: "settled" }],
        [{ kind: "received", amount: 48000 }],
      ),
    ).toBe(0);
  });
  it("outgoing partner payments do not increase or reduce this business receivable", () => {
    expect(partnerBalance([], [{ kind: "paid", amount: 1500 }])).toBe(0);
  });
  it("reversed legacy partial settlement nets to zero (H-4)", () => {
    // Pre-0030 partial settlement: case 129,997, received 120,000, commission
    // 9,997. After return_sale reverses the case and writes the 120,000
    // 'paid' leg, the partner must owe nothing — not the old 9,997 commission.
    expect(
      partnerBalance(
        [{ id: "case-1", amount: 129997, commission: 9997, status: "reversed" }],
        [
          { kind: "received", amount: 120000, case_id: "case-1" },
          { kind: "paid", amount: 120000, case_id: "case-1" },
        ],
      ),
    ).toBe(0);
  });
  it("reversed case with no receipt never creates a receivable (H-4, H-2 fallback)", () => {
    // Old 0040 fell back to the full case amount for the reversal leg even
    // when nothing was ever received. The credit is capped at what was
    // actually received, so the phantom leg cannot turn into money owed.
    expect(
      partnerBalance(
        [{ id: "case-1", amount: 129997, commission: 0, status: "reversed" }],
        [{ kind: "paid", amount: 129997, case_id: "case-1" }],
      ),
    ).toBe(0);
  });
  it("reversed settled case with a full receipt nets to zero", () => {
    expect(
      partnerBalance(
        [{ id: "case-1", amount: 50000, commission: 0, status: "reversed" }],
        [
          { kind: "received", amount: 50000, case_id: "case-1" },
          { kind: "paid", amount: 50000, case_id: "case-1" },
        ],
      ),
    ).toBe(0);
  });
  it("reversed case leaves other partners' pending and settled cases unchanged", () => {
    expect(
      partnerBalance(
        [
          { id: "case-1", amount: 129997, commission: 9997, status: "reversed" },
          { id: "case-2", amount: 40000, commission: 0, status: "pending" },
          { id: "case-3", amount: 60000, commission: 0, status: "settled" },
        ],
        [
          { kind: "received", amount: 120000, case_id: "case-1" },
          { kind: "paid", amount: 120000, case_id: "case-1" },
          { kind: "received", amount: 60000, case_id: "case-3" },
        ],
      ),
    ).toBe(40000);
  });
  it("pending case after a settlement reversal owes the full amount again (H-4, 0077)", () => {
    // Settle -> reverse_finance_settlement leaves the case pending
    // (commission reset to 0) with received = paid = 120,000. The
    // partner owes the whole 129,997 again — the old formula showed
    // amount - received = 9,997 because it credited 'paid' only for
    // reversed cases.
    expect(
      partnerBalance(
        [{ id: "case-1", amount: 129997, commission: 0, status: "pending" }],
        [
          { kind: "received", amount: 120000, case_id: "case-1" },
          { kind: "paid", amount: 120000, case_id: "case-1" },
        ],
      ),
    ).toBe(129997);
  });
  it("pending case after a full-settlement reversal owes the full amount again (H-4, 0077)", () => {
    expect(
      partnerBalance(
        [{ id: "case-1", amount: 50000, commission: 0, status: "pending" }],
        [
          { kind: "received", amount: 50000, case_id: "case-1" },
          { kind: "paid", amount: 50000, case_id: "case-1" },
        ],
      ),
    ).toBe(50000);
  });
  it("cancelled case after a settlement reversal nets to zero (H-4, 0077)", () => {
    expect(
      partnerBalance(
        [{ id: "case-1", amount: 129997, commission: 0, status: "cancelled" }],
        [
          { kind: "received", amount: 120000, case_id: "case-1" },
          { kind: "paid", amount: 120000, case_id: "case-1" },
        ],
      ),
    ).toBe(0);
  });
});
