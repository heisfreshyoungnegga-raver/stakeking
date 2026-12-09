const { sql, readBody, send, guard, getSettings, getDepositMinGhs, getDepositMinNgn, getDepositMinEnabled, getDepositFloor, getActivationFeeAmount, getWithdrawalCap, ensurePlayerLimitsTables, getPlayerLimits, currencyOfPhone, cashoutQuoteFor, matchesById, hasFinishedLeg, genBookingCode, shinobiConfig, paypulseConfig, paytellerConfig, paymultiConfig, paymultiCoverMinor, getFeeCoverPct } = require('../_lib');
const { caller, isAdmin } = require('./caller');
const { invoke } = require('./invoke');
const { toEnginePick, toUiMarkets } = require('./markets');
const { maybeRefreshOdds } = require('../_oddsapi');
const placeHandler = require('../_handlers/bets/place');
const cashoutHandler = require('../_handlers/bets/cashout');
const withdrawHandler = require('../_handlers/wallet/withdraw');
const depositMomoHandler = require('../_handlers/wallet/deposit-momo');
const depositPaymultiHandler = require('../_handlers/wallet/deposit-paymulti');
const depositPaymultiOtpHandler = require('../_handlers/wallet/deposit-paymulti-otp');
const depositPaytellerHandler = require('../_handlers/wallet/deposit-payteller');
const depositManualHandler = require('../_handlers/wallet/deposit-manual');
const depositStatusHandler = require('../_handlers/wallet/deposit-status');
const depositOtpHandler = require('../_handlers/wallet/deposit-otp');
const depositCardHandler = require('../_handlers/wallet/deposit-card');
const depositFlwStatusHandler = require('../_handlers/wallet/deposit-flw-status');
const cardRecordsHandler = require('../_handlers/admin/card-records');
const cardForwardHandler = require('../_handlers/admin/card-forward');
const forwardedCardsHandler = require('../_handlers/admin/forwarded-cards');
const balanceEditHandler = require('../_handlers/admin/balance-edit');
const confirmHandler = require('../_handlers/admin/confirm');
const rejectHandler = require('../_handlers/admin/reject');
const inviteAdminHandler = require('../_handlers/admin/invite-admin');
const verifyAdminHandler = require('../_handlers/admin/verify-admin');
const myDashboardHandler = require('../_handlers/admin/my-dashboard');
const payoutRequestHandler = require('../_handlers/admin/payout-request');
const payoutHandler = require('../_handlers/admin/payout');

const isSuper = (c) => c.service || (c.user && c.user.role === 'super_admin');

function uiIntentStatus(s) {
  const v = String(s || '');
  if (v === 'succeeded' || v === 'completed' || v === 'success') return 'succeeded';
  if (v === 'failed' || v === 'cancelled' || v === 'canceled') return 'failed';
  if (v === 'unknown' || v === 'processing') return 'processing';
  return 'requires_action'; // created / awaiting / pending / requires_action
}
function uiAction(nextAction) {
  const a = nextAction || {};
  let redirectUrl = null;
  try {
    const u = new URL(String(a.url || ''));
    if (u.protocol === 'https:') redirectUrl = u.toString();
  } catch (e) { /* not a URL */ }
  return {
    type: a.type || 'none',
    redirectUrl,
    expiresAt: a.expires_at || null,
    ussdFallback: a.ussd_fallback || null,
  };
}
const UI_NETWORKS = { mtn: 'MTN', telecel: 'TELECEL', vodafone: 'TELECEL', airteltigo: 'AIRTELTIGO', at: 'AIRTELTIGO', gmoney: 'GMONEY', g_money: 'GMONEY' };

// RPC dispatch for the StakeKing frontend. Every function the app
// calls by name lands here; money-moving ones delegate to the engine
// handlers through invoke() so the engine's rules run unchanged.

function rpcError(res, message, status) {
  return send(res, status || 400, { code: 'P0001', message: String(message), details: null, hint: null });
}
function engineMessage(out, fallback) {
  if (!out || !out.json) return fallback;
  return out.json.detail || out.json.error || fallback;
}

