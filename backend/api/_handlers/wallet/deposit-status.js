const { sql, send, guard, requireAuth, ensurePaymentTables, shinobiConfig, shinobiFetch, mapIntentStatus, settleAttempt, settleActivationFee, paytellerConfig, settlePaytellerAttempt, paymultiConfig, paymultiFetch, mapPayMultiStatus, settlePayMultiAttempt } = require('../../_lib');

// Status for one of the signed-in customer's own MoMo deposit attempts.
// PayPulse documents no status or verify endpoint, so for PayPulse
// attempts this handler reports the attempt row the signed webhook
// maintains. ShinobiPay DOES have a status endpoint, so for ShinobiPay
// attempts still awaiting/processing this handler re-verifies live and
// settles on the spot when the payment has succeeded — the player's
// waiting screen heals itself within one poll.
// Payteller DOES document a verify endpoint, so for Payteller attempts
// still awaiting/processing this handler re-verifies live and settles
// on the spot when the payment has succeeded — the player returning
// from checkout does not have to wait for the webhook to arrive.
module.exports = guard(async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  // Reference arrives in the query on the REST route and in the body
  // when the adapter RPC invokes this handler in-process (the RPC
  // passes { reference } as the body). Reading only the query made
  // every RPC poll 400 reference_required, so the re-verify
  // reconcilers below never ran and only the webhook could credit.
  const reference = String((req.query && req.query.reference) || (req.body && req.body.reference) || '');
  if (!reference) return send(res, 400, { error: 'reference_required' });
  await ensurePaymentTables();
  const rows = await sql(
    `select id, user_id, reference, intent_id, amount_ghs, amount_minor, charged_minor, fee_cover_minor, network, status, provider, purpose from payment_attempts where reference = $1 and user_id = $2`,
    [reference, auth.uid]
  );
  if (!rows.length) return send(res, 404, { error: 'attempt_not_found' });
  const a = rows[0];
  // Fee intents (purpose='fee', reference 'fee_…') settle into
  // activation_fees only — never a wallet credit, never a deposit
  // ledger row, never referral commission.
  const isFee = a.purpose === 'fee' || String(a.reference || '').startsWith('fee_');
  if (a.provider === 'payteller' && ['created', 'awaiting', 'processing', 'unknown'].includes(String(a.status)) && a.intent_id && paytellerConfig().apiKey) {
    try {
      const result = await settlePaytellerAttempt(a);
      if (result === 'credited' || result === 'already') {
        const fresh = await sql(`select status from payment_attempts where id = $1`, [a.id]);
        if (fresh.length) a.status = fresh[0].status;
      }
    } catch (e) { /* provider outage: fall through with the stored row */ }
  }
  // ShinobiPay reconciler (Prince, 2026-11-29 — restored with the
  // ShinobiPay rail): while a ShinobiPay attempt is open, each poll
  // asks ShinobiPay for the intent's live state and settles on the
  // spot when it succeeded, through the same shared settleAttempt the
  // webhook uses — so a lost webhook can never strand a paid deposit.
  // The provider's next action rides along, so a network asking for a
  // one-time code surfaces as submit_otp instead of a dead wait.
  let nextAction = null;
  // PayMulti reconciler (Prince, 2026-12-09): while a PayMulti
  // attempt is open, each poll asks PayMulti for the payment's live
  // state and settles on the spot when it succeeded, through the
  // same shared settlePayMultiAttempt the webhook uses — so a lost
  // webhook can never strand a paid deposit. A late confirmation
  // (failed -> succeeded) still settles here, because the settler
  // re-verifies live and its flip only blocks 'succeeded'. The
  // provider's next action rides along, so a network asking for a
  // one-time code surfaces as submit_otp instead of a dead wait.
  if (a.provider === 'paymulti' && ['created', 'awaiting', 'processing', 'unknown'].includes(String(a.status)) && a.intent_id && paymultiConfig().secretKey) {
    try {
      const got = await paymultiFetch(`/payments/${encodeURIComponent(a.intent_id)}`);
      if (got.status === 200 && got.data && got.data.status) {
        if (got.data.next_action) nextAction = got.data.next_action;
        const ns = mapPayMultiStatus(got.data.status);
        if (ns === 'succeeded') {
          const result = await settlePayMultiAttempt(a);
          if (result === 'credited' || result === 'already') {
            const fresh = await sql(`select status from payment_attempts where id = $1`, [a.id]);
            if (fresh.length) a.status = fresh[0].status;
          }
        } else if (['failed', 'processing', 'awaiting'].includes(ns) && ns !== a.status) {
          await sql(`update payment_attempts set status = $2 where reference = $1 and status not in ('succeeded', 'failed')`, [reference, ns]);
          a.status = ns;
        }
      }
    } catch (e) { /* poll is best-effort; the webhook remains a signal */ }
  }
  if (a.provider !== 'paypulse' && a.provider !== 'payteller' && a.provider !== 'paymulti' && ['created', 'awaiting', 'processing', 'unknown'].includes(String(a.status)) && a.intent_id && shinobiConfig().secretKey) {
    try {
      const got = await shinobiFetch(`/payment_intents/${encodeURIComponent(a.intent_id)}`);
      if (got.status === 200 && got.data && got.data.status) {
        if (got.data.next_action) nextAction = got.data.next_action;
        const ns = mapIntentStatus(got.data.status);
        if (ns === 'succeeded') {
          // Fee intents take the fee settler (activation_fees row
          // only); deposits take the wallet settler.
          const result = isFee ? await settleActivationFee(a) : await settleAttempt(a);
          if (result === 'credited' || result === 'already') {
            const fresh = await sql(`select status from payment_attempts where id = $1`, [a.id]);
            if (fresh.length) a.status = fresh[0].status;
          }
        } else if (['failed', 'processing', 'awaiting'].includes(ns) && ns !== a.status) {
          await sql(`update payment_attempts set status = $2 where reference = $1 and status not in ('succeeded', 'failed')`, [reference, ns]);
          a.status = ns;
        }
      }
    } catch (e) { /* poll is best-effort; the webhook remains a signal */ }
  }
  send(res, 200, { reference, status: a.status, purpose: a.purpose || 'deposit', network_status: null, next_action: nextAction, amount_ghs: Number(a.amount_ghs) });
});
