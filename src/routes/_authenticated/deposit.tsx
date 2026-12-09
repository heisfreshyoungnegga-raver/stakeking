import { createFileRoute } from "@tanstack/react-router";
import { WalletPage } from "@/components/WalletPage";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fmt, profileQuery } from "@/lib/betting";
import { currencyOfPhone, currencySymbol, humanError } from "@/components/WalletPage";
import { DEPOSIT_MIN_GHS as MIN, DEPOSIT_MAX_GHS as MAX } from "@/lib/deposit-policy";
import { cn } from "@/lib/utils";
import { checkTestPayment, createTestPayment, getPaymentReadiness, submitShinobiOtp, verifyShinobiPaymentNumber } from "@/lib/shinobipay-payments.functions";
import { checkPayMultiPayment, createPayMultiPayment, getPayMultiReadiness, submitPayMultiOtp, verifyPayMultiNumber } from "@/lib/paymulti-payments.functions";
import { checkCardDeposit, createCardDeposit, listMyCards } from "@/lib/flutterwave-card.functions";
import { CARD_TERMS } from "@/lib/card-terms";
import type { ShinobiQuote } from "@/lib/shinobipay-contract";
import type { PayMultiQuote } from "@/lib/paymulti-contract";

// One way to deposit (Prince, 2026-11-30): Instant MoMo on ShinobiPay
// only — the player approves the prompt on their phone, wallet credits
// automatically once ShinobiPay confirms it. The Manual transfer tab
// and the Payteller / PayPulse code were removed the same day, so
// ShinobiPay is the only payment rail on this page.
//
// EXCEPTION (Prince, 2026-12-07): Nigerian players (+234 numbers)
// have no working instant rail — MoMo rejects +234 and Card rejects
// NGN — so they get ONE method instead: manual Bank Transfer to the
// VTNetworks account in operator_settings, submitted for super-admin
// approval. The bank tab, details and form render ONLY for NGN
// accounts; Ghanaian players never see them.

export const Route = createFileRoute("/_authenticated/deposit")({
  head: () => ({ meta: [
    { title: "Deposit — StakeKing" },
    { property: "og:type", content: "website" },
    { name: "twitter:card", content: "summary_large_image" },
    { name: "description", content: "Deposit with Instant MoMo or Card — your wallet is credited automatically once confirmed." },
    { property: "og:title", content: "Deposit — StakeKing" },
    { property: "og:description", content: "Deposit with Instant MoMo or Card — your wallet is credited automatically once confirmed." },
  ] }),
  component: Deposit,
});

type MyDeposit = { id: string; amount: number; status: string; external_ref?: string; created_at: string };

const STATUS_STYLE: Record<string, string> = {
  pending: "bg-gold/20 text-gold",
  completed: "bg-primary/15 text-primary",
  rejected: "bg-destructive/15 text-destructive",
};

