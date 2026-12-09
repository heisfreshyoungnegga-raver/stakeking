const crypto = require('crypto');
const { sql, readBody, send, guard, requireAuth, paymultiConfig, paymultiFetch, paymultiCoverMinor, getFeeCoverPct, mapPayMultiStatus, detectNetwork, ensurePaymentTables, ensureAdminTables, getSettings, getDepositFloor, checkDepositAllowed } = require('../../_lib');

// Instant MoMo deposit via PayMultiGateway (Prince 2026-12-09 —
// built live as a second instant rail beside ShinobiPay, same shape:
// create a payment, PayMulti pushes the approval prompt to the
// customer's phone). This handler NEVER credits the wallet —
// settlement happens through the shared settlePayMultiAttempt in
// _lib.js, driven by the webhook first and by the deposit-status
// reconciler as the safety net.
// Amounts: the API speaks integer pesewas. PayMulti charges 13%
// all-in on what the customer pays, so the player is charged a
// grossed-up total — charge = ceil(requested / 0.87) — and the wallet
// is later credited exactly the requested amount. GHS only; NGN is
// paused on the provider and is never routed here.
module.exports = guard(async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!paymultiConfig().secretKey) return send(res, 503, { error: 'provider_not_configured' });
  await ensureAdminTables();
  const settings = await getSettings(['paymulti_enabled']);
  if (settings.paymulti_enabled === '0' || settings.paymulti_enabled === '' || settings.paymulti_enabled == null) {
    return send(res, 503, { error: 'gateway_disabled', detail: 'PayMulti deposits are switched off right now. Please use Instant MoMo.' });
  }

  const { amount_ghs, phone, network } = await readBody(req);
  const amount = Number(amount_ghs);
  // Responsible gambling (Prince, 2026-12-07): a self-excluded
  // player cannot deposit at all, and a player over their own daily
  // or monthly cap cannot add more. Enforced here, server-side.
  // Instant MoMo is Ghana-only, so the currency here is always GHS.
  const rgBlock = await checkDepositAllowed(auth.uid, amount, 'GHS');
  if (rgBlock) return send(res, 403, { error: rgBlock.error, detail: rgBlock.detail });
  // Deposit floor (Prince, 2026-12-07): the GHS minimum from
  // Settings (deposit_min_ghs) unless the super admin switched
  // minimums OFF entirely — then any amount above zero is accepted.
  const minDeposit = await getDepositFloor(null, 'GHS');
  if (!(amount > 0) || amount < minDeposit || amount > 5000) {
    return send(res, 400, {
      error: 'invalid_amount',
      detail: minDeposit > 0
        ? `Enter an amount between GHS ${minDeposit} and GHS 5,000.`
        : 'Enter an amount between GHS 1 and GHS 5,000.'
    });
  }
  const amountMinor = Math.round(amount * 100);
  if (Math.abs(amount * 100 - amountMinor) > 0.001) return send(res, 400, { error: 'invalid_amount', detail: 'Amount must be in whole pesewas.' });

  // Normalise the phone to international form (233...) for the API, and
  // keep the local form (0...) for prefix-based network detection and
  // for PayMulti's payment_method.phone (docs example: local form).
  const digits = String(phone || '').replace(/[\s+]/g, '');
  const local = digits.startsWith('233') ? '0' + digits.slice(3) : digits;
  if (!/^0\d{9}$/.test(local)) return send(res, 400, { error: 'invalid_phone', detail: 'Enter a valid Ghana phone number.' });
  const intl = '233' + local.slice(1);

  // G-Money has no stable prefix to detect from (it rides GCB's own
  // numbering), so it must be picked explicitly in the UI; the other
  // three fall back to prefix detection like the ShinobiPay handler.
  let net = String(network || '').toUpperCase();
  if (!['MTN', 'TELECEL', 'AIRTELTIGO', 'GMONEY'].includes(net)) net = detectNetwork(local) || '';
  if (!net) return send(res, 400, { error: 'invalid_network', detail: 'Pick the network for that number.' });
  const pmNetwork = net === 'MTN' ? 'mtn' : net === 'TELECEL' ? 'telecel' : net === 'AIRTELTIGO' ? 'airteltigo' : 'gmoney';

  await ensurePaymentTables();
  // Anti-storm guard (same as the ShinobiPay handler): refuse early,
  // WITHOUT poking the provider, when this number already has a
  // prompt in flight or was blocked within the last 30 minutes.
  const lastTry = await sql(
    `select status, fail_reason, created_at from payment_attempts
     where phone = $1 order by created_at desc limit 1`,
    [intl]
  );
  if (lastTry.length) {
    const ageMin = (Date.now() - new Date(lastTry[0].created_at).getTime()) / 60000;
    if ((lastTry[0].status === 'awaiting' || lastTry[0].status === 'created') && ageMin < 10) {
      return send(res, 409, { error: 'payment_in_progress', detail: 'A payment prompt is already waiting for this number — approve it on the phone, or wait a few minutes for it to expire before trying again.' });
    }
    if (lastTry[0].fail_reason === 'number_blocked' && ageMin < 30) {
      return send(res, 429, { error: 'number_blocked', detail: 'This phone number is temporarily blocked by the payment provider. Please wait about 30 minutes before trying again — repeated tries can extend the block.' });
    }
  }
  // Gross-up + fee cover (Prince, 2026-12-09): the player approves
  // the charged total on their phone; PayMulti takes 13% of it and
  // the wallet is credited exactly the requested amount. The cover
  // percent is read LIVE from operator_settings on every request
  // (getFeeCoverPct), so the super admin's change applies to the
  // very next deposit with no redeploy. The REDUCED total is what
  // PayMulti is asked to charge and what is stored in charged_minor
  // — so the webhook/reconciler re-verify (amount == charged_minor)
  // still passes — and the absorbed pesewas ride on the attempt row
  // as fee_cover_minor, where the settler's net check subtracts
  // them. One attempt row per try. Its reference is unique per
  // merchant account and its id doubles as the Idempotency-Key, so
  // a retry of THIS call can never create a second charge.
  const cover = paymultiCoverMinor(amountMinor, await getFeeCoverPct());
  const chargedMinor = cover.totalMinor;
  const displayFeeMinor = cover.feeMinor; // full fee before the cover: what the player would have paid extra
  const coverMinor = cover.coverMinor;
  const reference = 'dep_' + crypto.randomUUID().replace(/-/g, '');
  const attemptRows = await sql(
    `insert into payment_attempts (user_id, provider, reference, amount_ghs, amount_minor, charged_minor, fee_cover_minor, phone, network, status)
     values ($1, 'paymulti', $2, $3, $4, $5, $6, $7, $8, 'created') returning id`,
    [auth.uid, reference, amountMinor / 100, amountMinor, chargedMinor, coverMinor, intl, net]
  );
  const attemptId = attemptRows[0].id;

  let created;
  try {
    created = await paymultiFetch('/payments', {
      method: 'POST',
      idempotencyKey: attemptId,
      body: {
        amount: chargedMinor,
        currency: 'GHS',
        description: 'StakeKing wallet deposit',
        reference,
        customer: { phone: '+' + intl },
        payment_method: { type: 'mobile_money', network: pmNetwork, phone: local }
      }
    });
  } catch (e) {
    // Network failure mid-create: the payment may or may not exist.
    // Mark the attempt unknown and tell the customer to wait — never
    // blindly create a second charge.
    await sql(`update payment_attempts set status = 'unknown' where id = $1`, [attemptId]);
    return send(res, 202, { reference, status: 'unknown', detail: 'We could not confirm the payment request. If a prompt arrives, approve it once — do not pay twice.' });
  }

  const d = created.data || {};
  if ((created.status === 201 || created.status === 200) && d.id) {
    const st = mapPayMultiStatus(d.status);
    await sql(
      `update payment_attempts set intent_id = $2, status = $3 where id = $1`,
      [attemptId, d.id, st]
    );
    return send(res, 201, {
      reference,
      status: st,
      next_action: d.next_action && d.next_action.type === 'otp'
        ? { type: 'submit_otp' }
        : d.next_action || { type: 'await_prompt' },
      charged_total_ghs: chargedMinor / 100,
      fee_ghs: displayFeeMinor / 100,
      cover_ghs: coverMinor / 100,
      credit_ghs: amountMinor / 100
    });
  }

  const code = (d.error && d.error.code) || 'payment_failed';
  const message = (d.error && d.error.message) || 'The payment could not be started.';
  await sql(`update payment_attempts set status = 'failed', fail_reason = $2 where id = $1`, [attemptId, code]);
  return send(res, created.status >= 400 && created.status < 500 ? created.status : 402, { error: code, detail: message, reference });
});
