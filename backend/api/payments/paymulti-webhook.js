// PayMultiGateway webhook — exact route file so Vercel keeps the raw body
// stream intact for signature verification (same pattern as the
// ShinobiPay / PayPulse / Payteller route files beside it).
const handler = require('../_handlers/payments/paymulti-webhook');

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
