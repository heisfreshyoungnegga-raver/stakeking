// Payteller webhook — the settlement trigger for MoMo deposits
// (Prince, 2026-11-14).
//
// Trust rules (from the Payteller docs, followed exactly):
//  1. Verify the timestamped HMAC-SHA256 signature against the RAW
//     request bytes before trusting anything. The header
//     X-Payteller-Signature holds `t=<unix>,v1=<hex>` where hex is
//     HMAC-SHA256(webhook_secret, "<t>.<rawBody>"). Reject stale
//     deliveries older than 300 seconds. Re-serialised JSON never
//     matches.
//  2. Idempotent on the event id — delivery is at-least-once (8
//     attempts, exponential backoff) and the id is stable across
//     retries.
//  3. On payment.successful (or a recovery-success event), credit
//     through settlePaytellerAttempt, which re-verifies with
//     GET /api/v1/payments/verify/{id} before any credit: only
//     `success` authorizes fulfillment, and the amount, currency and
//     reference must match the attempt to the pesewa. The wallet is
//     credited the FULL principal, never merchant_net.
//  4. If the webhook secret is not configured yet, answer 503 so
//     Payteller keeps retrying instead of us processing unverified
//     events.
const crypto = require('crypto');
const { sql, send, paytellerConfig, ensurePaymentTables, settlePaytellerAttempt } = require('../../_lib');

function verifySignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  const m = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(String(header).trim());
  if (!m) return false;
  const timestamp = Number(m[1]);
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
  const supplied = Buffer.from(m[2], 'hex');
  return supplied.length === expected.length && crypto.timingSafeEqual(expected, supplied);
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
  const { webhookSecret } = paytellerConfig();
  if (!process.env.DATABASE_URL || !webhookSecret) return send(res, 503, { error: 'webhook_not_configured' });
  let eventId = '';
  try {
    const raw = await readRawBody(req);
    if (!verifySignature(raw, req.headers['x-payteller-signature'], webhookSecret)) {
      return send(res, 401, { error: 'invalid_signature' });
    }
    const event = JSON.parse(raw || '{}');
    const data = event.data || {};
    await ensurePaymentTables();

    const payRef = data.id || data.payteller_reference || '';
    const merchantRef = data.merchant_reference || data.reference || '';

    // Idempotency: a second delivery of the same event is a no-op.
    // The event id is stable across Payteller's retries.
    eventId = 'payteller:' + String(event.id || payRef || merchantRef);
    const seen = await sql(
      `insert into webhook_events (event_id) values ($1) on conflict (event_id) do nothing returning event_id`,
      [eventId]
    );
    if (!seen.length) return send(res, 200, { ok: true, duplicate: true });

    const rows = await sql(
      `select id, user_id, reference, intent_id, amount_ghs, amount_minor, network, status
       from payment_attempts where reference = $1 or intent_id = $2`,
      [String(merchantRef || ''), String(payRef || '')]
    );
    if (!rows.length) return send(res, 200, { ok: true, unmatched: true });
    const attempt = rows[0];

    const type = String(event.type || '').toLowerCase();
    if (type.includes('success')) {
      // Credit through the shared settler (re-verifies via the API,
      // exactly the attempt's amount, exactly once). An amount
      // mismatch is never stranded behind a silent 200: drop the
      // idempotency record so Payteller's redelivery is processed
      // fresh, and answer 500 so it actually retries on its backoff.
      const result = await settlePaytellerAttempt(attempt);
      if (result === 'unverified') {
        await sql(`delete from webhook_events where event_id = $1`, [eventId]);
        return send(res, 500, { error: 'verification_failed' });
      }
      return send(res, 200, { ok: true, credited: result === 'credited' });
    }

    if (type.includes('fail')) {
      await sql(`update payment_attempts set status = 'failed' where id = $1 and status <> 'succeeded'`, [attempt.id]);
      return send(res, 200, { ok: true });
    }

    return send(res, 200, { ok: true, ignored: event.type || null });
  } catch (e) {
    // A 500 makes Payteller retry on its backoff schedule — right for
    // transient failures (database blip). Drop the idempotency record
    // so the redelivery is processed fresh instead of being dropped
    // as a duplicate of a failed attempt.
    if (eventId) {
      try { await sql(`delete from webhook_events where event_id = $1`, [eventId]); } catch (ignored) { /* best effort */ }
    }
    if (!res.writableEnded) send(res, 500, { error: 'webhook_error' });
  }
};

// Exported for the local signature unit test only.
module.exports.verifySignature = verifySignature;
