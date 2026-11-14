// Payteller webhook — exact route file so Vercel keeps the raw body
// stream intact for signature verification (same pattern as the
// PayPulse route file).
const handler = require('../_handlers/payments/payteller-webhook');

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