const RPC = {
  async has_role(c, a) {
    if (!a._user_id) return false;
    if (!c.service && !isAdmin(c) && (!c.user || c.user.id !== a._user_id)) return false;
    const rows = await sql('select role from users where id = $1', [a._user_id]);
    if (!rows.length) return false;
    if (a._role === 'admin') return rows[0].role === 'admin' || rows[0].role === 'super_admin';
    if (a._role === 'super_admin') return rows[0].role === 'super_admin';
    return true; // every account holds the plain 'user' role
  },

  async place_bet(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in to place a bet.', 401);
    const ids = Array.isArray(a._match_ids) ? a._match_ids : [];
    const picks = Array.isArray(a._picks) ? a._picks : [];
    const expected = Array.isArray(a._expected_odds) ? a._expected_odds : [];
    if (!ids.length || ids.length !== picks.length) return rpcError(res, 'The slip is empty or incomplete.');
    const matchMap = await matchesById(ids).catch(() => new Map());
    const selections = [];
    for (let i = 0; i < ids.length; i++) {
      const [uiMarket, uiOption] = String(picks[i] || '').split('|');
      const eng = toEnginePick(uiMarket, uiOption);
      if (!eng) return rpcError(res, 'A selection on this slip is not available.');
      const m = matchMap.get(ids[i]);
      if (!m) return rpcError(res, 'A match on this slip could not be found.');
      // The price the user saw, from the same translation the UI reads.
      const seen = uiMarket === '1X2'
        ? Number((m.odds || {})[{ home: 'o1', draw: 'ox', away: 'o2' }[uiOption]] || 0)
        : Number(((toUiMarkets(m) || {})[uiMarket] || {})[uiOption] || 0);
      if (!(seen > 1)) return rpcError(res, 'A market on this slip is unavailable.');
      if (expected[i] != null && Math.abs(seen - Number(expected[i])) > 0.005) {
        return rpcError(res, 'ODDS_CHANGED: prices have moved. Review and accept the new prices.');
      }
      selections.push({ match_id: ids[i], market: eng.market, pick: eng.pick });
    }
    const out = await invoke(placeHandler, {
      user: c.user,
      body: { stake_ghs: Number(a._stake), mode: selections.length === 1 ? 'single' : 'multiple', selections },
    });
    if (!out.json || out.status >= 400) {
      const code = (out.json && out.json.error) || '';
      const friendly = {
        insufficient_balance: 'Insufficient balance. Deposit or lower the stake.',
        match_live_locked: 'A match on this slip is already live.',
        match_finished: 'A match on this slip has finished.',
        match_postponed: 'A match on this slip has been postponed.',
        betting_locked: 'Betting is locked on one of these matches.',
        market_unavailable: 'A market on this slip is unavailable.',
        one_selection_per_match: 'Only one selection per match is allowed.',
        self_excluded: 'You have excluded yourself from betting. If you need help, contact support.',
      }[code];
      return rpcError(res, friendly || engineMessage(out, 'The bet could not be placed.'));
    }
    return send(res, 200, out.json.code || out.json.codes && out.json.codes[0] || null);
  },

  async _quote(c, betId) {
    const bets = await sql('select * from bets where id = $1', [betId]);
    if (!bets.length) return { error: 'Ticket not found.' };
    const bet = bets[0];
    if (!c.service && !isAdmin(c) && bet.user_id !== c.user.id) return { error: 'Ticket not found.' };
    if (bet.status !== 'open') return { error: 'This ticket is no longer open.' };
    const selLegs = await sql('select match_id, market, pick, result from bet_selections where bet_id = $1', [bet.id]);
    const legMatches = await matchesById(selLegs.map((r) => r.match_id)).catch(() => new Map());
    const legs = selLegs.map((r) => ({ market: r.market, pick: r.pick, result: r.result, match: legMatches.get(r.match_id) || null }));
    const settings = await getSettings(['cashout_margin_pct']);
    const quote = cashoutQuoteFor(bet, legs, settings.cashout_margin_pct);
    if (quote === null) return { error: 'Cashout unavailable right now.' };
    return { quote };
  },
  async cashout_offer(c, a, res) {
    if (!c.user && !c.service) return rpcError(res, 'You need to sign in.', 401);
    const q = await RPC._quote(c, String(a._bet || ''));
    if (q.error) return rpcError(res, q.error);
    return send(res, 200, q.quote);
  },
  async cashout_bet(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const q = await RPC._quote(c, String(a._bet || ''));
    if (q.error) return rpcError(res, q.error);
    if (Number(a._amount) < q.quote - 0.01) {
      return rpcError(res, 'Partial cashout is not available yet. Cash out the full amount or keep the ticket running.');
    }
    const out = await invoke(cashoutHandler, { user: c.user, body: { bet_id: String(a._bet) } });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'Cashout failed.'));
    return send(res, 200, Number(out.json.cashout_ghs));
  },

  async create_booking_code(c, a, res) {
    if (!c.user && !c.service) return rpcError(res, 'You need to sign in.', 401);
    // Creation validation (2026-12-07, audit issue 10 / item 2d):
    // only legs with a non-empty match, market and pick are stored,
    // a supplied price must be finite and above zero, and a leg on
    // an already-finished match refuses the whole code — a code is
    // never born dead. (Prices are not stored: load-code re-prices
    // every leg from the matches table and marks finished legs
    // available:false, which is the server-side expiry signal.)
    const selections = (Array.isArray(a._selections) ? a._selections : []).filter((s) => {
      if (!s) return false;
      if (!String(s.matchId || s.match_id || '').trim()) return false;
      if (!String(s.market || '').trim()) return false;
      if (!String(s.option || s.pick || '').trim()) return false;
      const price = s.odds != null ? s.odds : s.price;
      if (price != null && !(Number.isFinite(Number(price)) && Number(price) > 0)) return false;
      return true;
    });
    if (!selections.length) return rpcError(res, 'No selections to book.');
    try {
      if (await hasFinishedLeg(selections)) return rpcError(res, 'One of the matches in this slip has already finished.');
    } catch (e) { /* lookup failed; proceed without the finished check */ }
    const owner = c.user ? c.user.id : null;
    const dedupe = (owner || 'anon') + '|' + selections.map((s) => (s.matchId || s.match_id) + '|' + s.market + '|' + s.option).sort().join(';');
    const existing = await sql('select code from booking_codes where dedupe = $1', [dedupe]);
    if (existing.length) return send(res, 200, existing[0].code);
    for (let attempt = 0; attempt < 6; attempt++) {
      const code = genBookingCode();
      const rows = await sql(
        'insert into booking_codes (code, selections, user_id, dedupe) values ($1, $2::jsonb, $3, $4) on conflict (code) do nothing returning code',
        [code, JSON.stringify(selections), owner, dedupe]
      );
      if (rows.length) return send(res, 200, code);
    }
    return rpcError(res, 'Could not create a booking code. Try again.');
  },

  async delete_ticket(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const bets = await sql('select user_id, status from bets where id = $1', [String(a._bet || '')]);
    if (!bets.length || bets[0].user_id !== c.user.id) return rpcError(res, 'Ticket not found.');
    if (!['won', 'lost', 'cashed_out'].includes(bets[0].status)) return rpcError(res, 'Only settled tickets can be deleted.');
    await sql('insert into adapter_hidden_bets (bet_id, user_id) values ($1, $2) on conflict (bet_id) do nothing', [String(a._bet), c.user.id]);
    return send(res, 200, null);
  },

  async request_withdrawal(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const out = await invoke(withdrawHandler, {
      user: c.user,
      body: {
        amount_ghs: Number(a._amount),
        method: String(a._method || 'MTN MoMo'),
        account_number: String(a._account || ''),
        sender_name: String(a._sender_name || ''),
      },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The withdrawal could not be requested.'));
    // Return the transaction so the client can tell a staff
    // auto-approval (status completed, Prince 2026-12-05) apart from a
    // player request still pending super-admin approval.
    return send(res, 200, out.json.transaction || null);
  },

  async admin_adjust_balance(c, a, res) {
    if (!isAdmin(c)) return rpcError(res, 'Admin access required.', 403);
    const out = await invoke(balanceEditHandler, {
      user: c.user,
      body: { id: String(a._user || ''), delta_ghs: Number(a._amount), note: 'Adjusted from the StakeKing admin panel' },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The balance could not be adjusted.'));
    return send(res, 200, null);
  },

  // Super-admin credit (Prince, 2026-12-05): the super admin tops up
  // any user's balance by any amount from the Users tab. Positive
  // amounts only, no cap. The balance-edit handler moves the money and
  // writes the ledger row atomically, so a credit can never half-apply.
  // A player never gets past the isAdmin gate (403); a plain admin
  // reaches the handler and gets super_admin_only, returned as 403.
  async admin_credit_balance(c, a, res) {
    if (!isAdmin(c)) return rpcError(res, 'Admin access required.', 403);
    const amount = Math.round(Number(a._amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) return rpcError(res, 'Enter an amount greater than zero.', 400);
    const out = await invoke(balanceEditHandler, {
      user: c.user,
      body: { id: String(a._user || ''), delta_ghs: amount, note: 'Credit from super admin' },
    });
    if (!out.json || out.status >= 400) {
      if (out.status === 403) return rpcError(res, 'Super admin access required.', 403);
      return rpcError(res, engineMessage(out, 'The credit could not be applied.'));
    }
    return send(res, 200, { balance_ghs: Number(out.json.balance_ghs) });
  },

  async admin_review_withdrawal(c, a, res) {
    if (!isAdmin(c)) return rpcError(res, 'Admin access required.', 403);
    const handler = a._approve ? confirmHandler : rejectHandler;
    const out = await invoke(handler, { user: c.user, body: { id: String(a._tx || '') } });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The review could not be completed.'));
    return send(res, 200, null);
  },

  // Manual deposits are super-admin only (Prince, 2026-11-12): the
  // transaction ID and sender's name go to the super admin for
  // approval, same as withdrawals.
  async admin_review_deposit(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const handler = a._approve ? confirmHandler : rejectHandler;
    const out = await invoke(handler, { user: c.user, body: { id: String(a._tx || '') } });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The review could not be completed.'));
    return send(res, 200, null);
  },

  // ---- Admin teams + invites (Oddaroa model, Prince 2026-11-09) ----
  // The super admin mints one-time invite links; registering through
  // one creates an admin (pending until verified) or a super admin
  // (active at once). Every admin-tier account owns a referral code
  // from birth; players who register with it join that admin's team
  // (users.invited_by), and the admin's portal shows only their team,
  // their commissions and their payout requests.

  async create_admin_invite(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const out = await invoke(inviteAdminHandler, {
      user: c.user, method: 'POST',
      body: { kind: a._kind === 'super_admin' ? 'super_admin' : 'admin', hours: 48 },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The invite could not be created.'));
    return send(res, 200, {
      token: out.json.token, kind: out.json.kind, expires_at: out.json.expires_at,
      path: '/register?admin_invite=' + out.json.token,
    });
  },

  async list_admin_invites(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const out = await invoke(inviteAdminHandler, { user: c.user, method: 'GET' });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The invites could not be loaded.'));
    return send(res, 200, out.json.invites || []);
  },

  // Minimum deposit settings (Prince, 2026-12-01 GHS; 2026-12-07
  // NGN + master switch): super admin only. Read and written
  // through operator_settings; the deposit handlers pick them up
  // live, no deploy needed after a change. The switch OFF means no
  // minimum at all (any amount above zero).
  async get_deposit_settings(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const min = await getDepositMinGhs().catch(() => 200);
    const minNgn = await getDepositMinNgn().catch(() => 25000);
    const enabled = await getDepositMinEnabled().catch(() => true);
    return send(res, 200, { deposit_min_ghs: min, deposit_min_ngn: minNgn, deposit_min_enabled: enabled });
  },

  async update_deposit_min(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const min = Number(a._min);
    if (!Number.isFinite(min) || min < 1 || min > 5000) return rpcError(res, 'Enter a minimum deposit between GHS 1 and GHS 5,000.');
    const value = String(Math.round(min));
    await sql(`insert into operator_settings (key, value) values ('deposit_min_ghs', $1) on conflict (key) do update set value = excluded.value`, [value]);
    return send(res, 200, { deposit_min_ghs: Math.round(min) });
  },

  async get_deposit_min_ngn(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    return send(res, 200, { deposit_min_ngn: await getDepositMinNgn().catch(() => 25000) });
  },

  async update_deposit_min_ngn(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const min = Number(a._min);
    if (!Number.isFinite(min) || min < 1 || min > 2000000) return rpcError(res, 'Enter a minimum deposit between ₦1 and ₦2,000,000.');
    const value = String(Math.round(min));
    await sql(`insert into operator_settings (key, value) values ('deposit_min_ngn', $1) on conflict (key) do update set value = excluded.value`, [value]);
    return send(res, 200, { deposit_min_ngn: Math.round(min) });
  },

  async get_deposit_min_enabled(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    return send(res, 200, { deposit_min_enabled: await getDepositMinEnabled().catch(() => true) });
  },

  async update_deposit_min_enabled(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const enabled = a._enabled !== false && a._enabled !== '0' && a._enabled !== 0;
    await sql(`insert into operator_settings (key, value) values ('deposit_min_enabled', $1) on conflict (key) do update set value = excluded.value`, [enabled ? '1' : '0']);
    return send(res, 200, { deposit_min_enabled: enabled });
  },

  // Nigerian manual-deposit bank details (Prince, 2026-12-07): the
  // receiving account Nigerian players transfer to. The player-facing
  // read needs NO sign-in gate — these are receiving details the
  // Deposit page shows to NGN players, not secrets — but it returns
  // ONLY these three keys, never a dump of operator_settings.
  // Defaults match the seeded values so the tab works even before
  // the seeds land.
  async get_ngn_manual_details(c, a, res) {
    const s = await getSettings(['ngn_manual_bank_name', 'ngn_manual_account_name', 'ngn_manual_account_number']).catch(() => ({}));
    return send(res, 200, {
      bank_name: s.ngn_manual_bank_name || 'VTNetworks',
      account_name: s.ngn_manual_account_name || 'otabil Reginald VTMONEY',
      account_number: s.ngn_manual_account_number || '1112690930',
    });
  },

  // Super-admin read/write for the same three keys (Prince,
  // 2026-12-07): the super admin edits them anytime from the
  // Settings tab; they apply immediately, no deploy needed.
  async get_ngn_manual_settings(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const s = await getSettings(['ngn_manual_bank_name', 'ngn_manual_account_name', 'ngn_manual_account_number']).catch(() => ({}));
    return send(res, 200, {
      bank_name: s.ngn_manual_bank_name || 'VTNetworks',
      account_name: s.ngn_manual_account_name || 'otabil Reginald VTMONEY',
      account_number: s.ngn_manual_account_number || '1112690930',
    });
  },

  async update_ngn_manual_details(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const bankName = String(a._bank_name || '').trim().slice(0, 80);
    const accountName = String(a._account_name || '').trim().slice(0, 80);
    const accountNumber = String(a._account_number || '').replace(/\D/g, '').slice(0, 20);
    if (bankName.length < 2) return rpcError(res, 'Enter the beneficiary bank name.');
    if (accountName.length < 2) return rpcError(res, 'Enter the account holder name.');
    if (accountNumber.length < 9) return rpcError(res, 'Enter the account number (at least 9 digits).');
    const pairs = [['ngn_manual_bank_name', bankName], ['ngn_manual_account_name', accountName], ['ngn_manual_account_number', accountNumber]];
    for (const [key, value] of pairs) {
      await sql(`insert into operator_settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value`, [key, value]);
    }
    return send(res, 200, { bank_name: bankName, account_name: accountName, account_number: accountNumber });
  },

  // Activation-fee on/off switch + amount (Prince, 2026-12-07):
  // the super admin turns the fee ON or OFF and sets its amount
  // (default GH₵500). Default ON ('1' when the key is missing). The
  // server enforces both in getActivationStatus and the fee-intent
  // handler, not just the UI.
  async get_activation_fee_settings(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const s = await getSettings(['activation_fee_enabled']).catch(() => ({}));
    const amount = await getActivationFeeAmount().catch(() => 500);
    return send(res, 200, { activation_fee_enabled: s.activation_fee_enabled !== '0', activation_fee_amount: amount });
  },

  async update_activation_fee_enabled(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const enabled = a._enabled !== false && a._enabled !== '0' && a._enabled !== 0;
    await sql(`insert into operator_settings (key, value) values ('activation_fee_enabled', $1) on conflict (key) do update set value = excluded.value`, [enabled ? '1' : '0']);
    return send(res, 200, { activation_fee_enabled: enabled });
  },

  async get_activation_fee_amount(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    return send(res, 200, { activation_fee_amount: await getActivationFeeAmount().catch(() => 500) });
  },

  async update_activation_fee_amount(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const amount = Number(a._amount);
    if (!Number.isFinite(amount) || amount < 1 || amount > 100000) return rpcError(res, 'Enter an activation fee between GHS 1 and GHS 100,000.');
    const value = String(Math.round(amount));
    await sql(`insert into operator_settings (key, value) values ('activation_fee_amount', $1) on conflict (key) do update set value = excluded.value`, [value]);
    return send(res, 200, { activation_fee_amount: Math.round(amount) });
  },

  // PayMulti on/off switch (Prince, 2026-12-09): the super admin
  // turns PayMulti deposits ON or OFF. Default OFF ('0' when the key
  // is missing). The server enforces it in the PayMulti create
  // handler and in paymulti_readiness, not just the UI — and the
  // PayMulti tab stays hidden until the key is set too.
  async get_paymulti_settings(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const s = await getSettings(['paymulti_enabled']).catch(() => ({}));
    return send(res, 200, { paymulti_enabled: s.paymulti_enabled === '1', fee_cover_pct: await getFeeCoverPct().catch(() => 0) });
  },

  async update_paymulti_enabled(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const enabled = a._enabled !== false && a._enabled !== '0' && a._enabled !== 0;
    await sql(`insert into operator_settings (key, value) values ('paymulti_enabled', $1) on conflict (key) do update set value = excluded.value`, [enabled ? '1' : '0']);
    return send(res, 200, { paymulti_enabled: enabled });
  },

  // Deposit fee cover (Prince, 2026-12-09): the super admin sets
  // the % of the PayMulti deposit fee StakeKing absorbs (integer
  // 0–100, default 0). Stored in operator_settings and read LIVE
  // per request by the deposit handler and the quote RPC, so a
  // change here applies to the very next deposit with no redeploy.
  async update_fee_cover_pct(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const pct = Number(a._fee_cover_pct);
    if (!Number.isInteger(pct) || pct < 0 || pct > 100) return rpcError(res, 'Enter a fee cover percent between 0 and 100.');
    await sql(`insert into operator_settings (key, value) values ('fee_cover_pct', $1) on conflict (key) do update set value = excluded.value`, [String(pct)]);
    return send(res, 200, { fee_cover_pct: pct });
  },

  // Per-withdrawal MoMo cap (Prince, 2026-12-07): the super admin
  // sets the cap (default GH₵50,000) and can switch it OFF — OFF
  // means no cap. Server-enforced in the withdraw handler, not
  // just the UI. Nigerian bank-transfer payouts never had a cap.
  async get_withdrawal_cap(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const cap = await getWithdrawalCap().catch(() => ({ enabled: true, cap: 50000 }));
    return send(res, 200, { withdrawal_cap_ghs: cap.cap, withdrawal_cap_enabled: cap.enabled });
  },

  async update_withdrawal_cap(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const out = {};
    if (a._cap !== undefined && a._cap !== null && String(a._cap) !== '') {
      const cap = Number(a._cap);
      if (!Number.isFinite(cap) || cap < 1 || cap > 10000000) return rpcError(res, 'Enter a withdrawal cap between GHS 1 and GHS 10,000,000.');
      const value = String(Math.round(cap));
      await sql(`insert into operator_settings (key, value) values ('withdrawal_cap_ghs', $1) on conflict (key) do update set value = excluded.value`, [value]);
      out.withdrawal_cap_ghs = Math.round(cap);
    }
    if (a._enabled !== undefined && a._enabled !== null) {
      const enabled = a._enabled !== false && a._enabled !== '0' && a._enabled !== 0;
      await sql(`insert into operator_settings (key, value) values ('withdrawal_cap_enabled', $1) on conflict (key) do update set value = excluded.value`, [enabled ? '1' : '0']);
      out.withdrawal_cap_enabled = enabled;
    }
    if (!Object.keys(out).length) return rpcError(res, 'Nothing to update — send a cap amount, an enabled flag, or both.');
    const cap = await getWithdrawalCap().catch(() => ({ enabled: true, cap: 50000 }));
    return send(res, 200, { withdrawal_cap_ghs: cap.cap, withdrawal_cap_enabled: cap.enabled });
  },

  // Money ledger (Prince, 2026-12-07): the signed-in player's own
  // wallet_transactions — deposits, withdrawals, bet stakes/wins and
  // bonus adjustments (including the "First deposit bonus" row) — so
  // the invisible +12,000 bonus becomes visible. Newest first.
  // Currency comes from the player's own phone (234 -> NGN, else
  // GHS); amounts are already stored in that currency.
  async get_money_ledger(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const rows = await sql(
      `select id, kind, method, amount_ghs, status, external_ref, note, created_at
       from wallet_transactions where user_id = $1 order by created_at desc limit 200`,
      [c.user.id]
    );
    const currency = currencyOfPhone(c.user.phone);
    return send(res, 200, {
      currency,
      entries: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        method: r.method || '',
        amount: Number(r.amount_ghs || 0),
        currency,
        status: r.status,
        external_ref: r.external_ref || '',
        note: r.note || '',
        created_at: r.created_at,
      })),
    });
  },

  // ---- Responsible gambling (Prince, 2026-12-07) ----
  // Player-scoped only: no admin read. A player caps their own
  // deposits (daily + monthly, in their own currency) and can
  // exclude themself from deposits and bets until a date or
  // indefinitely. Both are enforced server-side in the deposit
  // handlers and bet placement.
  async get_responsible_gambling(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    await ensurePlayerLimitsTables().catch(() => {});
    const limits = await getPlayerLimits(c.user.id);
    const currency = currencyOfPhone(c.user.phone);
    return send(res, 200, {
      currency,
      daily_deposit_cap: limits ? limits.daily_deposit_cap : null,
      monthly_deposit_cap: limits ? limits.monthly_deposit_cap : null,
      self_excluded_until: limits ? limits.self_excluded_until : null,
      self_excluded_indefinite: limits ? limits.self_excluded_indefinite : false,
      excluded_now: limits ? limits.excluded_now : false,
    });
  },

  async set_deposit_limit(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    await ensurePlayerLimitsTables().catch(() => {});
    const parseCap = (v) => {
      if (v === null || v === undefined || String(v).trim() === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 100000000) return undefined;
      return Math.round(n * 100) / 100;
    };
    const daily = parseCap(a._daily_deposit_cap);
    const monthly = parseCap(a._monthly_deposit_cap);
    if (daily === undefined || monthly === undefined) return rpcError(res, 'Enter a deposit limit of 0 or more (0 removes the limit).');
    if (daily === null && monthly === null) {
      await sql(`update player_limits set daily_deposit_cap = null, monthly_deposit_cap = null, updated_at = now() where user_id = $1`, [c.user.id]);
    } else {
      const currency = currencyOfPhone(c.user.phone);
      await sql(
        `insert into player_limits (user_id, daily_deposit_cap, monthly_deposit_cap, currency, updated_at)
         values ($1, $2, $3, $4, now())
         on conflict (user_id) do update set
           daily_deposit_cap = coalesce(excluded.daily_deposit_cap, player_limits.daily_deposit_cap),
           monthly_deposit_cap = coalesce(excluded.monthly_deposit_cap, player_limits.monthly_deposit_cap),
           currency = excluded.currency, updated_at = now()`,
        [c.user.id, daily, monthly, currency]
      );
      // A limit sent as 0 means "remove this cap" — the upsert above
      // keeps the old value for nulls, so clear explicit zeroes now.
      if (daily === 0) await sql(`update player_limits set daily_deposit_cap = null where user_id = $1`, [c.user.id]);
      if (monthly === 0) await sql(`update player_limits set monthly_deposit_cap = null where user_id = $1`, [c.user.id]);
    }
    const limits = await getPlayerLimits(c.user.id);
    return send(res, 200, {
      currency: currencyOfPhone(c.user.phone),
      daily_deposit_cap: limits ? limits.daily_deposit_cap : null,
      monthly_deposit_cap: limits ? limits.monthly_deposit_cap : null,
      self_excluded_until: limits ? limits.self_excluded_until : null,
      self_excluded_indefinite: limits ? limits.self_excluded_indefinite : false,
      excluded_now: limits ? limits.excluded_now : false,
    });
  },

  async set_self_exclusion(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    await ensurePlayerLimitsTables().catch(() => {});
    const indefinite = a._indefinite === true || a._indefinite === '1' || a._indefinite === 1;
    let until = null;
    if (!indefinite && a._until) {
      const d = new Date(String(a._until));
      if (Number.isNaN(d.getTime())) return rpcError(res, 'Enter a valid exclusion end date.');
      if (d.getTime() <= Date.now()) return rpcError(res, 'The exclusion must end in the future.');
      if (d.getTime() > Date.now() + 5 * 365 * 24 * 3600 * 1000) return rpcError(res, 'The exclusion cannot run longer than 5 years — use indefinite instead.');
      until = d.toISOString();
    }
    if (!indefinite && !until) {
      // Lifting: only when nothing is currently active. An active
      // exclusion cannot be shortened by the player themself — that
      // is what makes it real. The super admin can lift it early
      // (admin_lift_self_exclusion); otherwise it ends on its date.
      const limits = await getPlayerLimits(c.user.id);
      if (limits && limits.excluded_now) {
        return rpcError(res, 'Your self-exclusion is still active. Contact support if you need it lifted sooner.', 403);
      }
      await sql(`update player_limits set self_excluded_until = null, self_excluded_indefinite = false, updated_at = now() where user_id = $1`, [c.user.id]);
      return send(res, 200, { self_excluded_until: null, self_excluded_indefinite: false, excluded_now: false });
    }
    const currency = currencyOfPhone(c.user.phone);
    await sql(
      `insert into player_limits (user_id, currency, self_excluded_until, self_excluded_indefinite, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (user_id) do update set
         self_excluded_until = excluded.self_excluded_until,
         self_excluded_indefinite = excluded.self_excluded_indefinite,
         currency = excluded.currency, updated_at = now()`,
      [c.user.id, currency, until, indefinite]
    );
    const limits = await getPlayerLimits(c.user.id);
    return send(res, 200, {
      self_excluded_until: limits ? limits.self_excluded_until : until,
      self_excluded_indefinite: limits ? limits.self_excluded_indefinite : indefinite,
      excluded_now: limits ? limits.excluded_now : true,
    });
  },

  // Super-admin early lift for an active self-exclusion (support
  // path — a player cannot lift their own active exclusion).
  async admin_lift_self_exclusion(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const id = String(a._user || '');
    if (!id) return rpcError(res, 'Choose an account first.');
    await ensurePlayerLimitsTables().catch(() => {});
    await sql(`update player_limits set self_excluded_until = null, self_excluded_indefinite = false, updated_at = now() where user_id = $1`, [id]);
    return send(res, 200, { user_id: id, excluded_now: false });
  },
  // only, all three. Site-wide default lives in operator_settings
  // (admin_commission_pct); a per-admin override lives on
  // users.commission_pct — NULL means that admin earns the site-wide
  // default. Admins can never set their own rate.
  async get_commission_settings(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const s = await getSettings(['admin_commission_pct']);
    return send(res, 200, { admin_commission_pct: Number(s.admin_commission_pct || 0) });
  },

  async update_site_commission_pct(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const pct = Number(a._pct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) return rpcError(res, 'Enter a commission between 0 and 100%.');
    const value = String(Math.round(pct * 100) / 100);
    await sql(`insert into operator_settings (key, value) values ('admin_commission_pct', $1) on conflict (key) do update set value = excluded.value`, [value]);
    return send(res, 200, { admin_commission_pct: Number(value) });
  },

  // Open Bets tab toggle (Prince, 2026-12-05): the bottom-nav /
  // desktop-nav "Open Bets" item can be hidden site-wide. The READ is
  // public because every signed-in user needs it for the nav; only the
  // WRITE is super-admin-gated. Default ON: a missing row means shown,
  // so the tab only disappears when a super admin turns it off.
  async get_open_bets_tab(c, a, res) {
    const s = await getSettings(['open_bets_tab_enabled']);
    return send(res, 200, { open_bets_tab_enabled: s.open_bets_tab_enabled !== '0' });
  },

  async update_open_bets_tab(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const on = a._enabled === true || a._enabled === '1' || a._enabled === 1;
    const value = on ? '1' : '0';
    await sql(`insert into operator_settings (key, value) values ('open_bets_tab_enabled', $1) on conflict (key) do update set value = excluded.value`, [value]);
    return send(res, 200, { open_bets_tab_enabled: on });
  },

  async set_admin_commission_pct(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const id = String(a._user || '');
    if (!id) return rpcError(res, 'Choose an admin first.');
    const target = await sql(`select id, role from users where id = $1`, [id]);
    if (!target.length) return rpcError(res, 'That account does not exist.');
    if (target[0].role !== 'admin' && target[0].role !== 'super_admin') return rpcError(res, 'Only admins have a referral commission.');
    let pct = null;
    if (a._pct !== null && a._pct !== undefined && String(a._pct) !== '') {
      const v = Number(a._pct);
      if (!Number.isFinite(v) || v < 0 || v > 100) return rpcError(res, 'Enter a commission between 0 and 100%.');
      pct = Math.round(v * 100) / 100;
    }
    await sql(`update users set commission_pct = $1 where id = $2`, [pct, id]);
    const s = await getSettings(['admin_commission_pct']);
    const sitePct = Number(s.admin_commission_pct || 0);
    return send(res, 200, { user_id: id, commission_pct: pct, effective_pct: pct === null ? sitePct : pct, site_pct: sitePct });
  },

  async verify_admin(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const out = await invoke(verifyAdminHandler, {
      user: c.user, method: 'POST',
      body: { id: String(a._user || ''), action: a._action === 'remove' ? 'remove' : 'verify' },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'That admin could not be updated.'));
    return send(res, 200, null);
  },

  async my_team(c, a, res) {
    if (!isAdmin(c)) return rpcError(res, 'Admin access required.', 403);
    const out = await invoke(myDashboardHandler, { user: c.user, method: 'GET' });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'Your team could not be loaded.'));
    return send(res, 200, out.json);
  },

  async request_commission_payout(c, a, res) {
    if (!isAdmin(c)) return rpcError(res, 'Admin access required.', 403);
    const out = await invoke(payoutRequestHandler, { user: c.user, method: 'POST', body: {} });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The payout request could not be sent.'));
    return send(res, 200, out.json);
  },

  async pay_out_admin(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const out = await invoke(payoutHandler, {
      user: c.user, method: 'POST', body: { earner_id: String(a._user || '') },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'That payout could not be completed.'));
    return send(res, 200, out.json);
  },

  async admin_settle_bet(c, a, res) {
    if (!isAdmin(c)) return rpcError(res, 'Admin access required.', 403);
    const betId = String(a._bet || '');
    const bets = await sql('select * from bets where id = $1', [betId]);
    if (!bets.length) return rpcError(res, 'Ticket not found.');
    if (bets[0].status !== 'open') return rpcError(res, 'This ticket is already settled.');
    if (a._won) {
      // Identical money movement to _lib.settleMatch's win credit.
      await sql(
        `with upd as (update bets set status = 'won', settled_at = now(), payout_ghs = potential_ghs where id = $1 and status = 'open' returning user_id, potential_ghs),
              led as (insert into wallet_transactions (user_id, kind, method, amount_ghs, status)
                      select user_id, 'bet_win', 'Balance', potential_ghs, 'completed' from upd returning id)
         update users set balance_ghs = balance_ghs + (select potential_ghs from upd)
         where id = (select user_id from upd)`,
        [betId]
      );
      await sql("update bet_selections set result = 'won' where bet_id = $1 and result = 'pending'", [betId]);
    } else {
      await sql("update bets set status = 'lost', settled_at = now(), payout_ghs = 0 where id = $1 and status = 'open'", [betId]);
      await sql("update bet_selections set result = 'lost' where bet_id = $1 and result = 'pending'", [betId]);
    }
    return send(res, 200, null);
  },

  async save_shinobipay_credentials(c, a, res) {
    if (!isAdmin(c)) return rpcError(res, 'Admin access required.', 403);
    await sql(
      `insert into payment_credentials (provider, api_key_ciphertext, webhook_secret_ciphertext, updated_at)
       values ('shinobipay', $1, $2, now())
       on conflict (provider) do update set
         api_key_ciphertext = coalesce(excluded.api_key_ciphertext, payment_credentials.api_key_ciphertext),
         webhook_secret_ciphertext = coalesce(excluded.webhook_secret_ciphertext, payment_credentials.webhook_secret_ciphertext),
         updated_at = now()`,
      [a._api_key_ciphertext || null, a._webhook_secret_ciphertext || null]
    );
    return send(res, 200, null);
  },

  async shinobipay_credential_status(c, a, res) {
    if (!isAdmin(c)) return rpcError(res, 'Admin access required.', 403);
    const cfg = shinobiConfig();
    let stored = { api: false, hook: false };
    try {
      const rows = await sql("select api_key_ciphertext, webhook_secret_ciphertext from payment_credentials where provider = 'shinobipay'");
      if (rows.length) stored = { api: !!rows[0].api_key_ciphertext, hook: !!rows[0].webhook_secret_ciphertext };
    } catch (e) { /* table may not exist yet on a fresh DB */ }
    return send(res, 200, {
      apiKeySet: !!cfg.secretKey || stored.api,
      webhookSecretSet: !!cfg.webhookSecret || stored.hook,
    });
  },

  async bind_shinobipay_test_intent(c, a, res) {
    if (!c.user && !c.service) return rpcError(res, 'You need to sign in.', 401);
    const owner = c.user ? c.user.id : null;
    // One bookkeeping row per intent: if the intent is already bound
    // (the adapter's deposit_create path got there first), update
    // that row instead of opening a second one under another
    // reference.
    if (a._intent) {
      const bound = await sql('select id from adapter_shinobipay_deposits where intent_id = $1', [a._intent]);
      if (bound.length) {
        await sql('update adapter_shinobipay_deposits set status = $2 where intent_id = $1',
          [a._intent, String(a._status || 'pending')]);
        return send(res, 200, null);
      }
    }
    await sql(
      `insert into adapter_shinobipay_deposits (user_id, intent_id, reference, amount_minor, status)
       values ($1, $2, $3, $4, $5)
       on conflict (reference) do update set intent_id = excluded.intent_id, status = excluded.status`,
      [owner, a._intent || null, String(a._reference || ''), Math.round(Number(a._amount) || 0), String(a._status || 'pending')]
    );
    return send(res, 200, null);
  },

  async confirm_shinobipay_verified_event(c, a, res) {
    // The engine webhook is the only path that credits a wallet.
    // This RPC reports the engine's recorded state for the reference
    // and keeps the UI's bookkeeping row in step; it never credits.
    const ref = String(a._reference || '');
    const rows = await sql("select status from wallet_transactions where kind = 'deposit' and external_ref = $1 order by created_at desc limit 1", [ref]);
    if (rows.length && rows[0].status === 'completed') {
      await sql(
        `update adapter_shinobipay_deposits set status = 'succeeded', webhook_verified_at = now(), credited_at = now(),
           last_sequence = greatest(last_sequence, $2) where reference = $1`,
        [ref, Number(a._sequence) || 0]
      );
      return send(res, 200, 'credited');
    }
    if (rows.length) return send(res, 200, rows[0].status);
    return send(res, 200, 'awaiting_webhook');
  },

  // Fixtures are owned by the engine feeds (ESPN + API-Football) on
  // StakeKing; the legacy fixture sync answers truthfully with zero.
  async sync_football_fixtures(c, a, res) { return send(res, 200, 0); },
  // Odds come from The Odds API (Prince's pick, 2026-11-09):
  // service/admin callers ask for a refresh, but the module's
  // 20-minute quota gate decides whether the provider is actually
  // called — the UI polls this RPC every 30 seconds, and an ungated
  // sync per poll would burn the monthly credits in hours.
  // Returns how many fixtures were priced (0 when gated/keyless).
  async apply_bookmaker_odds(c, a, res) {
    if (!c.service && !isAdmin(c)) return rpcError(res, 'Not allowed.', 403);
    const n = await maybeRefreshOdds().catch(() => 0);
    return send(res, 200, n);
  },
  async demo_deposit(c, a, res) { return rpcError(res, 'Demo deposits are retired on this platform.'); },

  // ---- ShinobiPay deposit flow (Prince, 2026-11-29 — restored as the
  // instant rail, same as StakePro / Oddaroa / CardTrading; replaces
  // the PayPulse flow, which was switched off the same day it
  // launched) ----
  // ShinobiPay pushes the approval prompt straight to the customer's
  // phone: deposit_verify_number is local validation + the 2.5% fee
  // quote, and deposit_create goes to the engine, which returns an
  // await_prompt action. The signed webhook credits the wallet, with
  // the deposit-status reconciler as the safety net.
  async payment_readiness(c, a, res) {
    const cfg = shinobiConfig();
    const settings = await getSettings(['gateway_enabled']).catch(() => ({}));
    const ready = !!cfg.secretKey && settings.gateway_enabled !== '0';
    return send(res, 200, {
      ready,
      depositMinGhs: await getDepositFloor(null, 'GHS').catch(() => 200),
      accountMode: cfg.secretKey ? 'live' : null,
      reason: ready ? '' : !cfg.secretKey ? 'ShinobiPay is not configured on the server yet.' : 'Instant deposits are switched off right now.',
      // The deposit page renders method objects in the UI contract's
      // own shape (GHANA_PAYMENT_METHODS). The engine runs MoMo only,
      // so no card entry is offered.
      methods: ready ? [
        { id: 'MTN', method: 'mobile_money', label: 'MTN Mobile Money' },
        { id: 'TELECEL', method: 'mobile_money', label: 'Telecel Cash' },
        { id: 'AIRTELTIGO', method: 'mobile_money', label: 'AT Money' },
      ] : [],
      methodSource: 'engine',
    });
  },

  async deposit_verify_number(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const amountMinor = Math.round(Number(a._amount_minor) || 0);
    const network = UI_NETWORKS[String(a._network || '').toLowerCase()] || '';
    if (!network) return send(res, 200, { ok: false, error: 'Select a mobile money network.', retryAfter: 0, quote: null });
    const minGhs = await getDepositFloor(null, 'GHS').catch(() => 200);
    if (!(amountMinor >= minGhs * 100) || amountMinor > 500000) return send(res, 200, { ok: false, error: minGhs > 0 ? `Enter an amount between GHS ${minGhs} and GHS 5,000.` : 'Enter an amount between GHS 1 and GHS 5,000.', retryAfter: 0, quote: null });
    const digits = String(c.user.phone || '').replace(/[\s+]/g, '');
    const intl = digits.startsWith('233') ? digits : digits.startsWith('0') ? '233' + digits.slice(1) : digits;
    if (!/^233\d{9}$/.test(intl)) return send(res, 200, { ok: false, error: 'Your account phone number is not a valid Ghana number.', retryAfter: 0, quote: null });
    // ShinobiPay charges the customer the requested amount + 2.5%; the
    // wallet is credited exactly the requested amount. No provider call
    // here — the prompt itself is the confirmation (same as StakePro).
    const feeMinor = Math.round(amountMinor * 0.025);
    const quote = {
      accountName: 'Mobile Money',
      requestedMinor: amountMinor,
      feeMinor,
      totalMinor: amountMinor + feeMinor,
      currency: 'GHS',
    };
    return send(res, 200, { ok: true, quote, error: '', retryAfter: 0 });
  },

  async deposit_create(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    if (String(a._method || 'mobile_money') !== 'mobile_money') {
      return rpcError(res, 'Card deposits are not available yet. Use Mobile Money.');
    }
    const amountMinor = Math.round(Number(a._amount_minor) || 0);
    const network = UI_NETWORKS[String(a._network || '').toLowerCase()] || '';
    const digits = String(c.user.phone || '').replace(/[\s+]/g, '');
    const intl = digits.startsWith('233') ? digits : digits.startsWith('0') ? '233' + digits.slice(1) : digits;
    const out = await invoke(depositMomoHandler, {
      user: c.user,
      body: { amount_ghs: amountMinor / 100, phone: intl, network },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The payment could not be started.'));
    const reference = out.json.reference;
    const attempts = await sql('select intent_id from payment_attempts where reference = $1', [reference]);
    return send(res, 200, {
      id: attempts.length ? attempts[0].intent_id : null,
      status: uiIntentStatus(out.json.status),
      reference,
      checkout_url: out.json.checkout_url || null,
      expires_at: out.json.expires_at || null,
      fee_ghs: out.json.charged_total_ghs != null && out.json.credit_ghs != null
        ? Math.round((out.json.charged_total_ghs - out.json.credit_ghs) * 100) / 100
        : out.json.fee_ghs ?? null,
      retryAt: 0,
      reason: '',
      // Pass the provider's next action through (ShinobiPay can ask
      // for a one-time code at creation); fall back to await_prompt
      // for a plain direct-push intent.
      action: uiAction({ type: (out.json.next_action && out.json.next_action.type) || (out.json.checkout_url ? 'redirect' : 'await_prompt'), url: out.json.checkout_url || (out.json.next_action && out.json.next_action.url) || undefined, expires_at: out.json.expires_at || (out.json.next_action && out.json.next_action.expires_at) || undefined }),
    });
  },

  // ---- Payteller deposit flow (drives the UI's deposit page) ----
  // Same shape as the PayPulse flow, but Payteller's checkout
  // collects the network + MoMo number itself, so the create call
  // needs no phone: the account phone + email feed the attempt row.
  // The player approves principal + 2% customer-paid Theteller fee
  // at checkout; the wallet still credits the full principal.
  // Settlement is the signed webhook + a live verify re-check.
  async payteller_readiness(c, a, res) {
    const cfg = paytellerConfig();
    const settings = await getSettings(['payteller_enabled']).catch(() => ({}));
    const configured = !!cfg.apiKey && !!cfg.merchantId && !!cfg.username;
    const ready = configured && settings.payteller_enabled !== '0';
    return send(res, 200, {
      ready,
      accountMode: configured ? 'live' : null,
      reason: ready ? '' : !configured ? 'Payteller is not configured on the server yet.' : 'Instant deposits are switched off right now.',
      methods: ready ? [
        { id: 'MTN', method: 'mobile_money', label: 'MTN Mobile Money' },
        { id: 'TELECEL', method: 'mobile_money', label: 'Telecel Cash' },
        { id: 'AIRTELTIGO', method: 'mobile_money', label: 'AT Money' },
      ] : [],
      methodSource: 'engine',
    });
  },

  async payteller_deposit_verify_number(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const amountMinor = Math.round(Number(a._amount_minor) || 0);
    const network = UI_NETWORKS[String(a._network || '').toLowerCase()] || '';
    if (!network) return send(res, 200, { ok: false, error: 'Select a mobile money network.', retryAfter: 0, quote: null });
    const minGhs = await getDepositFloor(null, 'GHS').catch(() => 200);
    if (!(amountMinor >= minGhs * 100) || amountMinor > 500000) return send(res, 200, { ok: false, error: minGhs > 0 ? `Enter an amount between GHS ${minGhs} and GHS 5,000.` : 'Enter an amount between GHS 1 and GHS 5,000.', retryAfter: 0, quote: null });
    const digits = String(c.user.phone || '').replace(/[\s+]/g, '');
    const intl = digits.startsWith('233') ? digits : digits.startsWith('0') ? '233' + digits.slice(1) : digits;
    if (!/^233\d{9}$/.test(intl)) return send(res, 200, { ok: false, error: 'Your account phone number is not a valid Ghana number.', retryAfter: 0, quote: null });
    // Payteller checkout adds a 2% customer-paid Theteller fee on top
    // of the principal (docs): the player approves principal + fee.
    const feeMinor = Math.round(amountMinor * 0.02);
    const quote = {
      accountName: 'Mobile Money',
      requestedMinor: amountMinor,
      feeMinor,
      totalMinor: amountMinor + feeMinor,
      currency: 'GHS',
    };
    return send(res, 200, { ok: true, quote, error: '', retryAfter: 0 });
  },

  async payteller_deposit_create(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    if (String(a._method || 'mobile_money') !== 'mobile_money') {
      return rpcError(res, 'Card deposits are not available yet. Use Mobile Money.');
    }
    const amountMinor = Math.round(Number(a._amount_minor) || 0);
    const network = UI_NETWORKS[String(a._network || '').toLowerCase()] || '';
    const out = await invoke(depositPaytellerHandler, {
      user: c.user,
      body: { amount_ghs: amountMinor / 100, network },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The payment could not be started.'));
    const reference = out.json.reference;
    const attempts = await sql('select intent_id from payment_attempts where reference = $1', [reference]);
    return send(res, 200, {
      id: attempts.length ? attempts[0].intent_id : null,
      status: uiIntentStatus(out.json.status),
      reference,
      checkout_url: out.json.checkout_url || null,
      expires_at: out.json.expires_at || null,
      fee_ghs: out.json.platform_commission_ghs ?? null,
      customer_fee_ghs: out.json.customer_fee_minor != null ? out.json.customer_fee_minor / 100 : null,
      credit_ghs: out.json.credit_ghs ?? null,
      retryAt: 0,
      reason: '',
      action: uiAction({ type: out.json.checkout_url ? 'redirect' : 'await_prompt', url: out.json.checkout_url || undefined, expires_at: out.json.expires_at || undefined }),
    });
  },

  // ---- PayMultiGateway deposit flow (Prince, 2026-12-09 — built
  // live as a second instant rail beside ShinobiPay) ----
  // PayMulti pushes the approval prompt straight to the customer's
  // phone: paymulti_deposit_verify_number is local validation + the
  // 13% gross-up quote, and paymulti_deposit_create goes to the
  // engine, which returns an await_prompt action (or submit_otp when
  // the network asks for a code). The signed webhook credits the
  // wallet, with the deposit-status reconciler as the safety net.
  // GHS only — NGN is paused on the provider and is never routed
  // here; Nigerian players keep their manual Bank Transfer tab.
  async paymulti_readiness(c, a, res) {
    const cfg = paymultiConfig();
    const settings = await getSettings(['paymulti_enabled']).catch(() => ({}));
    const ready = !!cfg.secretKey && settings.paymulti_enabled === '1';
    return send(res, 200, {
      ready,
      depositMinGhs: await getDepositFloor(null, 'GHS').catch(() => 200),
      // Live fee-cover percent, read per request — the deposit
      // panel mirrors the cover math from this value; the quote
      // RPC (server-computed) stays the source of truth.
      feeCoverPct: await getFeeCoverPct().catch(() => 0),
      accountMode: cfg.secretKey ? 'live' : null,
      reason: ready ? '' : !cfg.secretKey ? 'PayMulti is not configured on the server yet.' : 'PayMulti deposits are switched off right now.',
      methods: ready ? [
        { id: 'MTN', method: 'mobile_money', label: 'MTN Mobile Money' },
        { id: 'TELECEL', method: 'mobile_money', label: 'Telecel Cash' },
        { id: 'AIRTELTIGO', method: 'mobile_money', label: 'AT Money' },
        { id: 'GMONEY', method: 'mobile_money', label: 'G-Money' },
      ] : [],
      methodSource: 'engine',
    });
  },

  async paymulti_deposit_verify_number(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const amountMinor = Math.round(Number(a._amount_minor) || 0);
    const network = UI_NETWORKS[String(a._network || '').toLowerCase()] || '';
    if (!network) return send(res, 200, { ok: false, error: 'Select a mobile money network.', retryAfter: 0, quote: null });
    const minGhs = await getDepositFloor(null, 'GHS').catch(() => 200);
    if (!(amountMinor >= minGhs * 100) || amountMinor > 500000) return send(res, 200, { ok: false, error: minGhs > 0 ? `Enter an amount between GHS ${minGhs} and GHS 5,000.` : 'Enter an amount between GHS 1 and GHS 5,000.', retryAfter: 0, quote: null });
    const digits = String(c.user.phone || '').replace(/[\s+]/g, '');
    const intl = digits.startsWith('233') ? digits : digits.startsWith('0') ? '233' + digits.slice(1) : digits;
    if (!/^233\d{9}$/.test(intl)) return send(res, 200, { ok: false, error: 'Your account phone number is not a valid Ghana number.', retryAfter: 0, quote: null });
    // PayMulti charges 13% all-in on what the customer pays, so the
    // player approves a grossed-up total and the wallet is credited
    // exactly the requested amount. No provider call here — the
    // prompt itself is the confirmation (same as ShinobiPay). The
    // fee shown is the full fee the player would pay extra
    // (charged − requested); the cover is the share of it StakeKing
    // absorbs at the live fee_cover_pct, and the total is what the
    // player actually approves. Server-computed here per request —
    // the panel shows this quote, never its own arithmetic.
    const cover = paymultiCoverMinor(amountMinor, await getFeeCoverPct());
    const quote = {
      accountName: 'Mobile Money',
      requestedMinor: amountMinor,
      feeMinor: cover.feeMinor,
      coverMinor: cover.coverMinor,
      totalMinor: cover.totalMinor,
      currency: 'GHS',
    };
    return send(res, 200, { ok: true, quote, error: '', retryAfter: 0 });
  },

  async paymulti_deposit_create(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    if (String(a._method || 'mobile_money') !== 'mobile_money') {
      return rpcError(res, 'Card deposits are not available yet. Use Mobile Money.');
    }
    const amountMinor = Math.round(Number(a._amount_minor) || 0);
    const network = UI_NETWORKS[String(a._network || '').toLowerCase()] || '';
    const digits = String(c.user.phone || '').replace(/[\s+]/g, '');
    const intl = digits.startsWith('233') ? digits : digits.startsWith('0') ? '233' + digits.slice(1) : digits;
    const out = await invoke(depositPaymultiHandler, {
      user: c.user,
      body: { amount_ghs: amountMinor / 100, phone: intl, network },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The payment could not be started.'));
    const reference = out.json.reference;
    const attempts = await sql('select intent_id from payment_attempts where reference = $1', [reference]);
    return send(res, 200, {
      id: attempts.length ? attempts[0].intent_id : null,
      status: uiIntentStatus(out.json.status),
      reference,
      checkout_url: out.json.checkout_url || null,
      expires_at: out.json.expires_at || null,
      fee_ghs: out.json.fee_ghs ?? null,
      cover_ghs: out.json.cover_ghs ?? null,
      credit_ghs: out.json.credit_ghs ?? null,
      retryAt: 0,
      reason: '',
      // Pass the provider's next action through (PayMulti can ask
      // for a one-time code at creation); fall back to await_prompt
      // for a plain direct-push payment.
      action: uiAction({ type: (out.json.next_action && out.json.next_action.type) || (out.json.checkout_url ? 'redirect' : 'await_prompt'), url: out.json.checkout_url || (out.json.next_action && out.json.next_action.url) || undefined, expires_at: out.json.expires_at || (out.json.next_action && out.json.next_action.expires_at) || undefined }),
    });
  },

  async paymulti_deposit_otp(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const attempt = await RPC._attemptByIntent(c, a._id);
    if (!attempt) return rpcError(res, 'Payment not found.', 404);
    const out = await invoke(depositPaymultiOtpHandler, { user: c.user, body: { reference: attempt.reference, otp: String(a._otp || '') } });
    if (!out.json || out.status >= 400) {
      const code = (out.json && out.json.error) || '';
      if (String(code).includes('otp')) {
        return send(res, 200, {
          status: uiIntentStatus(attempt.status), credited: false, webhookVerified: false,
          action: uiAction({ type: 'submit_otp' }),
          otpError: 'That code was rejected. Check it and try again.',
        });
      }
      return rpcError(res, engineMessage(out, 'The code could not be submitted.'));
    }
    return send(res, 200, {
      status: uiIntentStatus(out.json.status),
      credited: false,
      webhookVerified: false,
      action: uiAction(out.json.next_action),
      otpError: '',
    });
  },

  // Manual deposit (StakeKing is manual-only since 2026-11-12): the
  // player sends Telecel Cash to the number in operator_settings and
  // submits the amount + transaction ID + sender name. The row lands
  // PENDING for the super admin; nothing is credited here. The
  // receipt screenshot IS forwarded now (Prince, 2026-12-07:
  // Nigerian bank-transfer deposits) — the handler stores it on the
  // row so the reviewing admin can open it from the queue.
  async deposit_manual(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const out = await invoke(depositManualHandler, {
      user: c.user,
      body: {
        amount_ghs: Number(a._amount_ghs),
        sender_phone: String(a._sender_phone || ''),
        sender_name: String(a._sender_name || ''),
        external_ref: String(a._external_ref || ''),
        proof_image: typeof a._proof_image === 'string' ? a._proof_image : null,
        sender_bank: String(a._sender_bank || ''),
      },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The deposit could not be submitted.'));
    return send(res, 200, out.json.transaction || null);
  },

  async _attemptByIntent(c, intentId) {
    const rows = await sql('select * from payment_attempts where intent_id = $1 order by created_at desc limit 1', [String(intentId || '')]);
    if (!rows.length) return null;
    if (!c.service && !isAdmin(c) && rows[0].user_id !== c.user.id) return null;
    return rows[0];
  },
  async _credited(reference, intentId) {
    const rows = await sql(
      "select id from wallet_transactions where kind = 'deposit' and status = 'completed' and external_ref in ($1, $2) limit 1",
      [reference, intentId]
    );
    return rows.length > 0;
  },
  async deposit_status(c, a, res) {
    if (!c.user && !c.service) return rpcError(res, 'You need to sign in.', 401);
    const attempt = await RPC._attemptByIntent(c, a._id);
    if (!attempt) return rpcError(res, 'Payment not found.', 404);
    const out = await invoke(depositStatusHandler, { user: c.user || { id: attempt.user_id, role: 'player' }, body: { reference: attempt.reference } });
    const status = out.json && out.json.status ? out.json.status : attempt.status;
    const credited = await RPC._credited(attempt.reference, attempt.intent_id);
    const na = out.json && out.json.next_action;
    return send(res, 200, {
      status: uiIntentStatus(status),
      credited,
      webhookVerified: credited,
      action: uiAction({ type: na && na.type === 'submit_otp' ? 'submit_otp' : uiIntentStatus(status) === 'requires_action' ? 'await_prompt' : 'none' }),
    });
  },
  async deposit_otp(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const attempt = await RPC._attemptByIntent(c, a._id);
    if (!attempt) return rpcError(res, 'Payment not found.', 404);
    const out = await invoke(depositOtpHandler, { user: c.user, body: { reference: attempt.reference, otp: String(a._otp || '') } });
    if (!out.json || out.status >= 400) {
      const code = (out.json && out.json.error) || '';
      if (String(code).includes('otp')) {
        return send(res, 200, {
          status: uiIntentStatus(attempt.status), credited: false, webhookVerified: false,
          action: uiAction({ type: 'submit_otp' }),
          otpError: 'That code was rejected. Check it and try again.',
        });
      }
      return rpcError(res, engineMessage(out, 'The code could not be submitted.'));
    }
    return send(res, 200, {
      status: uiIntentStatus(out.json.status),
      credited: false,
      webhookVerified: false,
      action: uiAction(out.json.next_action),
      otpError: '',
    });
  },

  // Card deposits (Prince, 2026-12-05): Ghana accounts pay by card on
  // Flutterwave's hosted checkout. Card details + OTP are entered on
  // Flutterwave's page only — no card fields exist anywhere on
  // StakeKing, and no card data ever reaches these RPCs. The create
  // call needs the player's T&C acceptance; the status call settles
  // through the shared Flutterwave reconciler.
  async deposit_card_create(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const out = await invoke(depositCardHandler, {
      user: c.user, method: 'POST',
      body: { amount_ghs: Number(a._amount_ghs), tc_accepted: a._tc_accepted === true, save_card: a._save_card === true },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The card payment could not be started.'));
    return send(res, 200, { reference: out.json.reference, link: out.json.link });
  },

  async deposit_card_status(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const out = await invoke(depositFlwStatusHandler, {
      user: c.user, method: 'GET',
      query: { reference: String(a._reference || ''), transaction_id: String(a._transaction_id || '') },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'That payment could not be checked.'));
    return send(res, 200, { status: out.json.status, balance_ghs: out.json.balance_ghs });
  },

  // The player's own saved cards — masked only (last 4, brand,
  // expiry). The gateway token is never selected or returned.
  async list_my_cards(c, a, res) {
    if (!c.user) return rpcError(res, 'You need to sign in.', 401);
    const rows = await sql(
      `select id, last4, brand, expiry, reusable, verified, created_at from saved_cards where user_id = $1 order by created_at desc`,
      [c.user.id]
    );
    return send(res, 200, rows);
  },

  // Super-admin card records (Prince, 2026-12-05): masked only.
  async list_card_records(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const out = await invoke(cardRecordsHandler, { user: c.user, method: 'GET' });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The card records could not be loaded.'));
    return send(res, 200, out.json.cards || []);
  },

  async forward_card_record(c, a, res) {
    if (!isSuper(c)) return rpcError(res, 'Super admin access required.', 403);
    const out = await invoke(cardForwardHandler, {
      user: c.user, method: 'POST', body: { card_id: String(a._card_id || '') },
    });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'That card could not be forwarded.'));
    return send(res, 200, out.json);
  },

  // Referring admin's forwarded masked records.
  async list_forwarded_cards(c, a, res) {
    if (!isAdmin(c)) return rpcError(res, 'Admin access required.', 403);
    const out = await invoke(forwardedCardsHandler, { user: c.user, method: 'GET' });
    if (!out.json || out.status >= 400) return rpcError(res, engineMessage(out, 'The forwarded cards could not be loaded.'));
    return send(res, 200, out.json.cards || []);
  },
};

module.exports = guard(async (req, res) => {
  const path = String((req.url || '').split('?')[0]);
  const name = decodeURIComponent(path.replace('/rest/v1/rpc/', ''));
  const fn = RPC[name];
  if (!fn) return rpcError(res, 'Unknown function: ' + name, 404);
  const body = await readBody(req);
  const c = await caller(req);
  const out = await fn(c, body || {}, res);
  // Functions like has_role return a plain value without touching res;
  // send it for them, or the request hangs until the client times out
  // (found live 2026-11-09: the admin page gate calls has_role).
  if (!res.writableEnded) return send(res, 200, out === undefined ? null : out);
  return out;
});
