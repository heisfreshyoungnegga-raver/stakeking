import { z } from "zod";

import { paymultiGrossUpMinor, paymultiCoverMinor } from "./paymulti-contract";

describe("paymultiCoverMinor", () => {
  it("cover 0% is identical to the plain gross-up", () => {
    expect(paymultiCoverMinor(20000, 0)).toEqual({ requestedMinor: 20000, feeMinor: 2989, coverMinor: 0, totalMinor: 22989 });
  });
  it("cover 6% on GH₵200 covers GH₵12 (fee 29.89, total 217.89)", () => {
    expect(paymultiCoverMinor(20000, 6)).toEqual({ requestedMinor: 20000, feeMinor: 2989, coverMinor: 1200, totalMinor: 21789 });
  });
  it("cover 10% on GH₵100 covers GH₵10 (fee 14.95, total 104.95)", () => {
    expect(paymultiCoverMinor(10000, 10)).toEqual({ requestedMinor: 10000, feeMinor: 1495, coverMinor: 1000, totalMinor: 10495 });
  });
  it("cover 100% covers the whole fee, total equals the deposit", () => {
    expect(paymultiCoverMinor(20000, 100)).toEqual({ requestedMinor: 20000, feeMinor: 2989, coverMinor: 2989, totalMinor: 20000 });
  });
  it("cover never exceeds the fee", () => {
    for (let requested = 100; requested <= 500000; requested += 137) {
      for (const pct of [1, 6, 50, 100, 150]) {
        const r = paymultiCoverMinor(requested, pct);
        expect(r.coverMinor).toBeLessThanOrEqual(r.feeMinor);
        expect(r.totalMinor).toBe(requested + r.feeMinor - r.coverMinor);
        expect(r.totalMinor).toBeGreaterThanOrEqual(requested);
      }
    }
  });
});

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
