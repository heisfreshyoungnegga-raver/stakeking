import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";

// StakeKing engine build: Payteller instant MoMo (Prince, 2026-11-14).
// Same server-function shape as the PayPulse plumbing, but the work
// happens on the platform backend (the PrimeStake/Oddaroa engine,
// reached through its adapter RPCs). Payteller flow: create a payment
// -> the engine returns a checkout_url -> the player is redirected
// there, picks a network, enters their MoMo number and approves the
// total (principal + 2% customer-paid fee) on their phone -> the
// signed webhook credits the wallet, re-verified against Payteller's
// verify endpoint. Crediting only ever happens from the webhook or
// the status re-check — never from the redirect back to the site.

const paytellerNetworkSchema = z.enum(["mtn", "telecel", "airteltigo", "at"]);

type PaytellerMethod = { id: string; method: string; label: string };

async function adapterRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { getRequest } = await import("@tanstack/react-start/server");
  const auth = getRequest()?.headers.get("authorization");
  if (!auth) throw new Error("Unauthorized: No authorization header provided");
  const base = (process.env["SUPABASE_URL"] ?? "").replace(/\/+$/, "");
  const key = process.env["SUPABASE_PUBLISHABLE_KEY"] ?? "";
  const resp = await fetch(`${base}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { Authorization: auth, apikey: key, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  const data: unknown = await resp.json().catch(() => null);
  if (!resp.ok) {
    const message = (data as { message?: string } | null)?.message ?? `Payment service error (${resp.status})`;
    throw new Error(message);
  }
  return data as T;
}

export const getPaytellerReadiness = createServerFn({ method: "POST" }).middleware([requireSupabaseAuth]).handler(async () => {
  try {
    const result = await adapterRpc<{ ready: boolean; accountMode: "live" | "test" | null; reason: string; methods: PaytellerMethod[] }>("payteller_readiness", {});
    return { ready: result.ready, liveEnabled: result.ready && result.accountMode === "live", accountMode: result.accountMode, reason: result.reason, retryAt: 0, methods: [...result.methods], methodSource: "documented_ghs" as const };
  } catch (error) {
    return { ready: false, liveEnabled: false as const, accountMode: null, reason: error instanceof Error ? error.message : "Payteller account check failed.", retryAt: 0, methods: [], methodSource: "unavailable" as const };
  }
});

export const createPaytellerPayment = createServerFn({ method: "POST" }).middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ amountMinor: z.number().int().min(20000).max(500000), network: paytellerNetworkSchema }).parse(input))
  .handler(async ({ data }) => {
    const result = await adapterRpc<{ id: string | null; status: string; reference: string; checkout_url: string | null; expires_at: string | null; fee_ghs: number | null; customer_fee_ghs: number | null; credit_ghs: number | null; reason: string; action: { type: string; redirectUrl: string | null; expiresAt: string | null; ussdFallback: string | null } }>("payteller_deposit_create", {
      _amount_minor: data.amountMinor,
      _method: "mobile_money",
      _network: data.network,
    });
    return { id: result.id, status: result.status, reference: result.reference, checkoutUrl: result.checkout_url, expiresAt: result.expires_at, feeGhs: result.fee_ghs, customerFeeGhs: result.customer_fee_ghs, creditGhs: result.credit_ghs, reason: result.reason, action: result.action };
  });

export const checkPaytellerPayment = createServerFn({ method: "POST" }).middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => z.object({ id: z.string().min(1).max(200) }).parse(input))
  .handler(async ({ data }) => {
    return adapterRpc<{ status: string; credited: boolean; webhookVerified: boolean; action: { type: string; redirectUrl: string | null; expiresAt: string | null; ussdFallback: string | null } }>("deposit_status", { _id: data.id });
  });
