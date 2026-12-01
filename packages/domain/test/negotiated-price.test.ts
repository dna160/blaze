import { describe, expect, it } from "vitest";

import { recurringLeaseStrategy } from "../src/booking-model/recurring-lease.strategy.js";
import type { PricingConfig } from "../src/booking-model/types.js";
import { money } from "../src/money.js";

/**
 * PRD go-live 2 §15 acceptance 1, at the domain level: a Rp 1,000,000/month
 * unit negotiated to Rp 920,000. The rent is billed at 920,000, PPN on 920,000
 * when PKP, and the deposit is still one month of the LIST rent.
 */
const negotiated: PricingConfig = {
  basePrice: money(920_000),
  listPrice: money(1_000_000),
  depositBasePrice: money(1_000_000),
  currency: "IDR",
  adminFee: money(100_000),
  depositRule: { type: "MULTIPLE_OF_RENT", multiple: 1 },
  taxInclusive: false,
};

const window = { startDate: new Date(2026, 10, 27), termMonths: 3 };

describe("negotiated price (PRD go-live 2 §15.2–15.3)", () => {
  it("bills the agreed rent, taxes the agreed rent, and keeps the deposit on the list rent", () => {
    const draft = recurringLeaseStrategy.computeInitialInvoice(window, negotiated, { isTenantPkp: true });
    const by = (t: string) => draft.lines.filter((l) => l.lineType === t);
    expect(by("RENT").map((l) => l.amount.toString())).toEqual(["920000"]);
    expect(by("DISCOUNT")).toEqual([]);
    expect(by("DEPOSIT")[0]!.amount.toString()).toBe("1000000");
    // PPN on rent + admin fee, at the agreed rent.
    expect(by("TAX")[0]!.amount.toString()).toBe("112200");
    expect(draft.totalAmount.toString()).toBe(String(920_000 + 100_000 + 112_200 + 1_000_000));
  });

  it("not PKP: no tax line", () => {
    const draft = recurringLeaseStrategy.computeInitialInvoice(window, negotiated, { isTenantPkp: false });
    expect(draft.lines.some((l) => l.lineType === "TAX")).toBe(false);
    expect(draft.totalAmount.toString()).toBe(String(920_000 + 100_000 + 1_000_000));
  });

  it("showDiscountOnInvoice prints the list rent and a Potongan line, same total and same PPN", () => {
    const plain = recurringLeaseStrategy.computeInitialInvoice(window, negotiated, { isTenantPkp: true });
    const shown = recurringLeaseStrategy.computeInitialInvoice(window, { ...negotiated, showDiscountOnInvoice: true }, { isTenantPkp: true });
    expect(shown.lines.find((l) => l.lineType === "RENT")!.amount.toString()).toBe("1000000");
    expect(shown.lines.find((l) => l.lineType === "DISCOUNT")!.amount.toString()).toBe("-80000");
    expect(shown.totalAmount.toString()).toBe(plain.totalAmount.toString());
    expect(shown.taxAmount.toString()).toBe(plain.taxAmount.toString());
  });

  it("a scheduled cycle bills the agreed rent too", () => {
    const draft = recurringLeaseStrategy.computeCycleInvoice!(new Date(2026, 11, 27), new Date(2027, 0, 26), negotiated, { isTenantPkp: false });
    expect(draft.totalAmount.toString()).toBe("920000");
  });

  it("no listPrice: unchanged behaviour (one rent line, deposit from the rent)", () => {
    const plain: PricingConfig = { basePrice: money(1_000_000), currency: "IDR", depositRule: { type: "MULTIPLE_OF_RENT", multiple: 1 }, taxInclusive: false };
    const draft = recurringLeaseStrategy.computeInitialInvoice(window, { ...plain, showDiscountOnInvoice: true }, { isTenantPkp: false });
    expect(draft.lines.filter((l) => l.lineType === "RENT").map((l) => l.amount.toString())).toEqual(["1000000"]);
    expect(draft.lines.find((l) => l.lineType === "DEPOSIT")!.amount.toString()).toBe("1000000");
  });
});
