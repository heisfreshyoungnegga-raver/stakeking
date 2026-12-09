import { z } from "zod";

import { paymultiGrossUpMinor } from "./paymulti-contract";

describe("paymultiGrossUpMinor", () => {
  it("charges GH₵117.65 for a GH₵100 credit (fee GH₵17.65, net GH₵100.00)", () => {
    expect(paymultiGrossUpMinor(10000)).toEqual({ chargedMinor: 11765, feeMinor: 1765, netMinor: 10000 });
  });
  it("charges GH₵235.30 for a GH₵200 credit", () => {
    expect(paymultiGrossUpMinor(20000)).toEqual({ chargedMinor: 23530, feeMinor: 3530, netMinor: 20000 });
  });
  it("charges GH₵588.24 for a GH₵500 credit (fee GH₵88.24, net GH₵500.00)", () => {
    expect(paymultiGrossUpMinor(50000)).toEqual({ chargedMinor: 58824, feeMinor: 8824, netMinor: 50000 });
  });
  it("never nets below the requested amount and never overshoots by more than 1 pesewa", () => {
    for (let requested = 100; requested <= 500000; requested += 137) {
      const { chargedMinor, feeMinor, netMinor } = paymultiGrossUpMinor(requested);
      expect(chargedMinor * 0.85).toBeLessThanOrEqual(requested + 1);
      expect(chargedMinor - feeMinor).toBe(netMinor);
      expect(netMinor).toBeGreaterThanOrEqual(requested);
      expect(netMinor - requested).toBeLessThanOrEqual(1);
    }
  });
  it("handles the smallest deposit (GH₵1)", () => {
    expect(paymultiGrossUpMinor(100)).toEqual({ chargedMinor: 118, feeMinor: 18, netMinor: 100 });
  });
});
