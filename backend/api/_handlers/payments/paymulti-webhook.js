// PayMultiGateway webhook — the settlement source of truth for
// PayMulti MoMo deposits (Prince, 2026-12-09 — built live as a
// second instant rail beside ShinobiPay).
//
// Trust rules (from the PayMultiGateway docs, followed exactly):
//  1. Verify the HMAC signature against the RAW request bytes before
//     trusting anything. Re-serialised JSON never matches. Header:
//     PayMulti-Signature: t=<unix>,v1=<hex>; HMAC-SHA256 of
//     `${t}.${rawBody}` with the endpoint secret; reject timestamps
//     older than 5 minutes.
//  2. Idempotent on event.id — delivery is at-least-once and may
//     arrive more than once or out of order.
//  3. On succeeded, RE-VERIFY with a GET and credit only if it still
//     says succeeded, the reference matches, the charged amount
//     matches the grossed charge and the net covers the requested
//     amount. Credit happens exactly once, in one statement, for
//     exactly the requested amount (never the grossed prompt amount).
//  4. LATE CONFIRMATIONS: a payment.failed can later become
//     payment.succeeded (provider checks for 7 days). A succeeded
//     event after a failed one is a real success — the settler's
//     flip only blocks status 'succeeded', so the failed mark never
//     strands a paid deposit. A failed event arriving after a
//     succeeded one is ignored the same way.
//  5. If the webhook secret is not configured yet, answer 503 so
//     PayMulti keeps retrying instead of us processing unverified
//     events.
const crypto = require('crypto');
const { sql, send, paymultiConfig, ensurePaymentTables, settlePayMultiAttempt } = require('../../_lib');

function verifySignature(rawBody, header, secret) {
  const parts = {};
  String(header || '').split(',').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) parts[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  const t = Number(parts.t);
  if (!t || !parts.v1) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > 300) return false; // 5-minute replay window
  const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readRawBody(req) {
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
  const { webhookSecret } = paymultiConfig();
  if (!process.env.DATABASE_URL || !webhookSecret) return send(res, 503, { error: 'webhook_not_configured' });
  let eventId = '';
  try {
    const raw = await readRawBody(req);
    if (!verifySignature(raw, req.headers['paymulti-signature'], webhookSecret)) {
      return send(res, 401, { error: 'invalid_signature' });
    }
    const event = JSON.parse(raw || '{}');
    // Every state change carries data.object = a snapshot of the
    // payment at that moment.
    const pay = (event.data && event.data.object) || event.data || {};
    await ensurePaymentTables();

    // Idempotency: a second delivery of the same event is a no-op.
    eventId = String(event.id || '');
    const seen = await sql(
      `insert into webhook_events (event_id) values ($1) on conflict (event_id) do nothing returning event_id`,
      [eventId]
    );
    if (!seen.length) return send(res, 200, { ok: true, duplicate: true });

    const rows = await sql(
      `select id, user_id, reference, intent_id, amount_ghs, amount_minor, charged_minor, fee_cover_minor, network, status, last_sequence, purpose
       from payment_attempts where reference = $1 or intent_id = $2`,
      [String(pay.reference || ''), String(pay.id || '')]
    );
    if (!rows.length) return send(res, 200, { ok: true, unmatched: true });
    const attempt = rows[0];
    // PayMulti is deposit-only on StakeKing: fee intents never come
    // through this rail, so there is no fee branch here (unlike the
    // ShinobiPay webhook). A stray fee reference is still settled
    // as a deposit only if it matches an attempt row — the lookup
    // above already limits it to real attempts.
    if (attempt.provider && attempt.provider !== 'paymulti') return send(res, 200, { ok: true, ignored: 'other_provider' });

    if (event.type === 'payment.succeeded') {
      // Re-verify and settle through the shared settler (exactly the
      // attempt's amount, exactly once).
      const result = await settlePayMultiAttempt(attempt);
      if (result === 'unverified') {
        // Never strand a paid deposit behind a silent 200: drop the
        // idempotency record so PayMulti's redelivery is processed
        // fresh, and answer 500 so it actually retries on its backoff.
        // The deposit-status reconciler is the second safety net.
        await sql(`delete from webhook_events where event_id = $1`, [String(event.id || '')]);
        return send(res, 500, { error: 'verification_failed' });
      }
      return send(res, 200, { ok: true, credited: result === 'credited' });
    }

    if (event.type === 'payment.failed') {
      await sql(`update payment_attempts set status = 'failed', fail_reason = $2 where id = $1 and status <> 'succeeded'`, [attempt.id, String((pay.failure && pay.failure.code) || 'payment_failed')]);
      return send(res, 200, { ok: true });
    }

    if (event.type === 'payment.processing') {
      await sql(`update payment_attempts set status = 'processing' where id = $1 and status in ('created', 'awaiting', 'unknown')`, [attempt.id]);
      return send(res, 200, { ok: true });
    }

    if (event.type === 'payment.canceled') {
      await sql(`update payment_attempts set status = 'failed', fail_reason = 'canceled' where id = $1 and status <> 'succeeded'`, [attempt.id]);
      return send(res, 200, { ok: true });
    }

    if (event.type === 'payment.reversed') {
      // The network reversed a payment that had succeeded. Do NOT
      // auto-debit the wallet — that could drive a balance negative
      // after the player has already staked it. Record it for the
      // super admin to review and claw back by hand.
      await sql(`update payment_attempts set fail_reason = 'reversed' where id = $1`, [attempt.id]);
      return send(res, 200, { ok: true });
    }

    return send(res, 200, { ok: true, ignored: event.type || null });
  } catch (e) {
    // A 500 makes PayMulti retry on its backoff schedule — right for
    // transient failures (database blip, re-verify fetch down). Drop
    // the idempotency record so the redelivery is processed fresh
    // instead of being dropped as a duplicate of a failed attempt.
    if (eventId) {
      try { await sql(`delete from webhook_events where event_id = $1`, [eventId]); } catch (ignored) { /* best effort */ }
    }
    if (!res.writableEnded) send(res, 500, { error: 'webhook_error' });
  }
};

// Exported for the local signature unit test only.
module.exports.verifySignature = verifySignature;
