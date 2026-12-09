import { z } from "zod";

export const paymultiNetworkSchema = z.enum(["MTN", "TELECEL", "AIRTELTIGO", "GMONEY"]);
// One-time payment codes are digits only (documented OTP flow).
export const paymultiOtpSchema = z.string().regex(/^\d{4,8}$/, "Enter the 4–8 digit code from PayMulti.");
export const paymultiStatusSchema = z.enum(["requires_payment_method", "processing", "succeeded", "failed", "canceled", "refunded", "partially_refunded", "unknown"]);
export const paymultiIntentSchema = z.object({
  id: z.string().regex(/^pay_[A-Za-z0-9_-]+$/).max(200),
  status: paymultiStatusSchema,
  amount: z.number().int().positive(),
  currency: z.literal("GHS"),
  reference: z.string().max(200).optional(),
  // Fee is set when the payment succeeds: total deducted, split
  // network/platform; net = amount − fee − amount_refunded.
  fee: z.number().int().nonnegative().optional(),
  fee_details: z.object({ network: z.number().int().nonnegative(), platform: z.number().int().nonnegative() }).optional(),
  net: z.number().int().nonnegative().optional(),
  next_action: z.object({
    type: z.enum(["await_prompt", "otp", "redirect", "none", "bank_transfer"]),
    url: z.string().url().optional(),
    expires_at: z.string().optional(),
  }).optional(),
});

export const GHANA_PAYMENT_METHODS_PAYMULTI = [
  { id: "MTN", method: "mobile_money", label: "MTN Mobile Money" },
  { id: "TELECEL", method: "mobile_money", label: "Telecel Cash" },
  { id: "AIRTELTIGO", method: "mobile_money", label: "AT Money" },
  { id: "GMONEY", method: "mobile_money", label: "G-Money" },
] as const;

export function paymentStatusLabel(status: string) {
  if (status === "succeeded") return "Successful";
  if (status === "failed") return "Failed";
  return "Pending";
}

// Fee semantics (LIVE rate is 15%, not the 13% the docs claim —
// proven 2026-12-09 by 9 live verify responses: PayMulti returns
// net = 0.85 x charged exactly. The old 13% gross-up stranded
// every paid deposit, net short of the requested amount. Fee is
// taken from what the customer pays): the customer is charged a
// grossed-up total and the wallet is credited exactly the requested
// amount. Gross-up: charge = ceil(requested / 0.85), fee =
// round(charge * 0.15), net = charge − fee. Net is always >=
// requested and at most 1 pesewa over (same formula as the engine's
// paymultiGrossUpMinor — keep both in sync).
export function paymultiGrossUpMinor(requestedMinor: number): { chargedMinor: number; feeMinor: number; netMinor: number } {
  const chargedMinor = Math.ceil(requestedMinor / 0.85);
  const feeMinor = Math.round(chargedMinor * 0.15);
  return { chargedMinor, feeMinor, netMinor: chargedMinor - feeMinor };
}

export function assertPayMultiIntentMatches(intent: z.infer<typeof paymultiIntentSchema>, expected: { id?: string; chargedMinor: number; requestedMinor: number; reference: string }) {
  if (expected.id && intent.id !== expected.id) throw new Error("PayMulti payment details differ from the deposit. Verification is paused; no wallet credit was added.");
  if (intent.amount !== expected.chargedMinor) throw new Error("PayMulti payment details differ from the deposit. Verification is paused; no wallet credit was added.");
  if (intent.net !== undefined && intent.net < expected.requestedMinor) throw new Error("PayMulti payment details differ from the deposit. Verification is paused; no wallet credit was added.");
  if (intent.reference !== undefined && intent.reference !== expected.reference) throw new Error("PayMulti payment details differ from the deposit. Verification is paused; no wallet credit was added.");
}

// Only provider-owned HTTPS actions are accepted until other gateway origins are verified.
export function safePaymentRedirect(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || !["paymultigateway.com"].includes(parsed.hostname)) return null;
    if ([...parsed.searchParams.keys()].some((key) => /secret|token|api.?key|^cs$/i.test(key))) return null;
    return parsed.href;
  } catch { return null; }
}

export function publicPaymentAction(intent: z.infer<typeof paymultiIntentSchema>) {
  return {
    type: intent.next_action?.type === "otp" ? "submit_otp" : intent.next_action?.type ?? "none",
    redirectUrl: safePaymentRedirect(intent.next_action?.url),
    expiresAt: intent.next_action?.expires_at ?? null,
    ussdFallback: null,
  };
}

export type PayMultiQuote = { accountName: string; requestedMinor: number; feeMinor: number; totalMinor: number; currency: "GHS" };
