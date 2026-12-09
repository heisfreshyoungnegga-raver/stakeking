import { z } from "zod";

import { paymultiGrossUpMinor } from "./paymulti-contract";

describe("paymultiGrossUpMinor", () => {
  it("charges GH₵114.95 for a GH₵100 credit (fee GH₵14.94, net GH₵100.01)", () => {
    expect(paymultiGrossUpMinor(10000)).toEqual({ chargedMinor: 11495, feeMinor: 1494, netMinor: 10001 });
  });
  it("charges GH₵229.89 for a GH₵200 credit", () => {
    expect(paymultiGrossUpMinor(20000)).toEqual({ chargedMinor: 22989, feeMinor: 2989, netMinor: 20000 });
  });
  it("charges GH₵574.72 for a GH₵500 credit (fee GH₵74.71, net GH₵500.01)", () => {
    expect(paymultiGrossUpMinor(50000)).toEqual({ chargedMinor: 57472, feeMinor: 7471, netMinor: 50001 });
  });
  it("never nets below the requested amount and never overshoots by more than 1 pesewa", () => {
    for (let requested = 100; requested <= 500000; requested += 137) {
      const { chargedMinor, feeMinor, netMinor } = paymultiGrossUpMinor(requested);
      expect(chargedMinor * 0.87).toBeLessThanOrEqual(requested + 1);
      expect(chargedMinor - feeMinor).toBe(netMinor);
      expect(netMinor).toBeGreaterThanOrEqual(requested);
      expect(netMinor - requested).toBeLessThanOrEqual(1);
    }
  });
  it("handles the smallest deposit (GH₵1)", () => {
    expect(paymultiGrossUpMinor(100)).toEqual({ chargedMinor: 115, feeMinor: 15, netMinor: 100 });
  });
});
