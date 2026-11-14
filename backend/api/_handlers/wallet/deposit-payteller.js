const crypto = require('crypto');
const { sql, readBody, send, guard, requireAuth, paytellerConfig, paytellerFetch, detectNetwork, ensurePaymentTables, ensureAdminTables, getSettings } = require('../../_lib');

// Instant MoMo deposit (Payteller hosted checkout, Prince 2026-11-14).
// Create a payment, Payteller returns a checkout_url, and the player
// picks a network at checkout, enters their MoMo number and approves
// the total (principal + 2% customer-paid Theteller fee) on their
// phone. This handler NEVER credits the wallet — settlement happens
// only through settlePaytellerAttempt in _lib.js, driven by the signed
// Payteller webhook (payment.successful) and re-verified with
// GET /api/v1/payments/verify/{id} before any credit.
// Amounts: Payteller speaks GHS decimal strings ("200.00"), our
// attempt rows keep integer pesewas. The wallet is later credited
// exactly the requested principal — the webhook/verify amount must
// match it to the pesewa. Payteller's platform charge (default 10%,
// merchant receives 90%) is Prince's cost, never deducted from the
// player's wallet credit.
// The Payteller create body takes NO phone and NO network: the player
// supplies both at checkout. The account phone + chosen network are
// recorded on the attempt row for the anti-storm guard and the receipt.
module.exports = guard(async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
  const auth = requireAuth(req, res);
  if (!auth) return;
  const cfg = paytellerConfig();
  if (!cfg.apiKey || !cfg.merchantId || !cfg.username) return send(res, 503, { error: 'provider_not_configured' });
  await ensureAdminTables();
  const settings = await getSettings(['payteller_enabled']);
  if (settings.payteller_enabled === '0') return send(res, 503, { error: 'gateway_disabled', detail: 'Instant deposits are switched off right now.' });

  const { amount_ghs, network } = await readBody(req);
  const amount = Number(amount_ghs);
  if (!(amount >= 200) || amount > 5000) return send(res, 400, { error: 'invalid_amount', detail: 'Enter an amount between GHS 200 and GHS 5,000.' });
  const amountMinor = Math.round(amount * 100);
  if (Math.abs(amount * 100 - amountMinor) > 0.001) return send(res, 400, { error: 'invalid_amount', detail: 'Amount must be in whole pesewas.' });

  let net = String(network || '').toUpperCase();
  if (!['MTN', 'TELECEL', 'AIRTELTIGO'].includes(net)) net = '';
  // The player's account phone + email come from the users row: the
  // email is REQUIRED by Payteller (it receives the success receipt),
  // and the phone feeds the anti-storm guard + attempt record.
  const users = await sql(`select phone, email from users where id = $1`, [auth.uid]);
  const accountPhone = users.length ? String(users[0].phone || '') : '';
  const email = users.length ? String(users[0].email || '').trim() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: 'email_required', detail: 'Your account needs a valid email address for the payment receipt — update it in your profile first.' });
  const digits = accountPhone.replace(/[\s+]/g, '');
  const local = digits.startsWith('233') ? '0' + digits.slice(3) : digits;
  const intl = /^0\d{9}$/.test(local) ? '233' + local.slice(1) : '';
  if (!net) net = detectNetwork(local) || '';
  if (!net) return send(res, 400, { error: 'invalid_network', detail: 'Pick the network for that number.' });

  await ensurePaymentTables();
  // Anti-storm guard (Prince, 2026-11-09, kept from PayPulse): rapid
  // retries collide with a prompt already in flight and keep a
  // provider-side block alive. Refuse early, WITHOUT poking the
  // provider, when this number already has a prompt in flight or was
  // blocked within the last 30 minutes.
  if (intl) {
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
  }
  // One attempt row per try. Its reference is the merchant_reference
  // Payteller echoes back in the webhook, so the webhook can always
  // find this row; the payment id it returns lands in intent_id.
  const reference = 'dep_' + crypto.randomUUID().replace(/-/g, '');
  const attemptRows = await sql(
    `insert into payment_attempts (user_id, provider, reference, amount_ghs, amount_minor, phone, network, status)
     values ($1, 'payteller', $2, $3, $4, $5, $6, 'created') returning id`,
    [auth.uid, reference, amountMinor / 100, amountMinor, intl || local || '', net]
  );
  const attemptId = attemptRows[0].id;

  let created;
  try {
    created = await paytellerFetch('/payments', {
      method: 'POST',
      body: {
        amount: (amountMinor / 100).toFixed(2),
        currency: 'GHS',
        reference,
        customer_email: email,
        description: 'StakeKing wallet deposit',
        return_url: 'https://stakeskings.com/deposit?payteller=return&ref=' + reference
      }
    });
  } catch (e) {
    // Network failure mid-create: the payment may or may not exist.
    // Mark the attempt unknown and tell the customer to wait — never
    // blindly create a second charge.
    await sql(`update payment_attempts set status = 'unknown' where id = $1`, [attemptId]);
    return send(res, 202, { reference, status: 'unknown', detail: 'We could not confirm the payment request. If a prompt arrives, approve it once — do not pay twice.' });
  }

  const p = created.data || {};
  if ((created.status === 201 || created.status === 200) && p.checkout_url && p.id) {
    await sql(
      `update payment_attempts set intent_id = $2, status = 'awaiting' where id = $1`,
      [attemptId, String(p.id)]
    );
    return send(res, 201, {
      reference,
      status: 'awaiting',
      checkout_url: p.checkout_url,
      payment_ref: String(p.id),
      expires_at: p.expires_at || null,
      // merchant_net / platform_commission are Prince's shares, shown
      // for transparency; the wallet still credits the full principal.
      merchant_net_ghs: p.merchant_net != null ? Number(p.merchant_net) : null,
      platform_commission_ghs: p.platform_commission != null ? Number(p.platform_commission) : null,
      customer_fee_minor: p.momo_quote != null ? Number(p.momo_quote) : Math.round(amountMinor * 0.02),
      credit_ghs: amountMinor / 100
    });
  }

  const code = ((created.data && created.data.error) || 'payment_failed');
  const message = (created.data && created.data.error)
    || ('Payteller answered HTTP ' + created.status + (created.raw ? ' — ' + created.raw : '') + '. The payment could not be started.');
  await sql(`update payment_attempts set status = 'failed', fail_reason = $2 where id = $1`, [attemptId, String(code).slice(0, 120)]);
  return send(res, created.status >= 400 && created.status < 500 ? created.status : 402, { error: String(code), detail: message, reference });
});
