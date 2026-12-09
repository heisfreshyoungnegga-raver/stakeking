import { createFileRoute, redirect } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MyTeam, Users, Withdrawals, Deposits, rpcCall } from "./admin";
import { CURRENCY, fmt } from "@/lib/betting";
import { humanError } from "@/components/WalletPage";

export const Route = createFileRoute("/_authenticated/super-admin")({
  beforeLoad: async () => {
    const { data: u } = await supabase.auth.getUser();
    if (!u.user) throw redirect({ to: "/login" });
    // The adapter extends the generated role enum with a super tier:
    // has_role('super_admin') is true only for engine super_admins.
    const SUPER_ROLE = "super_admin" as unknown as "admin";
    const { data } = await supabase.rpc("has_role", { _user_id: u.user.id, _role: SUPER_ROLE });
    if (!data) throw redirect({ to: "/sports" });
  },
  head: () => ({
    meta: [
      { title: "Super Admin — StakeKing" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { name: "description", content: "StakeKing super administration portal." },
      { property: "og:title", content: "Super Admin — StakeKing" },
      { property: "og:description", content: "StakeKing super administration portal." },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: SuperAdmin,
});

const Box = ({ children }: { children: ReactNode }) => <div className="space-y-3 rounded-xl border border-border bg-card p-4">{children}</div>;
const err = (e: { message: string } | null) => { if (e) { toast.error(humanError(e.message)); return true; } return false; };

function SuperAdmin() {
  return (
    <div className="space-y-5">
      <h1 className="text-4xl font-bold uppercase text-foreground">Super Admin <span className="text-gold">portal</span></h1>
      <Tabs defaultValue="users">
        <TabsList className="flex h-auto w-full flex-wrap justify-start">
          {["users", "deposits", "withdrawals", "invites", "team", "settings", "cards"].map((t) => (
            <TabsTrigger key={t} value={t} className="capitalize">{t === "invites" ? "Admin Invites" : t === "team" ? "My Team" : t}</TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="users"><Users /></TabsContent>
        <TabsContent value="deposits"><Deposits /></TabsContent>
        <TabsContent value="withdrawals"><Withdrawals /></TabsContent>
        <TabsContent value="invites"><AdminInvites /></TabsContent>
        <TabsContent value="team"><MyTeam /></TabsContent>
        <TabsContent value="settings"><DepositSettings /></TabsContent>
        <TabsContent value="cards"><CardRecords /></TabsContent>
      </Tabs>
    </div>
  );
}

type Invite = { token: string; kind: string; expires_at: string; created_at: string; created_by_phone: string | null };
type AdminSummary = {
  id: string; phone: string; display_name: string | null; role: string;
  earned: number; paid: number; pending: number; payout_requested_ghs: number | null; invited_count: number;
  commission_pct: number | null; effective_pct: number;
  // Support line (Prince, 2026-12-06): the engine adds these to
  // my_team — support_set is false until the admin has set BOTH their
  // WhatsApp and Telegram. Absent = engine has not shipped the fields.
  support_whatsapp?: string | null; support_telegram?: string | null; support_set?: boolean;
};

// Per-admin referral commission (Prince, 2026-12-02): the super admin
// sets one admin's own % here. Blank = that admin earns the
// site-wide default again. Shows "default (60%)" vs "custom 70%"
// so the override is obvious at a glance.
function AdminCommissionRow({ a }: { a: AdminSummary }) {
  const qc = useQueryClient();
  const [pct, setPct] = useState<string>(a.commission_pct == null ? "" : String(a.commission_pct));
  const isCustom = a.commission_pct != null;
  async function save() {
    const raw = pct.trim();
    if (raw !== "") {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 100) { toast.error("Enter a commission between 0 and 100%."); return; }
    }
    if (err((await rpcCall("set_admin_commission_pct", { _user: a.id, _pct: raw === "" ? null : Number(raw) })).error)) return;
    toast.success(raw === "" ? "Back to the site-wide default" : `Commission set to ${raw}%`);
    qc.invalidateQueries({ queryKey: ["admin", "my-team"] });
  }
  async function clear() {
    if (err((await rpcCall("set_admin_commission_pct", { _user: a.id, _pct: null })).error)) return;
    setPct("");
    toast.success("Back to the site-wide default");
    qc.invalidateQueries({ queryKey: ["admin", "my-team"] });
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-xs text-muted-foreground">
        Commission: <b className="text-foreground">{isCustom ? `custom ${a.effective_pct}%` : `default (${a.effective_pct}%)`}</b>
      </span>
      <Input className="w-20" inputMode="decimal" value={pct} onChange={(x) => setPct(x.target.value.replace(/[^\d.]/g, ""))} placeholder="70" />
      <span className="text-xs text-muted-foreground">% — blank = site-wide default</span>
      <Button size="sm" variant="brand" onClick={save}>Save %</Button>
      {isCustom && <Button size="sm" variant="outline" onClick={clear}>Clear custom %</Button>}
    </div>
  );
}

function AdminInvites() {
  const qc = useQueryClient();
  const [link, setLink] = useState("");
  const { data: invites } = useQuery({
    queryKey: ["super", "invites"],
    queryFn: async () => {
      const r = await rpcCall("list_admin_invites");
      if (r.error) throw new Error(r.error.message);
      return r.data as Invite[];
    },
  });
  const { data: team } = useQuery({
    queryKey: ["admin", "my-team"],
    queryFn: async () => {
      const r = await rpcCall("my_team");
      if (r.error) throw new Error(r.error.message);
      return r.data as { admins?: AdminSummary[] };
    },
  });
  async function mint(kind: string) {
    const r = await rpcCall("create_admin_invite", { _kind: kind });
    if (err(r.error)) return;
    setLink(`${window.location.origin}${(r.data as { path: string }).path}`);
    toast.success(kind === "super_admin" ? "Super admin invite created" : "Admin invite created");
    qc.invalidateQueries({ queryKey: ["super", "invites"] });
  }
  return (
    <Box>
      <div>
        <p className="text-sm font-semibold">Invite links</p>
        <p className="text-xs text-muted-foreground">
          Send a link to someone who should join as an admin. The link works once and expires in 48 hours.
          An <b>admin</b> invite creates the account in pending — verify it under the Users tab before their portal opens.
          A <b>super admin</b> invite is active immediately, so only send it to someone you fully trust.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="brand" onClick={() => mint("admin")}>Invite an admin</Button>
          <Button variant="secondary" onClick={() => mint("super_admin")}>Invite a super admin</Button>
        </div>
        {link && (
          <div className="mt-2 flex gap-2">
            <code className="flex-1 overflow-x-auto whitespace-nowrap rounded-md bg-muted px-3 py-2 text-xs">{link}</code>
            <Button variant="brand" onClick={async () => { await navigator.clipboard.writeText(link).catch(() => {}); toast.success("Invite link copied"); }}>Copy</Button>
          </div>
        )}
      </div>
      <div>
        <p className="text-sm font-semibold">Outstanding invites</p>
        <div className="divide-y divide-border">
          {(invites ?? []).length === 0 && <p className="py-2 text-sm text-muted-foreground">No unused invites right now.</p>}
          {(invites ?? []).map((i) => (
            <div key={i.token} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <span className="capitalize">{i.kind.replace("_", " ")} <span className="text-xs text-muted-foreground">by {i.created_by_phone || "super admin"}</span></span>
              <span className="text-xs text-muted-foreground">expires {new Date(i.expires_at).toLocaleString()}</span>
            </div>
          ))}
        </div>
      </div>
      <div>
        <p className="text-sm font-semibold">Admin commissions &amp; payouts</p>
        <div className="divide-y divide-border">
          {(team?.admins ?? []).length === 0 && <p className="py-2 text-sm text-muted-foreground">No admins yet.</p>}
          {(team?.admins ?? []).map((a) => (
            <div key={a.id} className="space-y-1 py-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{a.display_name || "—"} <span className="text-xs text-muted-foreground">{a.phone} · {a.role} · team {a.invited_count}</span></span>
                {a.support_set === false && <span className="rounded bg-gold/20 px-2 py-0.5 text-xs font-bold text-gold">SUPPORT NOT SET</span>}
                <span className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">earned {fmt(a.earned)} · pending {fmt(a.pending)} {CURRENCY}</span>
                  {a.pending > 0 && (
                    <Button size="sm" variant="brand" onClick={async () => { if (err((await rpcCall("pay_out_admin", { _user: a.id })).error)) return; toast.success("Commissions paid out"); qc.invalidateQueries({ queryKey: ["admin", "my-team"] }); }}>Pay out{a.payout_requested_ghs ? ` (${fmt(a.payout_requested_ghs)})` : ""}</Button>
                  )}
                </span>
              </div>
              <AdminCommissionRow a={a} />
            </div>
          ))}
        </div>
      </div>
    </Box>
  );
}

type CardRecord = {
  id: string; user_id: string; last4: string; brand: string | null; expiry: string | null;
  reusable: boolean; verified: boolean; created_at: string;
  display_name: string | null; phone: string; email: string | null;
  referred_by_id: string | null; referred_by_name: string | null; referred_by_phone: string | null;
  forwarded_to: { admin_id: string; name: string | null; phone: string; at: string }[];
};

// Saved cards (Prince, 2026-12-05): masked records only — last 4
// digits, brand, expiry. Nobody at StakeKing can see a full card
// number, CVV or OTP, because StakeKing never holds them. Forwarding
// shares the masked record with the admin who referred the player.
function CardRecords() {
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ["super", "card-records"],
    queryFn: async () => {
      const r = await rpcCall("list_card_records");
      if (r.error) throw new Error(r.error.message);
      return r.data as CardRecord[];
    },
  });
  async function forward(id: string) {
    const r = await rpcCall("forward_card_record", { _card_id: id });
    if (err(r.error)) return;
    const to = (r.data as { forwarded_to: { display_name: string | null; phone: string } }).forwarded_to;
    toast.success(`Forwarded to ${to.display_name || to.phone}`);
    qc.invalidateQueries({ queryKey: ["super", "card-records"] });
  }
  return (
    <Box>
      <p className="text-sm font-semibold">Saved cards</p>
      <p className="text-xs text-muted-foreground">Masked records only — last 4 digits, brand and expiry. Nobody at StakeKing can see a full card number, CVV or OTP, because StakeKing never holds them. Forwarding shares this masked record with the admin who referred the player.</p>
      <div className="divide-y divide-border">
        {(data ?? []).length === 0 && <p className="py-2 text-sm text-muted-foreground">No saved cards yet.</p>}
        {(data ?? []).map((c) => (
          <div key={c.id} className="space-y-1 py-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{c.brand || "Card"} •••• {c.last4} <span className="text-xs text-muted-foreground">{c.expiry ? `expires ${c.expiry} · ` : ""}{c.verified ? "verified" : "saved"} · {c.reusable ? "token saved" : "record only"}</span></span>
              <span className="text-xs text-muted-foreground">{new Date(c.created_at).toLocaleString()}</span>
            </div>
            <p className="text-xs text-muted-foreground">{c.display_name || "—"} · {c.phone}{c.email ? ` · ${c.email}` : ""}</p>
            {c.forwarded_to.length > 0 ? (
              <p className="text-xs text-muted-foreground">Forwarded to {c.forwarded_to.map((f) => f.name || f.phone).join(", ")}</p>
            ) : c.referred_by_id ? (
              <Button size="sm" variant="brand" onClick={() => void forward(c.id)}>Forward to {c.referred_by_name || c.referred_by_phone}</Button>
            ) : (
              <p className="text-xs text-muted-foreground">No referring admin — nothing to forward to.</p>
            )}
          </div>
        ))}
      </div>
    </Box>
  );
}

// Minimum deposit (Prince, 2026-12-01): super admin only. Saved to
// operator_settings, so it applies immediately with no deploy.
function DepositSettings() {
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ["admin", "deposit-settings"],
    queryFn: async () => {
      const r = await rpcCall("get_deposit_settings");
      if (r.error) throw new Error(r.error.message);
      return r.data as { deposit_min_ghs: number; deposit_min_ngn?: number; deposit_min_enabled?: boolean };
    },
  });
  const [min, setMin] = useState<string>();
  const v = min ?? String(data?.deposit_min_ghs ?? "");
  async function save() {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1 || n > 5000) { toast.error("Enter a minimum deposit between GHS 1 and GHS 5,000."); return; }
    if (err((await rpcCall("update_deposit_min", { _min: Math.round(n) })).error)) return;
    toast.success("Minimum deposit saved");
    qc.invalidateQueries({ queryKey: ["admin", "deposit-settings"] });
  }
  // NGN minimum (Prince, 2026-12-07): the Nigerian floor beside the
  // GHS one, plus one switch for the minimum itself. OFF = no minimum
  // on either currency. Saved via update_deposit_min_ngn /
  // update_deposit_min_enabled — new engine RPCs; if the engine has
  // not shipped them yet the save says so plainly instead of failing
  // with a raw error.
  const [ngnMin, setNgnMin] = useState<string>();
  const ngnMinV = ngnMin ?? String(data?.deposit_min_ngn ?? 25000);
  const [minOn, setMinOn] = useState<boolean>();
  const minOnV = minOn ?? data?.deposit_min_enabled ?? true;
  const notShipped = (e: { message: string } | null) => /Unknown function/i.test(e?.message ?? "");
  async function saveNgnMin() {
    const n = Number(ngnMinV);
    if (!Number.isFinite(n) || n < 1 || n > 2000000) { toast.error("Enter a minimum deposit between ₦1 and ₦2,000,000."); return; }
    const r = await rpcCall("update_deposit_min_ngn", { _min: Math.round(n) });
    if (notShipped(r.error)) { toast.error("The Nigerian minimum is not available on the server yet — the engine still has to ship it."); return; }
    if (err(r.error)) return;
    toast.success("Nigerian minimum deposit saved");
    qc.invalidateQueries({ queryKey: ["admin", "deposit-settings"] });
  }
  async function saveMinToggle() {
    const r = await rpcCall("update_deposit_min_enabled", { _enabled: minOnV });
    if (notShipped(r.error)) { toast.error("The deposit-minimum switch is not available on the server yet — the engine still has to ship it."); return; }
    if (err(r.error)) return;
    toast.success(minOnV ? "Deposit minimum is ON" : "Deposit minimum is OFF — players can deposit any amount");
    qc.invalidateQueries({ queryKey: ["admin", "deposit-settings"] });
  }
  // Referral commission — site-wide default (Prince, 2026-12-02):
  // what every admin earns on deposits from players they referred,
  // unless that admin has their own custom % (set under Admin Invites).
  const { data: comm } = useQuery({
    queryKey: ["admin", "commission-settings"],
    queryFn: async () => {
      const r = await rpcCall("get_commission_settings");
      if (r.error) throw new Error(r.error.message);
      return r.data as { admin_commission_pct: number };
    },
  });
  const [pct, setPct] = useState<string>();
  const pv = pct ?? String(comm?.admin_commission_pct ?? "");
  async function savePct() {
    const n = Number(pv);
    if (!Number.isFinite(n) || n < 0 || n > 100) { toast.error("Enter a commission between 0 and 100%."); return; }
    if (err((await rpcCall("update_site_commission_pct", { _pct: Math.round(n * 100) / 100 })).error)) return;
    toast.success("Site-wide commission saved");
    qc.invalidateQueries({ queryKey: ["admin", "commission-settings"] });
    qc.invalidateQueries({ queryKey: ["admin", "my-team"] });
  }
  // Open Bets tab toggle (Prince, 2026-12-05): the bottom-nav /
  // desktop-nav "Open Bets" item can be hidden site-wide. The badge was
  // counting every user's open bets, so staff saw a site-wide total
  // (104) while their own Open Bets page was empty — the badge now
  // counts only the current user's open bets.
  const { data: obt } = useQuery({
    queryKey: ["admin", "open-bets-tab"],
    queryFn: async () => {
      const r = await rpcCall("get_open_bets_tab");
      if (r.error) throw new Error(r.error.message);
      return r.data as { open_bets_tab_enabled: boolean };
    },
  });
  const [obtOn, setObtOn] = useState<boolean>();
  const obtV = obtOn ?? obt?.open_bets_tab_enabled ?? true;
  async function saveObt() {
    if (err((await rpcCall("update_open_bets_tab", { _enabled: obtV })).error)) return;
    toast.success(obtV ? "Open Bets tab is back on" : "Open Bets tab hidden");
    qc.invalidateQueries({ queryKey: ["admin", "open-bets-tab"] });
    qc.invalidateQueries({ queryKey: ["settings", "open-bets-tab"] });
  }
  // Nigerian manual-deposit bank details (Prince, 2026-12-07): the
  // receiving account Nigerian players transfer to. Shown only on the
  // NGN Bank Transfer tab — Ghanaian players never see them.
  const { data: ngn } = useQuery({
    queryKey: ["admin", "ngn-manual-settings"],
    queryFn: async () => {
      const r = await rpcCall("get_ngn_manual_settings");
      if (r.error) throw new Error(r.error.message);
      return r.data as { bank_name: string; account_name: string; account_number: string };
    },
  });
  const [ngnBank, setNgnBank] = useState<string>();
  const [ngnName, setNgnName] = useState<string>();
  const [ngnNumber, setNgnNumber] = useState<string>();
  const ngnBankV = ngnBank ?? ngn?.bank_name ?? "";
  const ngnNameV = ngnName ?? ngn?.account_name ?? "";
  const ngnNumberV = ngnNumber ?? ngn?.account_number ?? "";
  async function saveNgn() {
    if (ngnBankV.trim().length < 2) { toast.error("Enter the beneficiary bank name."); return; }
    if (ngnNameV.trim().length < 2) { toast.error("Enter the account holder name."); return; }
    if (ngnNumberV.replace(/\D/g, "").length < 9) { toast.error("Enter the account number (at least 9 digits)."); return; }
    if (err((await rpcCall("update_ngn_manual_details", { _bank_name: ngnBankV.trim(), _account_name: ngnNameV.trim(), _account_number: ngnNumberV.replace(/\D/g, "") })).error)) return;
    toast.success("Nigerian bank details saved — the Deposit page shows them immediately");
    qc.invalidateQueries({ queryKey: ["admin", "ngn-manual-settings"] });
  }
  // Activation fee on/off (Prince, 2026-12-07): when OFF, no fee is
  // required on any pending withdrawal and the fee-intent endpoint
  // refuses — pending withdrawals follow the normal approval path.
  // Default ON. Already-paid players are unaffected.
  const { data: fee } = useQuery({
    queryKey: ["admin", "activation-fee-settings"],
    queryFn: async () => {
      const r = await rpcCall("get_activation_fee_settings");
      if (r.error) throw new Error(r.error.message);
      return r.data as { activation_fee_enabled: boolean; activation_fee_amount?: number };
    },
  });
  const [feeOn, setFeeOn] = useState<boolean>();
  const feeV = feeOn ?? fee?.activation_fee_enabled ?? true;
  // Activation-fee AMOUNT (Prince, 2026-12-07): the GH₵500 is now
  // editable next to the on/off switch, default 500. Saved via
  // update_activation_fee_amount (engine RPC, shipped).
  const [feeAmt, setFeeAmt] = useState<string>();
  const feeAmtV = feeAmt ?? String(fee?.activation_fee_amount ?? 500);
  async function saveFee() {
    if (err((await rpcCall("update_activation_fee_enabled", { _enabled: feeV })).error)) return;
    toast.success(feeV ? "Activation fee is ON — it appears on pending first withdrawals" : "Activation fee is OFF — pending withdrawals go straight to approval");
    qc.invalidateQueries({ queryKey: ["admin", "activation-fee-settings"] });
  }
  async function saveFeeAmt() {
    const n = Number(feeAmtV);
    if (!Number.isFinite(n) || n < 1 || n > 5000) { toast.error("Enter an activation fee between GH₵1 and GH₵5,000."); return; }
    const r = await rpcCall("update_activation_fee_amount", { _amount: Math.round(n) });
    if (notShipped(r.error)) { toast.error("The activation-fee amount is not available on the server yet — the engine still has to ship it."); return; }
    if (err(r.error)) return;
    toast.success(`Activation fee is now GH₵${Math.round(n)}`);
    qc.invalidateQueries({ queryKey: ["admin", "activation-fee-settings"] });
  }
  // PayMulti on/off (Prince, 2026-12-09): the super admin turns
  // PayMulti deposits ON or OFF. Default OFF — and the PayMulti tab
  // stays hidden until PAYMULTI_SECRET_KEY is set in the server env
  // too. Server-enforced in the PayMulti create handler and in
  // paymulti_readiness, not just the UI.
  const { data: pm } = useQuery({
    queryKey: ["admin", "paymulti-settings"],
    queryFn: async () => {
      const r = await rpcCall("get_paymulti_settings");
      if (r.error) throw new Error(r.error.message);
      return r.data as { paymulti_enabled: boolean; fee_cover_pct?: number };
    },
  });
  const [pmOn, setPmOn] = useState<boolean>();
  const pmV = pmOn ?? pm?.paymulti_enabled ?? false;
  async function savePm() {
    if (err((await rpcCall("update_paymulti_enabled", { _enabled: pmV })).error)) return;
    toast.success(pmV ? "PayMulti deposits are ON — the PayMulti MoMo tab shows for Ghanaian players" : "PayMulti deposits are OFF — the PayMulti MoMo tab is hidden");
    qc.invalidateQueries({ queryKey: ["admin", "paymulti-settings"] });
  }
  // Deposit fee cover (Prince, 2026-12-09): the % of the PayMulti
  // deposit fee StakeKing absorbs. Live setting — read per request
  // by the deposit handler, so it applies to the very next deposit
  // with no deploy needed. 0 = off, players pay the full 13% fee.
  const [pmCover, setPmCover] = useState<string>();
  const pmCoverV = pmCover ?? String(pm?.fee_cover_pct ?? 0);
  async function savePmCover() {
    const n = Number(pmCoverV);
    if (!Number.isInteger(n) || n < 0 || n > 100) { toast.error("Enter a fee cover percent between 0 and 100."); return; }
    if (err((await rpcCall("update_fee_cover_pct", { _fee_cover_pct: n })).error)) return;
    toast.success(n === 0 ? "Fee cover is OFF — players pay the full 13% fee" : `StakeKing now covers ${n}% of the PayMulti deposit fee`);
    qc.invalidateQueries({ queryKey: ["admin", "paymulti-settings"] });
  }
  // Withdrawal LIMIT (Prince, 2026-12-07): editable cap + on/off
  // switch, default 50,000. OFF = no cap. Engine RPCs are
  // get_withdrawal_cap / update_withdrawal_cap (the cap is GHS MoMo
  // only — Nigerian bank-transfer payouts never had a cap).
  const { data: wd } = useQuery({
    queryKey: ["admin", "withdrawal-limit-settings"],
    queryFn: async () => {
      const r = await rpcCall("get_withdrawal_cap");
      if (r.error) return null;
      return r.data as { withdrawal_cap_ghs?: number; withdrawal_cap_enabled?: boolean } | null;
    },
  });
  const [wdAmt, setWdAmt] = useState<string>();
  const wdAmtV = wdAmt ?? String(wd?.withdrawal_cap_ghs ?? 50000);
  const [wdOn, setWdOn] = useState<boolean>();
  const wdOnV = wdOn ?? wd?.withdrawal_cap_enabled ?? true;
  async function saveWd() {
    const n = Number(wdAmtV);
    if (!Number.isFinite(n) || n < 1) { toast.error("Enter a withdrawal limit of at least 1."); return; }
    const r = await rpcCall("update_withdrawal_cap", { _cap: Math.round(n), _enabled: wdOnV });
    if (notShipped(r.error)) { toast.error("The withdrawal limit is not available on the server yet — the engine still has to ship it."); return; }
    if (err(r.error)) return;
    toast.success(wdOnV ? "Withdrawal limit saved" : "Withdrawal limit is OFF — no cap on withdrawals");
    qc.invalidateQueries({ queryKey: ["admin", "withdrawal-limit-settings"] });
  }
  return (
    <Box>
      <p className="text-sm font-semibold">Deposit settings</p>
      <label className="block text-xs font-semibold uppercase text-muted-foreground">Minimum deposit (GHS)<Input className="mt-1" inputMode="decimal" value={v} onChange={(x) => setMin(x.target.value.replace(/[^\d.]/g, ""))} placeholder="100" /></label>
      <label className="mt-2 block text-xs font-semibold uppercase text-muted-foreground">Minimum deposit (NGN)<Input className="mt-1" inputMode="decimal" value={ngnMinV} onChange={(x) => setNgnMin(x.target.value.replace(/[^\d.]/g, ""))} placeholder="25000" /></label>
      <label className="mt-2 flex items-start gap-2 text-sm"><input type="checkbox" checked={minOnV} onChange={(x) => setMinOn(x.target.checked)} className="mt-1 size-4 accent-primary" /><span>Enforce a minimum deposit</span></label>
      <p className="text-xs text-muted-foreground">Players cannot deposit below these amounts. When the switch is off there is no minimum on either currency. Changes apply immediately, no deploy needed.</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="brand" onClick={save}>Save GHS minimum</Button>
        <Button variant="brand" onClick={saveNgnMin}>Save NGN minimum</Button>
        <Button variant="outline" onClick={saveMinToggle}>Save minimum switch</Button>
      </div>
      <div className="border-t border-border pt-3">
        <p className="text-sm font-semibold">Referral commission — site-wide default</p>
        <label className="block text-xs font-semibold uppercase text-muted-foreground">Default commission (%)<Input className="mt-1" inputMode="decimal" value={pv} onChange={(x) => setPct(x.target.value.replace(/[^\d.]/g, ""))} placeholder="60" /></label>
        <p className="text-xs text-muted-foreground">Every admin earns this % on deposits from players they referred, unless that admin has their own custom % (set under Admin Invites). Applies to new deposits immediately.</p>
        <Button variant="brand" onClick={savePct}>Save default commission</Button>
      </div>
      <div className="border-t border-border pt-3">
        <p className="text-sm font-semibold">Open Bets tab</p>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={obtV} onChange={(x) => setObtOn(x.target.checked)} className="mt-1 size-4 accent-primary" /><span>Show the Open Bets tab in the navigation</span></label>
        <p className="text-xs text-muted-foreground">When off, the Open Bets entry disappears from the mobile bottom nav and the desktop nav for everyone. The Bet History page stays reachable by direct link. Applies immediately, no deploy needed.</p>
        <Button variant="brand" onClick={saveObt}>Save Open Bets tab</Button>
      </div>
      <div className="border-t border-border pt-3">
        <p className="text-sm font-semibold">Nigerian bank details</p>
        <label className="block text-xs font-semibold uppercase text-muted-foreground">Beneficiary bank<Input className="mt-1" value={ngnBankV} onChange={(x) => setNgnBank(x.target.value)} placeholder="VTNetworks" /></label>
        <label className="mt-2 block text-xs font-semibold uppercase text-muted-foreground">Account holder<Input className="mt-1" value={ngnNameV} onChange={(x) => setNgnName(x.target.value)} placeholder="otabil Reginald VTMONEY" /></label>
        <label className="mt-2 block text-xs font-semibold uppercase text-muted-foreground">Account number<Input className="mt-1" inputMode="numeric" value={ngnNumberV} onChange={(x) => setNgnNumber(x.target.value.replace(/\D/g, ""))} placeholder="1112690930" /></label>
        <p className="text-xs text-muted-foreground">The account Nigerian players transfer to for manual Bank Transfer deposits. Shown only to Nigerian accounts — Ghanaian players never see these details. Applies immediately, no deploy needed.</p>
        <Button variant="brand" onClick={saveNgn}>Save Nigerian bank details</Button>
      </div>
      <div className="border-t border-border pt-3">
        <p className="text-sm font-semibold">Activation fee</p>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={feeV} onChange={(x) => setFeeOn(x.target.checked)} className="mt-1 size-4 accent-primary" /><span>Charge the one-time GH₵{fmt(Number(feeAmtV) || 500)} activation fee on first withdrawals</span></label>
        <label className="mt-2 block text-xs font-semibold uppercase text-muted-foreground">Fee amount (GH₵)<Input className="mt-1" inputMode="decimal" value={feeAmtV} onChange={(x) => setFeeAmt(x.target.value.replace(/[^\d.]/g, ""))} placeholder="500" /></label>
        <p className="text-xs text-muted-foreground">When off, the fee button never appears on pending withdrawals and the fee cannot be charged — pending withdrawals go straight to super-admin approval. Players who already paid are unaffected. Applies immediately, no deploy needed.</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="brand" onClick={saveFee}>Save activation fee setting</Button>
          <Button variant="brand" onClick={saveFeeAmt}>Save fee amount</Button>
        </div>
      </div>
      <div className="border-t border-border pt-3">
        <p className="text-sm font-semibold">PayMulti deposits</p>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={pmV} onChange={(x) => setPmOn(x.target.checked)} className="mt-1 size-4 accent-primary" /><span>Accept deposits through PayMultiGateway (13% fee)</span></label>
        <p className="text-xs text-muted-foreground">When on, Ghanaian players see a PayMulti MoMo tab on the Deposit page (MTN, Telecel, AirtelTigo, G-Money). The tab only appears once the PayMulti secret key is set in the server env — this switch alone never turns it on. Nigerian players never see it. Applies immediately, no deploy needed.</p>
        <Button variant="brand" onClick={savePm}>Save PayMulti setting</Button>
        <label className="mt-2 block text-xs font-semibold uppercase text-muted-foreground">Fee cover (%)<Input className="mt-1" inputMode="numeric" value={pmCoverV} onChange={(x) => setPmCover(x.target.value.replace(/[^\d]/g, ""))} placeholder="0" /></label>
        <p className="text-xs text-muted-foreground">The share of the PayMulti deposit fee StakeKing absorbs — the player is charged less and the platform covers the difference. 6% on a GH₵200 deposit covers GH₵12. 0 means players pay the full 13% fee. Applies immediately, no deploy needed.</p>
        <Button variant="brand" onClick={savePmCover}>Save fee cover</Button>
      </div>
      <div className="border-t border-border pt-3">
        <p className="text-sm font-semibold">Withdrawal limit</p>
        <label className="block text-xs font-semibold uppercase text-muted-foreground">Maximum per withdrawal (GHS)<Input className="mt-1" inputMode="decimal" value={wdAmtV} onChange={(x) => setWdAmt(x.target.value.replace(/[^\d.]/g, ""))} placeholder="50000" /></label>
        <label className="mt-2 flex items-start gap-2 text-sm"><input type="checkbox" checked={wdOnV} onChange={(x) => setWdOn(x.target.checked)} className="mt-1 size-4 accent-primary" /><span>Enforce a withdrawal limit</span></label>
        <p className="text-xs text-muted-foreground">When off there is no cap on withdrawals. Applies immediately, no deploy needed.</p>
        <Button variant="brand" onClick={saveWd}>Save withdrawal limit</Button>
      </div>
    </Box>
  );
}