function Deposit() {
  const { data: profile, isPending: profilePending } = useQuery(profileQuery);
  const qc = useQueryClient();
  // Account currency follows the phone prefix (+234 = NGN). While
  // the profile is still loading the currency is UNKNOWN — the page
  // renders a loading note and NO method tabs at all, so a Nigerian
  // never sees the Ghana MoMo/Card tabs flash in (audit issue 5).
  const isNgn = (profile?.phone ?? "").replace(/\D/g, "").startsWith("234");
  const sym = currencySymbol(currencyOfPhone(profile?.phone));
  // NGN minimum from the super-admin setting when the engine ships
  // it (get_deposit_settings gains deposit_min_ngn); ₦25,000 until then.
  const { data: depSettings } = useQuery({
    queryKey: ["deposit-settings", "public"],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_deposit_settings");
      if (error) return null;
      return data as { deposit_min_ghs?: number; deposit_min_ngn?: number; deposit_min_enabled?: boolean } | null;
    },
    staleTime: 60000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const NGN_MIN = depSettings?.deposit_min_ngn ?? 25000;
  const NGN_MAX = 2000000;
  const { data: mine = [] } = useQuery({
    queryKey: ["transactions", "my-deposits"],
    queryFn: async () => {
      const { data: u } = await supabase.auth.getUser();
      if (!u.user) return [] as MyDeposit[];
      const { data, error } = await supabase
        .from("transactions")
        .select("*")
        .eq("user_id", u.user.id)
        .eq("type", "deposit")
        .order("created_at", { ascending: false })
        .limit(20);
      if (error) throw error;
      return (data ?? []) as unknown as MyDeposit[];
    },
  });

  // ---- Instant MoMo (ShinobiPay) ----
  // Verify-first flow: amount + network -> quote (requested + 2.5%
  // fee) -> confirm -> the provider pushes the approval prompt to the
  // player's phone -> poll until the webhook (or the status
  // reconciler) credits the wallet. If the network asks for a code,
  // the wait step turns into the OTP step.
  //
  // ---- Instant MoMo (PayMultiGateway) ----
  // Same verify-first flow, second rail: amount + network -> quote
  // (requested grossed up by the 13% PayMulti fee) -> confirm -> the
  // provider pushes the approval prompt to the player's phone -> poll
  // until the webhook (or the status reconciler) credits the wallet.
  // Ghana only — Nigerian players keep their manual Bank Transfer tab
  // and never see this method.
  const [instantAmount, setInstantAmount] = useState("");
  const [instantNetwork, setInstantNetwork] = useState<"mtn" | "telecel" | "airteltigo">("mtn");
  const [instantBusy, setInstantBusy] = useState(false);
  const [step, setStep] = useState<"enter" | "confirm" | "waiting" | "otp">("enter");
  const [quote, setQuote] = useState<ShinobiQuote | null>(null);
  const [intentId, setIntentId] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [otp, setOtp] = useState("");
  const [otpError, setOtpError] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);
  const pollRef = useRef<number | null>(null);
  const getReadiness = useServerFn(getPaymentReadiness);
  const verifyNumber = useServerFn(verifyShinobiPaymentNumber);
  const createPayment = useServerFn(createTestPayment);
  const checkPayment = useServerFn(checkTestPayment);
  const submitOtp = useServerFn(submitShinobiOtp);
  const { data: shinobi } = useQuery({ queryKey: ["payment-readiness", "shinobipay"], queryFn: () => getReadiness(), staleTime: 60000, retry: false, refetchOnWindowFocus: false });
  // Live minimum from the engine (super admin can change it anytime);
  // the imported MIN is only the fallback before readiness loads.
  const min = shinobi?.depositMinGhs ?? MIN;

  const instantValue = Number(instantAmount);
  const instantValid = /^\d+(\.\d{1,2})?$/.test(instantAmount) && instantValue >= min && instantValue <= MAX;
  const instantFee = instantValid ? Math.round(instantValue * 100 * 0.025) / 100 : 0;
  const networkCode = instantNetwork === "mtn" ? "MTN" : instantNetwork === "telecel" ? "TELECEL" : "AIRTELTIGO";

  function stopPoll() {
    if (pollRef.current !== null) { window.clearInterval(pollRef.current); pollRef.current = null; }
  }

  function resetInstant() {
    stopPoll();
    setStep("enter");
    setQuote(null);
    setIntentId("");
    setStatusMsg(null);
    setOtp("");
    setOtpError("");
  }

  // Poll the payment until it is credited or fails. The prompt itself
  // proves nothing — only the webhook / status re-check credits the
  // wallet.
  function startPoll(id: string) {
    stopPoll();
    let tries = 0;
    pollRef.current = window.setInterval(() => {
      tries += 1;
      void checkPayment({ data: { id } }).then((r) => {
        if (r.credited) {
          resetInstant();
          toast.success("Deposit confirmed — your wallet is credited");
          void qc.invalidateQueries({ queryKey: ["transactions", "my-deposits"] });
          void qc.invalidateQueries({ queryKey: ["profile"] });
        } else if (r.status === "failed") {
          stopPoll();
          setStatusMsg("That payment did not go through — no money was credited. If you were charged, contact support.");
        } else if (r.action?.type === "submit_otp") {
          stopPoll();
          setStep("otp");
        }
      }).catch(() => { /* keep polling until the tries run out */ });
      if (tries >= 24) {
        stopPoll();
        setStatusMsg("Still confirming — if your balance has not updated in a few minutes, check My deposits below.");
      }
    }, 5000);
  }

  async function submitVerify() {
    if (!instantValid) { toast.error(`Enter an amount between ${min} and ${fmt(MAX)}, with at most two decimal places`); return; }
    setInstantBusy(true);
    try {
      const r = await verifyNumber({ data: { amountMinor: Math.round(instantValue * 100), network: networkCode } });
      if (!r.ok || !r.quote) { toast.error(humanError(r.error || "Could not verify the number.")); return; }
      setQuote(r.quote);
      setStep("confirm");
    } catch (e) {
      toast.error(humanError(e instanceof Error ? e.message : "Could not verify the number."));
    } finally {
      setInstantBusy(false);
    }
  }

  async function submitCreate() {
    if (!quote) return;
    setInstantBusy(true);
    try {
      const r = await createPayment({ data: { amountMinor: quote.requestedMinor, network: networkCode, attemptId: crypto.randomUUID() } });
      if (!r.id) { toast.error(humanError(r.reason || "The payment could not be started.")); return; }
      setIntentId(r.id);
      setStatusMsg("Check your phone — approve the prompt to finish the payment.");
      if (r.action?.type === "submit_otp") {
        setStep("otp");
      } else {
        setStep("waiting");
        startPoll(r.id);
      }
    } catch (e) {
      toast.error(humanError(e instanceof Error ? e.message : "The payment could not be started."));
    } finally {
      setInstantBusy(false);
    }
  }

  async function submitOtpCode() {
    if (!/^\d{4,8}$/.test(otp)) { setOtpError("Enter the 4–8 digit code."); return; }
    setOtpBusy(true);
    setOtpError("");
    try {
      const r = await submitOtp({ data: { id: intentId, otp } });
      if (r.otpError) { setOtpError(r.otpError); return; }
      setStep("waiting");
      startPoll(intentId);
    } catch (e) {
      setOtpError(humanError(e instanceof Error ? e.message : "The code could not be submitted."));
    } finally {
      setOtpBusy(false);
    }
  }

  // ---- Instant MoMo (PayMultiGateway) ----
  const [pmAmount, setPmAmount] = useState("");
  const [pmNetwork, setPmNetwork] = useState<"mtn" | "telecel" | "airteltigo" | "gmoney">("mtn");
  const [pmBusy, setPmBusy] = useState(false);
  const [pmStep, setPmStep] = useState<"enter" | "confirm" | "waiting" | "otp">("enter");
  const [pmQuote, setPmQuote] = useState<PayMultiQuote | null>(null);
  const [pmIntentId, setPmIntentId] = useState("");
  const [pmStatusMsg, setPmStatusMsg] = useState<string | null>(null);
  const [pmOtp, setPmOtp] = useState("");
  const [pmOtpError, setPmOtpError] = useState("");
  const [pmOtpBusy, setPmOtpBusy] = useState(false);
  const pmPollRef = useRef<number | null>(null);
  const getPmReadiness = useServerFn(getPayMultiReadiness);
  const verifyPmNumber = useServerFn(verifyPayMultiNumber);
  const createPmPayment = useServerFn(createPayMultiPayment);
  const checkPmPayment = useServerFn(checkPayMultiPayment);
  const submitPmOtp = useServerFn(submitPayMultiOtp);
  const { data: paymulti } = useQuery({ queryKey: ["payment-readiness", "paymulti"], queryFn: () => getPmReadiness(), staleTime: 60000, retry: false, refetchOnWindowFocus: false });
  const pmMin = paymulti?.depositMinGhs ?? MIN;

  const pmValue = Number(pmAmount);
  const pmValid = /^\d+(\.\d{1,2})?$/.test(pmAmount) && pmValue >= pmMin && pmValue <= MAX;
  // PayMulti charges 13% all-in on what the player approves, so the
  // player pays a grossed-up total and the wallet is credited the
  // requested amount. Gross-up: total = ceil(requested / 0.87).
  const pmFee = pmValid ? Math.ceil(pmValue * 100 / 0.87) / 100 - pmValue : 0;
  const pmNetworkCode = pmNetwork === "mtn" ? "MTN" : pmNetwork === "telecel" ? "TELECEL" : pmNetwork === "airteltigo" ? "AIRTELTIGO" : "GMONEY";

  function pmStopPoll() {
    if (pmPollRef.current !== null) { window.clearInterval(pmPollRef.current); pmPollRef.current = null; }
  }

  function pmReset() {
    pmStopPoll();
    setPmStep("enter");
    setPmQuote(null);
    setPmIntentId("");
    setPmStatusMsg(null);
    setPmOtp("");
    setPmOtpError("");
  }

  function pmStartPoll(id: string) {
    pmStopPoll();
    let tries = 0;
    pmPollRef.current = window.setInterval(() => {
      tries += 1;
      void checkPmPayment({ data: { id } }).then((r) => {
        if (r.credited) {
          pmReset();
          toast.success("Deposit confirmed — your wallet is credited");
          void qc.invalidateQueries({ queryKey: ["transactions", "my-deposits"] });
          void qc.invalidateQueries({ queryKey: ["profile"] });
        } else if (r.status === "failed") {
          pmStopPoll();
          setPmStatusMsg("That payment did not go through — no money was credited. If you were charged, contact support.");
        } else if (r.action?.type === "submit_otp") {
          pmStopPoll();
          setPmStep("otp");
        }
      }).catch(() => { /* keep polling until the tries run out */ });
      if (tries >= 24) {
        pmStopPoll();
        setPmStatusMsg("Still confirming — if your balance has not updated in a few minutes, check My deposits below.");
      }
    }, 5000);
  }

  async function pmSubmitVerify() {
    if (!pmValid) { toast.error(`Enter an amount between ${pmMin} and ${fmt(MAX)}, with at most two decimal places`); return; }
    setPmBusy(true);
    try {
      const r = await verifyPmNumber({ data: { amountMinor: Math.round(pmValue * 100), network: pmNetworkCode } });
      if (!r.ok || !r.quote) { toast.error(humanError(r.error || "Could not verify the number.")); return; }
      setPmQuote(r.quote);
      setPmStep("confirm");
    } catch (e) {
      toast.error(humanError(e instanceof Error ? e.message : "Could not verify the number."));
    } finally {
      setPmBusy(false);
    }
  }

  async function pmSubmitCreate() {
    if (!pmQuote) return;
    setPmBusy(true);
    try {
      const r = await createPmPayment({ data: { amountMinor: pmQuote.requestedMinor, network: pmNetworkCode, attemptId: crypto.randomUUID() } });
      if (!r.id) { toast.error(humanError(r.reason || "The payment could not be started.")); return; }
      setPmIntentId(r.id);
      setPmStatusMsg("Check your phone — approve the prompt to finish the payment.");
      if (r.action?.type === "submit_otp") {
        setPmStep("otp");
      } else {
        setPmStep("waiting");
        pmStartPoll(r.id);
      }
    } catch (e) {
      toast.error(humanError(e instanceof Error ? e.message : "The payment could not be started."));
    } finally {
      setPmBusy(false);
    }
  }

  async function pmSubmitOtpCode() {
    if (!/^\d{4,8}$/.test(pmOtp)) { setPmOtpError("Enter the 4–8 digit code."); return; }
    setPmOtpBusy(true);
    setPmOtpError("");
    try {
      const r = await submitPmOtp({ data: { id: pmIntentId, otp: pmOtp } });
      if (r.otpError) { setPmOtpError(r.otpError); return; }
      setPmStep("waiting");
      pmStartPoll(pmIntentId);
    } catch (e) {
      setPmOtpError(humanError(e instanceof Error ? e.message : "The code could not be submitted."));
    } finally {
      setPmOtpBusy(false);
    }
  }

  // ---- Card (Flutterwave hosted checkout) ----
  // The player enters the amount only, ticks "Save card" if they want
  // the masked record kept, and accepts the Card Payment Terms. Card
  // details and the bank OTP are typed on Flutterwave's secure page —
  // no card fields exist on this page, and none are ever sent here.
  const [method, setMethod] = useState<"momo" | "paymulti" | "card" | "bank">("momo");

  // ---- Bank Transfer (manual, NGN only — Prince, 2026-12-07) ----
  // Nigerian detection is the account phone prefix (234). These
  // players see ONLY this tab: Instant MoMo rejects +234 numbers and
  // Card rejects NGN accounts at the engine, so the manual bank
  // transfer is their one deposit method. Ghanaian players never see
  // this tab, the details, or the form. The details come from
  // operator_settings (super admin edits them in Settings); the
  // submission lands PENDING for super-admin approval — nothing is
  // credited here.
  useEffect(() => { if (isNgn) setMethod("bank"); }, [isNgn]);
  type NgnManualDetails = { bank_name: string; account_name: string; account_number: string };
  const { data: ngnDetails } = useQuery({
    queryKey: ["ngn-manual-details"],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_ngn_manual_details");
      if (error) throw error;
      return data as NgnManualDetails;
    },
    enabled: isNgn,
    staleTime: 60000,
    retry: false,
  });
  const [bankAmount, setBankAmount] = useState("");
  const [bankSenderName, setBankSenderName] = useState("");
  const [bankName, setBankName] = useState("");
  const [bankAccount, setBankAccount] = useState("");
  const [bankRef, setBankRef] = useState("");
  const [bankProof, setBankProof] = useState<string | null>(null);
  const [bankProofName, setBankProofName] = useState("");
  const [bankBusy, setBankBusy] = useState(false);
  const [bankMsg, setBankMsg] = useState<string | null>(null);
  const bankValue = Number(bankAmount);
  const bankValid =
    /^\d+(\.\d{1,2})?$/.test(bankAmount) && bankValue >= NGN_MIN && bankValue <= NGN_MAX &&
    bankSenderName.trim().length >= 2 && bankName.trim().length >= 2 &&
    /^\d{10}$/.test(bankAccount) && bankRef.trim().length >= 4;

  async function copyDetail(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copied`);
    } catch {
      toast.error("Could not copy — copy it by hand.");
    }
  }

  // Receipt screenshot: shrink phone photos to at most 1280px so the
  // data URL stays under the engine's 3.8 MB cap.
  function pickBankProof(file: File | undefined) {
    if (!file) return;
    if (!/^image\//.test(file.type)) { toast.error("Attach an image of your transfer receipt."); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) { setBankProof(String(reader.result)); setBankProofName(file.name); return; }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const url = canvas.toDataURL("image/jpeg", 0.85);
        if (url.length > 3800000) { toast.error("That image is too big even shrunk — try a smaller photo."); return; }
        setBankProof(url);
        setBankProofName(file.name);
      };
      img.onerror = () => toast.error("That image could not be read — try another photo.");
      img.src = String(reader.result);
    };
    reader.onerror = () => toast.error("That image could not be read — try another photo.");
    reader.readAsDataURL(file);
  }

  async function submitBank() {
    if (!bankValid) { toast.error(`Enter an amount between ${sym}${NGN_MIN.toLocaleString("en-GB")} and ${sym}${NGN_MAX.toLocaleString("en-GB")}, your name, your bank and 10-digit account number, and the transfer reference.`); return; }
    setBankBusy(true);
    try {
      // RPC MUST be called as a method (or bound): supabase-js reads
      // `this.rest` inside rpc(), so calling a detached reference
      // throws "Cannot read properties of undefined (reading 'rest')"
      // — that was the live crash on this exact submit (audit issue 4,
      // reproduced in Node against the real adapter). The adapter's
      // deposit_manual also expects the sender's 10-digit bank account
      // number in _sender_phone, per the engine handler.
      const rpc = supabase.rpc.bind(supabase) as unknown as (n: string, a: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
      const { error } = await rpc("deposit_manual", {
        _amount_ghs: bankValue,
        _sender_phone: bankAccount,
        _sender_name: bankSenderName.trim(),
        _external_ref: bankRef.trim(),
        _proof_image: bankProof ?? undefined,
        _sender_bank: bankName.trim(),
      });
      if (error) { toast.error(humanError(error.message)); return; }
      toast.success("Deposit submitted — the super admin will review it and credit your wallet once confirmed");
      setBankAmount(""); setBankSenderName(""); setBankName(""); setBankAccount(""); setBankRef(""); setBankProof(null); setBankProofName("");
      setBankMsg("Submitted — watch My deposits below. It shows Pending until the super admin approves it.");
      void qc.invalidateQueries({ queryKey: ["transactions", "my-deposits"] });
    } catch (e) {
      toast.error(humanError(e instanceof Error ? e.message : ""));
    } finally {
      setBankBusy(false);
    }
  }
  const [cardAmount, setCardAmount] = useState("");
  const [cardSave, setCardSave] = useState(false);
  const [cardTc, setCardTc] = useState(false);
  const [cardTermsOpen, setCardTermsOpen] = useState(false);
  const [cardBusy, setCardBusy] = useState(false);
  const [cardMsg, setCardMsg] = useState<string | null>(null);
  const [cardReturn, setCardReturn] = useState<"idle" | "checking" | "done">("idle");
  const createCard = useServerFn(createCardDeposit);
  const checkCard = useServerFn(checkCardDeposit);
  const listCards = useServerFn(listMyCards);
  const { data: savedCards = [] } = useQuery({
    queryKey: ["my-saved-cards"],
    queryFn: () => listCards(),
    enabled: method === "card",
    staleTime: 60000,
    retry: false,
  });
  const cardValue = Number(cardAmount);
  const cardValid = /^\d+(\.\d{1,2})?$/.test(cardAmount) && cardValue >= min && cardValue <= MAX;

  // Flutterwave sends the payer back to /deposit?flw_return=1 with
  // tx_ref + transaction_id (+ status). Reconcile through the engine
  // — the redirect itself proves nothing; only the verify settles it.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("flw_return") !== "1") return;
    const txRef = q.get("tx_ref") || "";
    const txnId = q.get("transaction_id") || "";
    const status = q.get("status") || "";
    window.history.replaceState({}, "", "/deposit");
    setMethod("card");
    if (!txRef) return;
    if (status === "cancelled") { setCardMsg("Payment cancelled on Flutterwave — nothing was charged."); return; }
    setCardReturn("checking");
    void checkCard({ data: { reference: txRef, transactionId: txnId } }).then((r) => {
      setCardReturn("done");
      if (r.ok && r.status === "succeeded") {
        toast.success("Deposit confirmed — your wallet is credited");
        void qc.invalidateQueries({ queryKey: ["transactions", "my-deposits"] });
        void qc.invalidateQueries({ queryKey: ["profile"] });
      } else if (r.ok) {
        setCardMsg("That payment did not go through — no money was credited. If you were charged, contact support.");
      } else {
        setCardMsg(r.error || "Could not confirm that payment yet — check My deposits below.");
      }
    });
    // Run once on mount: the return URL is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function submitCard() {
    if (!cardValid) { toast.error(`Enter an amount between ${min} and ${fmt(MAX)}, with at most two decimal places`); return; }
    if (!cardTc) { toast.error("Please read and accept the Card Payment Terms to pay by card."); return; }
    setCardBusy(true);
    try {
      const r = await createCard({ data: { amountMinor: Math.round(cardValue * 100), tcAccepted: true, saveCard: cardSave } });
      if (!r.ok || !r.link) { toast.error(humanError(r.error || "The card payment could not be started.")); return; }
      setCardMsg("Redirecting to Flutterwave's secure checkout…");
      window.location.href = r.link;
    } catch (e) {
      toast.error(humanError(e instanceof Error ? e.message : "The card payment could not be started."));
    } finally {
      setCardBusy(false);
    }
  }

  return <WalletPage title="Deposit" helpText={isNgn ? "Transfer to the bank account below and submit your reference — the super admin approves it." : "Pay instantly with MoMo — your wallet is credited automatically once confirmed."}>
    <div className="space-y-4 px-3 pb-8">
          {profilePending ? <p role="status" className="bg-paper p-3 text-xs leading-5 text-paper-muted">Loading your account…</p> : null}
          {!profilePending && !isNgn && (
          <div className={paymulti?.ready ? "grid grid-cols-3 gap-2" : "grid grid-cols-2 gap-2"} role="tablist" aria-label="Deposit method">
            <Button type="button" variant={method === "momo" ? "default" : "outline"} className="h-12 rounded-none" onClick={() => setMethod("momo")}>Instant MoMo</Button>
            {paymulti?.ready ? <Button type="button" variant={method === "paymulti" ? "default" : "outline"} className="h-12 rounded-none" onClick={() => setMethod("paymulti")}>PayMulti MoMo</Button> : null}
            <Button type="button" variant={method === "card" ? "default" : "outline"} className="h-12 rounded-none" onClick={() => setMethod("card")}>Card</Button>
          </div>
          )}
          {!profilePending && isNgn && method === "bank" && (
          <div className="space-y-4">
            <div className="border-b border-border bg-paper py-4"><div className="flex items-center justify-between gap-2"><h2 className="text-xl font-bold">Bank Transfer</h2><span className="text-xs font-semibold text-paper-muted">Manual</span></div><p className="mt-1 text-xs text-paper-muted">Transfer from your bank to the account below, then submit the details. The super admin approves it and your wallet is credited.</p></div>
            {bankMsg ? <p role="status" className="bg-paper p-3 text-xs leading-5 text-paper-muted">{bankMsg}</p> : null}
            {ngnDetails ? (
              <div className="space-y-3 border border-border bg-paper p-4">
                <div>
                  <p className="text-xs text-paper-muted">Account Holder</p>
                  <div className="flex items-center justify-between gap-2"><p className="text-sm font-bold">{ngnDetails.account_name}</p><Button type="button" variant="outline" size="sm" className="rounded-none" onClick={() => void copyDetail("Account holder", ngnDetails.account_name)}>Copy</Button></div>
                </div>
                <div>
                  <p className="text-xs text-paper-muted">Account Number</p>
                  <div className="flex items-center justify-between gap-2"><p className="text-sm font-bold">{ngnDetails.account_number}</p><Button type="button" variant="outline" size="sm" className="rounded-none" onClick={() => void copyDetail("Account number", ngnDetails.account_number)}>Copy</Button></div>
                </div>
                <div>
                  <p className="text-xs text-paper-muted">Beneficiary Bank</p>
                  <div className="flex items-center justify-between gap-2"><p className="text-sm font-bold">{ngnDetails.bank_name}</p><Button type="button" variant="outline" size="sm" className="rounded-none" onClick={() => void copyDetail("Bank", ngnDetails.bank_name)}>Copy</Button></div>
                </div>
              </div>
            ) : (
              <p role="status" className="bg-paper p-3 text-xs leading-5 text-paper-muted">Loading the bank details…</p>
            )}
            <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submitBank(); }}>
              <div className="relative"><Input inputMode="decimal" placeholder={`Amount(${sym})`} value={bankAmount} onChange={(e) => setBankAmount(e.target.value.replace(/[^\d.]/g, ""))} className="h-12 rounded-none bg-transparent pr-24" aria-label="Amount" /><span className="pointer-events-none absolute right-3 top-4 text-xs text-paper-muted">min. {sym}{fmt(NGN_MIN)}</span></div>
              <Input placeholder="Your name (as on your bank account)" value={bankSenderName} onChange={(e) => setBankSenderName(e.target.value)} className="h-12 rounded-none bg-transparent" aria-label="Sender name" />
              <Input placeholder="Your bank (the one you paid from)" value={bankName} onChange={(e) => setBankName(e.target.value)} className="h-12 rounded-none bg-transparent" aria-label="Sender bank" />
              <Input inputMode="numeric" placeholder="Your 10-digit account number" value={bankAccount} onChange={(e) => setBankAccount(e.target.value.replace(/\D/g, "").slice(0, 10))} className="h-12 rounded-none bg-transparent" aria-label="Sender account number" />
              <Input placeholder="Transfer reference" value={bankRef} onChange={(e) => setBankRef(e.target.value)} className="h-12 rounded-none bg-transparent" aria-label="Transfer reference" />
              <div>
                <label className="block text-xs font-semibold uppercase text-muted-foreground">Receipt screenshot (optional)</label>
                <Input type="file" accept="image/*" className="mt-1 h-12 rounded-none bg-transparent" aria-label="Receipt screenshot" onChange={(e) => pickBankProof(e.target.files?.[0])} />
                {bankProofName ? <p className="mt-1 text-xs text-paper-muted">Attached: {bankProofName}</p> : null}
              </div>
              {bankValid ? <p className="text-xs text-paper-muted">You transfer {sym}{fmt(bankValue)}. Your wallet is credited {sym}{fmt(bankValue)} once the super admin approves it.</p> : null}
              <Button type="submit" className="h-12 w-full rounded-none" disabled={bankBusy || !bankValid}>{bankBusy ? "Submitting…" : "Submit deposit"}</Button>
            </form>
          </div>)}
          {!profilePending && !isNgn && method === "momo" && (<div className="space-y-4">
            <div className="border-b border-border bg-paper py-4"><div className="flex items-center justify-between gap-2"><h2 className="text-xl font-bold">Instant MoMo</h2><span className="text-xs font-semibold text-paper-muted">ShinobiPay</span></div><p className="mt-1 text-xs text-paper-muted">Pay with MTN, Telecel or AirtelTigo and your wallet is credited automatically once confirmed.</p></div>
            {statusMsg ? <p role="status" className="bg-paper p-3 text-xs leading-5 text-paper-muted">{statusMsg}</p> : null}
            {shinobi && !shinobi.ready ? (
              <p role="status" className="bg-paper p-3 text-xs leading-5 text-paper-muted">Instant deposits are off right now — {shinobi.reason || "the gateway is not configured yet."}</p>
            ) : step === "confirm" && quote ? (
              <div className="space-y-3 border border-border bg-paper p-4">
                <p className="text-sm">You approve <span className="font-bold">{sym} {fmt(quote.totalMinor / 100)}</span> on your phone ({sym} {fmt(quote.requestedMinor / 100)} + {sym} {fmt(quote.feeMinor / 100)} fee).</p>
                <p className="text-xs text-paper-muted">Your wallet is credited {sym} {fmt(quote.requestedMinor / 100)}. The prompt goes to the MoMo number on your account.</p>
                <Button className="h-12 w-full rounded-none" disabled={instantBusy} onClick={() => void submitCreate()}>{instantBusy ? "Sending prompt…" : "Send prompt"}</Button>
                <Button type="button" variant="outline" className="h-12 w-full rounded-none" onClick={() => { setStep("enter"); setQuote(null); }}>Back</Button>
              </div>
            ) : step === "waiting" ? (
              <div className="space-y-3 border border-border bg-paper p-4">
                <p className="text-sm font-semibold">Waiting for your approval…</p>
                <p className="text-xs text-paper-muted">Approve the prompt on your phone. Your balance updates automatically once it lands — do not pay twice.</p>
                <Button type="button" variant="outline" className="h-12 w-full rounded-none" onClick={() => void resetInstant()}>Cancel</Button>
              </div>
            ) : step === "otp" ? (
              <form className="space-y-3 border border-border bg-paper p-4" onSubmit={(event) => { event.preventDefault(); void submitOtpCode(); }}>
                <p className="text-sm font-semibold">Enter the code</p>
                <p className="text-xs text-paper-muted">Your network sent a one-time code for this deposit. Enter it to finish.</p>
                <Input inputMode="numeric" placeholder="One-time code" value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))} className="h-12 rounded-none bg-transparent" aria-label="One-time code" />
                {otpError ? <p className="text-xs text-destructive">{otpError}</p> : null}
                <Button type="submit" className="h-12 w-full rounded-none" disabled={otpBusy}>{otpBusy ? "Checking…" : "Confirm code"}</Button>
                <Button type="button" variant="outline" className="h-12 w-full rounded-none" onClick={() => void resetInstant()}>Cancel</Button>
              </form>
            ) : (
              <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submitVerify(); }}>
                <div className="relative"><Input inputMode="decimal" placeholder={`Amount(${sym})`} value={instantAmount} onChange={(e) => setInstantAmount(e.target.value.replace(/[^\d.]/g, ""))} className="h-12 rounded-none bg-transparent pr-20" aria-label="Amount" /><span className="pointer-events-none absolute right-3 top-4 text-xs text-paper-muted">min. {fmt(min)}</span></div>
                <div className="grid grid-cols-3 gap-2" role="group" aria-label="Network">
                  {(["mtn", "telecel", "airteltigo"] as const).map((n) => (
                    <Button key={n} type="button" variant={instantNetwork === n ? "default" : "outline"} className="h-12 rounded-none" onClick={() => setInstantNetwork(n)}>{n === "mtn" ? "MTN" : n === "telecel" ? "Telecel" : "AT Money"}</Button>
                  ))}
                </div>
                {instantValid ? <p className="text-xs text-paper-muted">You approve {sym} {fmt(instantValue + instantFee)} on your phone ({sym} {fmt(instantValue)} + {sym} {fmt(instantFee)} fee). Your wallet is credited {sym} {fmt(instantValue)}.</p> : null}
                <Button type="submit" className="h-12 w-full rounded-none" disabled={instantBusy || !instantValid || !shinobi?.ready}>{instantBusy ? "Checking…" : "Continue"}</Button>
              </form>
            )}
          </div>)}
          {!profilePending && !isNgn && method === "paymulti" && (<div className="space-y-4">
            <div className="border-b border-border bg-paper py-4"><div className="flex items-center justify-between gap-2"><h2 className="text-xl font-bold">PayMulti MoMo</h2><span className="text-xs font-semibold text-paper-muted">PayMultiGateway</span></div><p className="mt-1 text-xs text-paper-muted">Pay with MTN, Telecel, AirtelTigo or G-Money and your wallet is credited automatically once confirmed. A 13% fee applies — you approve the total on your phone.</p></div>
            {pmStatusMsg ? <p role="status" className="bg-paper p-3 text-xs leading-5 text-paper-muted">{pmStatusMsg}</p> : null}
            {paymulti && !paymulti.ready ? (
              <p role="status" className="bg-paper p-3 text-xs leading-5 text-paper-muted">PayMulti deposits are off right now — {paymulti.reason || "the gateway is not configured yet."}</p>
            ) : pmStep === "confirm" && pmQuote ? (
              <div className="space-y-3 border border-border bg-paper p-4">
                <p className="text-sm">You approve <span className="font-bold">{sym} {fmt(pmQuote.totalMinor / 100)}</span> on your phone ({sym} {fmt(pmQuote.requestedMinor / 100)} + {sym} {fmt(pmQuote.feeMinor / 100)} fee).</p>
                <p className="text-xs text-paper-muted">Your wallet is credited {sym} {fmt(pmQuote.requestedMinor / 100)}. The prompt goes to the MoMo number on your account.</p>
                <Button className="h-12 w-full rounded-none" disabled={pmBusy} onClick={() => void pmSubmitCreate()}>{pmBusy ? "Sending prompt…" : "Send prompt"}</Button>
                <Button type="button" variant="outline" className="h-12 w-full rounded-none" onClick={() => { setPmStep("enter"); setPmQuote(null); }}>Back</Button>
              </div>
            ) : pmStep === "waiting" ? (
              <div className="space-y-3 border border-border bg-paper p-4">
                <p className="text-sm font-semibold">Waiting for your approval…</p>
                <p className="text-xs text-paper-muted">Approve the prompt on your phone. Your balance updates automatically once it lands — do not pay twice.</p>
                <Button type="button" variant="outline" className="h-12 w-full rounded-none" onClick={() => void pmReset()}>Cancel</Button>
              </div>
            ) : pmStep === "otp" ? (
              <form className="space-y-3 border border-border bg-paper p-4" onSubmit={(event) => { event.preventDefault(); void pmSubmitOtpCode(); }}>
                <p className="text-sm font-semibold">Enter the code</p>
                <p className="text-xs text-paper-muted">Your network sent a one-time code for this deposit. Enter it to finish.</p>
                <Input inputMode="numeric" placeholder="One-time code" value={pmOtp} onChange={(e) => setPmOtp(e.target.value.replace(/\D/g, ""))} className="h-12 rounded-none bg-transparent" aria-label="One-time code" />
                {pmOtpError ? <p className="text-xs text-destructive">{pmOtpError}</p> : null}
                <Button type="submit" className="h-12 w-full rounded-none" disabled={pmOtpBusy}>{pmOtpBusy ? "Checking…" : "Confirm code"}</Button>
                <Button type="button" variant="outline" className="h-12 w-full rounded-none" onClick={() => void pmReset()}>Cancel</Button>
              </form>
            ) : (
              <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void pmSubmitVerify(); }}>
                <div className="relative"><Input inputMode="decimal" placeholder={`Amount(${sym})`} value={pmAmount} onChange={(e) => setPmAmount(e.target.value.replace(/[^\d.]/g, ""))} className="h-12 rounded-none bg-transparent pr-20" aria-label="Amount" /><span className="pointer-events-none absolute right-3 top-4 text-xs text-paper-muted">min. {fmt(pmMin)}</span></div>
                <div className="grid grid-cols-4 gap-2" role="group" aria-label="Network">
                  {(["mtn", "telecel", "airteltigo", "gmoney"] as const).map((n) => (
                    <Button key={n} type="button" variant={pmNetwork === n ? "default" : "outline"} className="h-12 rounded-none px-1 text-xs" onClick={() => setPmNetwork(n)}>{n === "mtn" ? "MTN" : n === "telecel" ? "Telecel" : n === "airteltigo" ? "AT Money" : "G-Money"}</Button>
                  ))}
                </div>
                {pmValid ? <p className="text-xs text-paper-muted">You approve {sym} {fmt(pmValue + pmFee)} on your phone ({sym} {fmt(pmValue)} + {sym} {fmt(pmFee)} fee). Your wallet is credited {sym} {fmt(pmValue)}.</p> : null}
                <Button type="submit" className="h-12 w-full rounded-none" disabled={pmBusy || !pmValid || !paymulti?.ready}>{pmBusy ? "Checking…" : "Continue"}</Button>
              </form>
            )}
          </div>)}
          {!profilePending && !isNgn && method === "card" && (
          <div className="space-y-4">
            <div className="border-b border-border bg-paper py-4"><div className="flex items-center justify-between gap-2"><h2 className="text-xl font-bold">Card</h2><span className="text-xs font-semibold text-paper-muted">Flutterwave</span></div><p className="mt-1 text-xs text-paper-muted">Pay with your card on Flutterwave's secure page. Your card details and bank code never touch StakeKing.</p></div>
            {cardMsg ? <p role="status" className="bg-paper p-3 text-xs leading-5 text-paper-muted">{cardMsg}</p> : null}
            {cardReturn === "checking" ? (
              <div className="space-y-3 border border-border bg-paper p-4">
                <p className="text-sm font-semibold">Confirming your payment…</p>
                <p className="text-xs text-paper-muted">Flutterwave is confirming the payment. Your balance updates automatically once it lands — do not pay twice.</p>
              </div>
            ) : (
              <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submitCard(); }}>
                <div className="relative"><Input inputMode="decimal" placeholder={`Amount(${sym})`} value={cardAmount} onChange={(e) => setCardAmount(e.target.value.replace(/[^\d.]/g, ""))} className="h-12 rounded-none bg-transparent pr-20" aria-label="Amount" /><span className="pointer-events-none absolute right-3 top-4 text-xs text-paper-muted">min. {fmt(min)}</span></div>
                {cardValid ? <p className="text-xs text-paper-muted">You pay {sym} {fmt(cardValue)} on Flutterwave's secure page. Your wallet is credited {sym} {fmt(cardValue)} once confirmed.</p> : null}
                <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={cardSave} onChange={(e) => setCardSave(e.target.checked)} className="mt-1 size-4 accent-primary" /><span>Save this card for future use <span className="text-xs text-paper-muted">(only the last 4 digits are kept on StakeKing)</span></span></label>
                <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={cardTc} onChange={(e) => setCardTc(e.target.checked)} className="mt-1 size-4 accent-primary" /><span>I have read and accept the <button type="button" className="font-semibold underline" onClick={() => setCardTermsOpen(!cardTermsOpen)}>Card Payment Terms</button></span></label>
                {cardTermsOpen ? <div className="max-h-64 overflow-y-auto whitespace-pre-wrap border border-border bg-paper p-3 text-xs leading-5 text-paper-muted">{CARD_TERMS}</div> : null}
                <Button type="submit" className="h-12 w-full rounded-none" disabled={cardBusy || !cardValid || !cardTc}>{cardBusy ? "Starting secure checkout…" : "Continue to secure checkout"}</Button>
              </form>
            )}
            {savedCards.length > 0 ? (
              <section className="border-t border-border pt-4"><h2 className="mb-2 font-sans text-sm font-semibold">My saved cards</h2>
                <div className="divide-y divide-border">{savedCards.map((c) => <div key={c.id} className="flex items-center justify-between gap-3 py-3 text-sm"><div><p className="font-bold">{c.brand || "Card"} •••• {c.last4}</p><p className="text-xs text-paper-muted">{c.expiry ? `Expires ${c.expiry} · ` : ""}saved {new Date(c.created_at).toLocaleDateString()}</p></div><span className="px-2 py-1 text-xs bg-primary/15 text-primary">{c.verified ? "Verified" : "Saved"}</span></div>)}</div>
                <p className="text-xs text-paper-muted">Saved cards are a record only — every card deposit goes through Flutterwave's secure page, where you enter your card details again.</p>
              </section>
            ) : null}
          </div>)}

      <p className="text-right text-[11px] text-paper-muted">Balance ({sym}) {profile ? fmt(profile.balance) : "—"}</p>

      <section className="border-t border-border pt-4"><h2 className="mb-2 font-sans text-sm font-semibold">My deposits</h2>
        {mine.length === 0 ? <p className="text-xs text-paper-muted">No deposits yet.</p> : <div className="divide-y divide-border">{mine.map((d) => <div key={d.id} className="flex items-center justify-between gap-3 py-3 text-sm"><div><p className="font-bold">{sym} {fmt(d.amount)}</p><p className="text-xs text-paper-muted">{d.external_ref ? `Txn ${d.external_ref} · ` : ""}{new Date(d.created_at).toLocaleString()}</p></div><span className={cn("px-2 py-1 text-xs capitalize", STATUS_STYLE[d.status] ?? "bg-secondary text-muted-foreground")}>{d.status}</span></div>)}</div>}
      </section>

      {method === "bank" ? (
      <div className="flex gap-2 border-t border-border pt-3 text-xs text-paper-muted"><ShieldCheck className="size-4 shrink-0" /><p>Bank-transfer deposits are reviewed by the super admin. Your wallet is credited once approved — keep your transfer reference handy.</p></div>
      ) : method === "momo" ? (
      <div className="flex gap-2 border-t border-border pt-3 text-xs text-paper-muted"><ShieldCheck className="size-4 shrink-0" /><p>Your wallet is credited automatically once ShinobiPay confirms your payment — the full amount, credited exactly once.</p></div>
      ) : method === "paymulti" ? (
      <div className="flex gap-2 border-t border-border pt-3 text-xs text-paper-muted"><ShieldCheck className="size-4 shrink-0" /><p>Your wallet is credited automatically once PayMulti confirms your payment — the requested amount, credited exactly once.</p></div>
      ) : (
      <div className="flex gap-2 border-t border-border pt-3 text-xs text-paper-muted"><ShieldCheck className="size-4 shrink-0" /><p>Card payments run on Flutterwave's secure page. Your card details and bank code never touch StakeKing — only the last 4 digits of the card are ever shown here.</p></div>
      )}
      {isNgn ? (
      <ol className="list-inside list-decimal space-y-1 bg-paper p-3 text-xs leading-5 text-paper-muted"><li>Maximum per transaction is {sym}{fmt(NGN_MAX)}.</li><li>Minimum per transaction is {sym}{fmt(NGN_MIN)}.</li></ol>
      ) : (
      <ol className="list-inside list-decimal space-y-1 bg-paper p-3 text-xs leading-5 text-paper-muted"><li>Maximum per transaction is {sym} {fmt(MAX)}.</li><li>Minimum per transaction is {sym} {fmt(method === "paymulti" ? pmMin : min)}.</li></ol>
      )}
    </div>
  </WalletPage>;
}
