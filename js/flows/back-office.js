/* ─────────────────────────────────────────────────────────────
   Client Back Office — the merchant-ops surface. Lists every payment
   made this session (from either flow), lets an SE drill into one and
   fire refunds against its captured FX position.

   Two sub-views, tracked module-locally so a tab-switch away and back
   restores exactly where the SE was (the locked left-panel persistence
   rule): a LIST of payment tiles, and a DETAIL view of one payment with
   its refund form.

   Right-panel choreography (reuses the shared engine-room panels — the
   panel doesn't care who initiated the call; only paints while this tab
   is the active left view, mirroring webhooks.js's guard):
     · hover a tile   → prepared  GET  /v1/payments/{id}   (Request)
     · click a tile   → fires it, shows the payment object  (Response)
     · open/edit form → prepared  POST /v1/refunds, live    (Request)
     · fire refund    → response + REFUND_COMPLETED card     (Response, Webhooks)
     · customer view  → GET /v1/customers/{id}, the saved-cards list, and the
                        original POST /v1/customers beat (customer-beat.js)
     · click a payout → GET /v1/payouts/{id} (the merchant site's withdrawals —
                        ledger kind 'payout'; the other side of a deposit)

   Amounts follow the product-wide convention: 3-letter ISO code, no
   currency symbol (matches the API and the checkout tile).

   Ground rules this file keeps:
     · Everything painted is escaped (ui.js esc) — ledger entries carry
       Rapyd/webhook data and the customer name is SE-typed.
     · Every call about a payment is signed with the env + MID that CREATED
       it (entry.env / entry.profile), never whatever is selected now.
     · Webhooks shown here are display-only; state is settled by ledger.js,
       which trusts only verified events or its own Retrieve Payment.
     · One idempotency key per logical refund/charge (see the Actions block).
   ───────────────────────────────────────────────────────────── */

import { resolveTag, httpCtx } from '../tags/resolve.js';
import { state } from '../state.js';
import { VERTICALS } from '../verticals.js';
import {
  createRefund, createDirectPayment, retrievePayment, retrieveCustomer, retrievePayout, fetchWebhooksBatch,
  newIdempotencyKey, newReference,
} from '../api.js';
import { profileEwallet } from '../profiles.js';
import { renderJSONView } from '../json-view.js';
import { setActiveTab, esc } from '../ui.js';
import { headersHTML, fillSignature, newSaltTimestamp } from '../signing.js';
import { classify, isTrusted } from '../classify.js';
import { brandLabel, currencyDecimals, validAmount } from '../sync.js';
import { eventCardHTML } from '../webhooks.js';
import { setPanel } from '../engine/sequence.js';
import {
  getLedger, getEntry, subscribeLedger, recordPayment, recordRefund, updateRefund,
  setPaymentId, updateStatus, applyPaymentObject, applyPayoutObject, walletBalances, refundedTotals,
  refreshPayment,
} from '../ledger.js';
import * as customers from '../customers.js';
import {
  beatRecord, beatCreatedAt, customerRequestCardHTML, customerResponseCardHTML,
  fillCustomerSignature,
} from '../customer-beat.js';

const $ = (s, r = document) => r.querySelector(s);

/* ── module-local navigation + form state ─────────────────── */
let view = 'list';        // 'list' | 'detail' | 'customer'
let detailRef = null;     // reference of the payment open in detail
let refundOpen = false;   // is the refund form expanded
let firing = false;       // a refund POST is in flight
let pendingRefundRef = null; // refund ref we're waiting to confirm
let lastHoverRef = null;  // avoids redundant GET-preview repaints on hover
let form = { amount: '', reason: '', route: null, scope: 'full' }; // route: 'customer'|'merchant'|null · scope: 'full'|'partial'
let refundWatchTimer = null;

/* Customer-on-file / MIT charge state (mirrors the refund form's pattern) */
let cofChargeRef = null;      // credential ref with the charge form open
let chargeForm = { amount: '' };
let chargeFiring = false;     // a MIT POST /v1/payments is in flight
let pendingChargeRef = null;  // payment reference we're waiting to confirm
// credential ref -> { ref, gate, declined } of its most recent MIT charge. The
// ledger entry behind `ref` decides the outcome, so a sync rejection and a
// later PAYMENT_FAILED both surface the notice (B07-Declined). `gate` marks a
// backend gate refusal (no notice); `declined: false` marks a sync rejection
// that never reached the issuer (auth, signature, validation) — neutral copy.
const lastChargeOutcome = new Map();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/* Round to the currency's ISO 4217 minor units (0 for JPY/KRW, 3 for KWD…)
   so a request body never carries more decimals than Rapyd accepts. */
const roundCur = (n, cur) => { const f = 10 ** currencyDecimals(cur); return Math.round((Number(n) || 0) * f) / f; };
const fmt = (n) => { const v = Number(n); return Number.isFinite(v) ? v.toFixed(2) : '—'; };
const moneyText = (n, cur) => `${fmt(n)} ${cur || ''}`.trim();
/** HTML-safe — every markup caller interpolates it directly (the currency
    can come from a payment object). Use moneyText for textContent. */
const money = (n, cur) => esc(moneyText(n, cur));
function pill(text, kind) { return `<span class="wh-pill ${esc(kind)}">${esc(text)}</span>`; }

function statusKind(status) {
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'failure';
  return 'pending';
}

/* "Visa ending 1111" — plain text (callers esc() it); the scheme name is
   sync.js's one brandLabel(), fed the settled payment_method type first. */
function cardLine(entry) {
  const s = entry.settled || {};
  const net = brandLabel(s.brand || entry.brand);
  const last4 = s.last4 || entry.last4;
  return last4 ? `${net} ending ${last4}` : net;
}

/** True FX = a distinct merchant settlement leg was captured. */
function isFx(entry) {
  const s = entry.settled || {};
  return s.merchant_requested_amount != null && !!s.merchant_requested_currency;
}

/* ── Left panel: wallet anchor (both views, reactive) ─────────
   A plain ledger: the balance (one figure per currency held) and how many
   payments were captured this session. No model tag / name / settlement
   line — the tile is an anchor, not a header. */
function renderWallet() {
  const el = $('#bo-wallet');
  if (!el) return;
  const bal = walletBalances();
  const curs = Object.keys(bal);
  const count = getLedger().filter((e) => e.kind !== 'payout' && e.status === 'completed').length;
  const payouts = getLedger().filter((e) => e.kind === 'payout' && e.status === 'completed').length;

  // Every currency held this session, one figure each at equal visual weight —
  // no "primary" currency, since a multi-currency wallet has no single headline.
  const rows = curs.length
    ? curs.map((c) => `<div class="bo-wallet-bal">${money(bal[c], c)}</div>`).join('')
    : `<div class="bo-wallet-bal">0.00</div>`;

  el.innerHTML = `
    <div class="bo-wallet-card">
      <div class="bo-wallet-ballabel">Wallet balance</div>
      <div class="bo-wallet-bals">${rows}</div>
      <div class="bo-wallet-meta">${count} payment${count === 1 ? '' : 's'}${payouts ? ` · ${payouts} payout${payouts === 1 ? '' : 's'}` : ''} this session</div>
    </div>`;
}

/* ── Left panel: LIST of payment tiles ────────────────────── */
/* Tile status in plain words (PL1, sentence case — A4 pills). Rapyd's raw
   codes (CLO, PAYMENT_COMPLETED, ERROR …) never reach these pills; they stay
   PL3 values in the engine room. Pure — returns { text, kind } for pill(). */
export function paymentTileStatus(entry) {
  if (entry.status === 'failed') return { text: 'Declined', kind: 'failure' };
  if (entry.status !== 'completed') return { text: 'Pending', kind: 'pending' };
  const t = refundedTotals(entry);
  if (t.count === 0 || t.refunded <= 0) return { text: 'Paid', kind: 'success' };
  if (t.remaining <= 0) return { text: 'Refunded', kind: 'mute' };
  return { text: 'Partly refunded', kind: 'pending' };
}

/* A withdrawal tile: sent, declined or still pending — never Rapyd's word. */
export function payoutTileStatus(entry) {
  if (entry.status === 'completed') return { text: 'Payout sent', kind: 'success' };
  if (entry.status === 'failed') return { text: 'Declined', kind: 'failure' };
  return { text: 'Pending', kind: 'pending' };
}

function eligibilityChip(entry) {
  const st = paymentTileStatus(entry);
  return pill(st.text, st.kind);
}

/* A withdrawal from the merchant site — money OUT of the wallet. Clicking it
   retrieves the payout (GET /v1/payouts/{id}); it has no refund detail view. */
function payoutTileHTML(entry) {
  const st = payoutTileStatus(entry);
  const status = pill(st.text, st.kind);
  const clickable = !!entry.payout_id;
  return `
    <div class="bo-tile payout ${clickable ? 'clickable-payout' : 'inert'}" data-payout-ref="${esc(entry.reference)}">
      <div class="bo-tile-main">
        <div class="bo-tile-ref">${esc(entry.reference)}</div>
        <div class="bo-tile-sub">${esc(entry.destination?.label || 'Card')} <span class="bo-mit-badge">${esc(entry.method_type || 'card payout')}</span></div>
      </div>
      <div class="bo-tile-amts">
        <div class="bo-tile-paid">− ${money(entry.amount, entry.currency)}</div>
      </div>
      <div class="bo-tile-status">${status}</div>
      ${clickable ? `<span class="bo-tile-chev">›</span>` : ''}
    </div>`;
}

function tileHTML(entry) {
  if (entry.kind === 'payout') return payoutTileHTML(entry);
  const v = VERTICALS[entry.vertical];
  const fx = isFx(entry);
  const s = entry.settled || {};
  const custAmt = s.original_amount ?? entry.amount;
  const custCur = s.currency || entry.currency;
  const clickable = entry.status === 'completed';
  const mit = entry.origin === 'backoffice';
  return `
    <div class="bo-tile ${clickable ? 'clickable' : 'inert'}" data-ref="${esc(entry.reference)}">
      <div class="bo-tile-main">
        <div class="bo-tile-ref">${esc(entry.reference)}</div>
        <div class="bo-tile-sub">${esc(cardLine(entry))}${fx ? ` <span class="bo-fx-badge">FX → ${esc(s.merchant_requested_currency)} · ${esc(entry.fixed_side || 'sell')}</span>` : ''}${mit ? ` <span class="bo-mit-badge">MIT · ${esc(entry.initiation_type || 'recurring')}</span>` : ''}${entry.aft ? ` <span class="bo-mit-badge aft">AFT</span>` : ''}</div>
      </div>
      <div class="bo-tile-amts">
        <div class="bo-tile-paid">${money(custAmt, custCur)}</div>
        ${fx ? `<div class="bo-tile-settled">→ ${money(s.merchant_requested_amount, s.merchant_requested_currency)}</div>` : ''}
      </div>
      <div class="bo-tile-status">${eligibilityChip(entry)}</div>
      ${clickable ? `<span class="bo-tile-chev">›</span>` : ''}
    </div>`;
}

function listHTML() {
  const entries = getLedger();
  return `
    <div class="bo-section-label">${entries.some((e) => e.kind === 'payout') ? 'Payments & payouts this session' : 'Payments this session'}</div>
    <div class="bo-tiles">${entries.map(tileHTML).join('')}</div>
    <div class="bo-list-note">Refunds are order-based — open a payment to refund it against its captured FX position.</div>`;
}

/* ── Left panel: DETAIL view of one payment ───────────────── */
function fmtWhen(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })} · ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function shortId(id) {
  if (!id) return '—';
  return id.length > 22 ? `${id.slice(0, 12)}…${id.slice(-6)}` : id;
}

/* Refunded X / Y as a progress bar — doubles as the visual completion state
   (accent while partial, green once fully refunded). */
function eligibilityBarHTML(t) {
  const pct = t.total > 0 ? Math.min(100, Math.round((t.refunded / t.total) * 100)) : 0;
  const full = t.remaining <= 0 && t.refunded > 0;
  return `
    <div class="bo-eligible ${full ? 'full' : ''}">
      <div class="bo-eligible-top">
        <span class="bo-eligible-amt">Refunded ${fmt(t.refunded)} / ${fmt(t.total)} ${esc(t.currency)}</span>
        <span class="bo-eligible-state">${full ? 'Fully refunded' : `${fmt(t.remaining)} ${esc(t.currency)} eligible`}</span>
      </div>
      <div class="bo-eligible-track"><div class="bo-eligible-fill" style="width:${pct}%"></div></div>
    </div>`;
}

function refundHistoryHTML(entry) {
  if (!entry.refunds.length) return '';
  // newest first, so the most recent action reads at the top
  const rows = [...entry.refunds].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
  return `
    <div class="bo-refund-tablewrap">
      <div class="bo-refund-tablehead">Refund history</div>
      <table class="bo-refund-table">
        <thead><tr><th>Status</th><th>Amount</th><th>Reason</th><th>When</th><th>Refund ID</th></tr></thead>
        <tbody>
          ${rows.map((r) => `
            <tr>
              <td>${pill(r.status, statusKind(r.status))}</td>
              <td class="bo-rt-amt">${r.amount != null ? money(r.amount, r.currency) : '—'}</td>
              <td class="bo-rt-reason" title="${esc(r.reason || '')}">${r.reason ? esc(r.reason) : '—'}</td>
              <td class="bo-rt-when">${fmtWhen(r.created_at)}</td>
              <td class="bo-rt-id"><code>${esc(shortId(r.refund_id))}</code></td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

/* The full refundable slice, expressed in the customer's currency (that's the
   basis refundedTotals() reports in). Exactly what's left — never the whole
   total again once something has been refunded. */
function fullCustomerRefundable(entry) {
  return refundedTotals(entry).remaining;
}
/* Same slice, converted into a given route's currency (customer or merchant). */
function fullRefundAmount(entry, route) {
  const custFull = fullCustomerRefundable(entry);
  const s = entry.settled || {};
  return route === 'merchant' && s.fx_rate ? roundCur(custFull * s.fx_rate, s.merchant_requested_currency) : custFull;
}

const guarTag = (guaranteed) => guaranteed
  ? `<span class="bo-guar yes">guaranteed</span>`
  : `<span class="bo-guar no">not guaranteed</span>`;

/* ── FULL refund: the two settlement routes ───────────────────
   Both routes return the whole order — they differ only in WHICH leg is
   contractually fixed. Whichever currency you denominate the refund in is the
   guaranteed leg; the converted leg floats with the rate at refund time. */
function fullRoutesHTML(entry) {
  const s = entry.settled || {};
  const fxr = s.fx_rate;
  const custCur = s.currency || entry.currency;
  const merchCur = s.merchant_requested_currency;
  const custFull = fullCustomerRefundable(entry);
  const wallet = money(roundCur(custFull * (fxr || 1), merchCur), merchCur); // debited from the wallet
  const out = money(custFull, custCur);                          // received by the customer
  const leg = (label, val, guaranteed) =>
    `<div class="bo-route-leg"><span>${label}</span><span class="bo-leg-val"><b>${val}</b>${guarTag(guaranteed)}</span></div>`;
  const card = (route, title, note, walletGuar, outGuar) => `
    <button type="button" class="bo-route ${form.route === route ? 'active' : ''}" data-route="${route}">
      <div class="bo-route-title">${title}</div>
      <div class="bo-route-note">${note}</div>
      <div class="bo-route-legs">
        ${leg('Leaves your wallet', wallet, walletGuar)}
        ${leg('Goes out to customer', out, outGuar)}
      </div>
    </button>`;
  return `
    <div class="bo-route-anchor">You received <b>${money(s.merchant_requested_amount, merchCur)}</b> for this order · rate 1 ${esc(custCur)} = ${fmt(fxr)} ${esc(merchCur)}</div>
    <div class="bo-routes">
      ${card('customer', 'Refund what they paid',
        'The customer is made whole in the currency they paid — your wallet debit floats with the rate.',
        /*wallet*/ false, /*out*/ true)}
      ${card('merchant', 'Refund what you received',
        'Your wallet is debited exactly what you settled — the customer may get back less than they paid.',
        /*wallet*/ true, /*out*/ false)}
    </div>`;
}

/* FULL refund, no FX — a single currency, nothing to choose. */
function fullSummaryHTML(entry) {
  const custCur = (entry.settled || {}).currency || entry.currency;
  const t = refundedTotals(entry);
  const custFull = fullCustomerRefundable(entry);
  return `<div class="bo-full-summary">Refunding the full <b>${money(custFull, custCur)}</b>${t.refunded > 0 ? ' remaining' : ''} back to the customer.</div>`;
}

/* ── PARTIAL refund: pick an amount, and (for FX) which currency of the
   order's pair to denominate it in. Only the two captured currencies are
   selectable — no third currency can be introduced at refund time. */
function partialFieldsHTML(entry) {
  const fx = isFx(entry);
  const s = entry.settled || {};
  const custCur = s.currency || entry.currency;
  const merchCur = s.merchant_requested_currency;
  const curControl = fx
    ? `<div class="co-fx-seg bo-refcur-seg" id="bo-refund-curseg">
         <button type="button" data-route="customer" class="${form.route === 'merchant' ? '' : 'active'}">${esc(custCur)}</button>
         <button type="button" data-route="merchant" class="${form.route === 'merchant' ? 'active' : ''}">${esc(merchCur)}</button>
       </div>`
    : `<span class="bo-refund-currency">${esc(custCur)}</span>`;
  return `
    <div class="bo-refund-field">
      <label>Amount</label>
      <div class="bo-refund-amtfield">
        <input type="text" inputmode="decimal" class="bo-refund-input" id="bo-refund-amount" value="${esc(form.amount)}" />
        ${curControl}
      </div>
    </div>
    ${fx ? `<div class="bo-partial-note">Only this order's pair — <b>${esc(custCur)}</b> or <b>${esc(merchCur)}</b> — can be refunded.</div>` : ''}`;
}

/* The Full / Partial scope toggle that sits at the top of the form. */
function scopeSegHTML() {
  const seg = (val, label) => `<button type="button" data-scope="${val}" class="${form.scope === val ? 'active' : ''}">${label}</button>`;
  return `<div class="co-fx-seg bo-scope-seg" id="bo-refund-scope">${seg('full', 'Full refund')}${seg('partial', 'Partial refund')}</div>`;
}

function refundFormHTML(entry) {
  const fx = isFx(entry);
  const scopeBody = form.scope === 'partial'
    ? partialFieldsHTML(entry)
    : (fx ? fullRoutesHTML(entry) : fullSummaryHTML(entry));
  return `
    <div class="bo-refund-form">
      <div class="bo-refund-formhead">Issue a refund</div>
      ${scopeSegHTML()}
      ${scopeBody}
      <div class="bo-refund-field">
        <label>Reason</label>
        <input type="text" class="bo-refund-input" id="bo-refund-reason" value="${esc(form.reason)}" placeholder="e.g. Faulty merchandise" />
      </div>
      <div class="bo-refund-actions">
        <button class="bo-refund-btn cancel" id="bo-refund-cancel">Cancel</button>
        <button class="bo-refund-btn safe" id="bo-refund-fire" ${firing ? 'disabled' : ''}>${firing ? 'Processing…' : 'Process refund'}</button>
      </div>
    </div>`;
}

function detailHTML(entry) {
  const v = VERTICALS[entry.vertical];
  const fx = isFx(entry);
  const s = entry.settled || {};
  const custAmt = s.original_amount ?? entry.amount;
  const custCur = s.currency || entry.currency;
  const t = refundedTotals(entry);
  const fullyRefunded = t.remaining <= 0 && t.refunded > 0;
  const statusBadge = fullyRefunded
    ? pill('REFUNDED', 'field')
    : (t.refunded > 0 ? pill(`PARTIAL · ${fmt(t.refunded)}/${fmt(t.total)} ${t.currency || ''}`, 'pending') : pill('COMPLETED', 'success'));

  return `
    <button class="bo-back" id="bo-back">‹ All payments</button>
    <div class="bo-detail-card">
      <div class="bo-detail-head">
        <div>
          <span class="bo-model-tag">${entry.model === 'toolkit' ? 'Toolkit' : 'Own fields'}</span>
          ${entry.origin === 'backoffice' ? `<span class="bo-model-tag mit">Back office · MIT</span>` : ''}
          <span class="bo-detail-vertical">${esc(v?.label || entry.vertical)}</span>
        </div>
        ${statusBadge}
      </div>
      <div class="bo-detail-ref">${esc(entry.reference)}</div>
      <div class="bo-detail-card2">${esc(cardLine(entry))}</div>

      <div class="bo-detail-rows">
        <div class="bo-detail-row"><span>Customer paid</span><b>${money(custAmt, custCur)}</b></div>
        ${fx ? `<div class="bo-detail-row"><span>Rate at capture</span><b>1 ${esc(custCur)} = ${fmt(s.fx_rate)} ${esc(s.merchant_requested_currency)}</b></div>` : ''}
        ${fx ? `<div class="bo-detail-row"><span>Merchant settled</span><b class="bo-detail-settled">${money(s.merchant_requested_amount, s.merchant_requested_currency)}</b></div>` : ''}
      </div>

      ${t.refunded > 0 ? eligibilityBarHTML(t) : ''}
      ${refundHistoryHTML(entry)}

      ${refundOpen ? refundFormHTML(entry)
        : (fullyRefunded ? '' : `<button class="co-cta bo-refund-open" id="bo-refund-open">Refund this payment</button>`)}
    </div>`;
}

/* ── Body orchestration ───────────────────────────────────── */
function renderBody() {
  const el = $('#bo-body');
  if (!el) return;
  if (view === 'customer') {
    // A guest session (or a forgotten profile) has nothing to show here.
    if (customers.getCustomerId() || customers.hasCredentials()) { el.innerHTML = customerViewHTML(); return; }
    view = 'list';
  }
  if (view === 'detail' && detailRef) {
    const entry = getEntry(detailRef);
    if (entry) { el.innerHTML = detailHTML(entry); return; }
    view = 'list'; // entry vanished — fall back
  }
  el.innerHTML = listHTML();
}

/** The credential rows live in #bo-cof on the list view and inside #bo-body on
    the customer view — repaint whichever is on screen. */
function renderCredSurfaces() {
  if (view === 'customer') renderBody();
  else renderCof();
}

export function render() {
  if (state.leftView !== 'backoffice') return;
  const el = $('#backoffice');
  if (!el) return;
  const entries = getLedger();
  // An account created with no cards yet is real state worth showing, so the
  // customer id counts as content here just like credentials do.
  if (!entries.length && !customers.hasCredentials() && !customers.getCustomerId()) {
    el.innerHTML = `<div class="eng-empty"><div class="ee-ico">🗂️</div><div class="ee-text">Payments made this session will show up here, live, whichever flow made them.</div></div>`;
    return;
  }
  el.innerHTML = `<div class="bo-wallet" id="bo-wallet"></div><div class="bo-cof" id="bo-cof"></div><div class="bo-body" id="bo-body"></div>`;
  renderWallet();
  renderCof();
  renderBody();
}

/* ── Left panel: Customer on file (stored credentials + MIT charges) ──
   Lists every stored credential for the active env/profile with its kind
   (merchant vault vs card_ token), scheme intent (recurrence) and NRI state.
   `recurring` credentials carry the Charge action — the subsequent leg of the
   recurring/DCA story: merchant-initiated, customer absent, no 3DS, no CVV.
   `unscheduled` credentials are charged from the client site (CIT), not here. */
function renderCof() {
  const el = $('#bo-cof');
  if (!el) return;
  const cus = customers.getCustomerId();
  // Show the card for a customer that exists OR for vault credentials held
  // without one — an account whose cards are still to come is a real state.
  if (view !== 'list' || (!customers.hasCredentials() && !cus)) { el.innerHTML = ''; return; }
  const creds = customers.credentials();
  el.innerHTML = `
    <div class="bo-section-label">Customer on file</div>
    <div class="bo-cof-card">
      <div class="bo-cof-head">
        <div>
          <div class="bo-cof-name">${esc(customers.getIdentity().name)}</div>
          <div class="bo-cof-id">${cus ? `<code>${esc(cus)}</code>` : 'merchant vault only — no Rapyd customer object'}</div>
        </div>
        <div class="bo-cof-headbtns">
          ${cus ? `<button class="bo-cof-sync" id="bo-cof-sync" ${chargeFiring ? 'disabled' : ''}>↻ Sync from Rapyd</button>` : ''}
          <button class="bo-cof-sync" id="bo-cof-open">Customer view ›</button>
        </div>
      </div>
      <div class="bo-cof-creds">${creds.length
        ? creds.map(credRowHTML).join('')
        : `<div class="bo-cof-empty">No cards saved yet — the account is created; a card lands here the first time one is stored.</div>`}</div>
    </div>`;
}

/* ── Customer view ────────────────────────────────────────────
   The cus_*** as an object rather than a line on a card: what was sent to
   create it, what Rapyd holds now, and every card stored under it. Mirrors
   detailHTML()'s shape so the two drill-downs feel like one pattern. */
function customerViewHTML() {
  const cus = customers.getCustomerId();
  const id = customers.getIdentity();
  const creds = customers.credentials();
  const rec = beatRecord();
  const at = beatCreatedAt();
  const when = at ? new Date(at).toLocaleTimeString('en-GB', { hour12: false }) : null;
  return `
    <button class="bo-back" id="bo-back">‹ All payments</button>
    <div class="bo-detail-card">
      <div class="bo-detail-head">
        <div>
          <span class="bo-model-tag">Customer</span>
          <span class="bo-detail-vertical">${esc(id.name)}</span>
        </div>
        ${cus ? pill('cus_ OBJECT', 'success') : pill('VAULT ONLY', 'field')}
      </div>
      <div class="bo-detail-ref">${cus ? esc(cus) : 'no Rapyd customer object — the merchant vaulted the PAN itself'}</div>

      <div class="bo-detail-rows">
        <div class="bo-detail-row"><span>Email</span><b>${esc(id.email)}</b></div>
        ${when ? `<div class="bo-detail-row"><span>Created</span><b>${esc(when)} · this session</b></div>` : ''}
        <div class="bo-detail-row"><span>Cards on file</span><b>${creds.length}</b></div>
      </div>

      ${cus ? `
      <div class="bo-cust-kyc">
        <span class="bo-cust-kyc-label">Enriched · AFT-ready</span>
        <span class="acct-chip">${esc(id.date_of_birth)}</span>
        <span class="acct-chip">${esc(id.birth_country)}</span>
        <span class="acct-chip">${esc(id.nationality)}</span>
        <span class="acct-chip">${esc(id.occupation)}</span>
        <span class="acct-chip">${esc(id.address.city)}, ${esc(id.address.country)}</span>
      </div>` : ''}

      <div class="bo-cust-actions">
        ${cus ? `<button class="bo-cof-sync" id="bo-cus-retrieve">GET /v1/customers/{id}</button>` : ''}
        ${cus ? `<button class="bo-cof-sync" id="bo-cof-sync" ${chargeFiring ? 'disabled' : ''}>↻ Sync saved cards</button>` : ''}
        ${rec.body ? `<button class="bo-cof-sync" id="bo-cus-create">View create call</button>` : ''}
      </div>

      <div class="bo-section-label">Cards on file</div>
      <div class="bo-cof-creds">${creds.length
        ? creds.map(credRowHTML).join('')
        : `<div class="bo-cof-empty">No cards saved yet — the account exists; a card lands here the first time one is stored.</div>`}</div>
    </div>`;
}

/* Did a synchronous MIT rejection come from the issuer / card network? Only
   400/402 with a card-decline-looking Rapyd error_code counts; auth, signature
   and request-validation errors never reached the bank. Pure. */
export function isIssuerDecline(httpStatus, data) {
  if (httpStatus !== 400 && httpStatus !== 402) return false;
  const code = String(data?.raw?.error_code || '');
  return /DECLIN|INSUFFICIENT|HONOR|PROCESSING_CARD|EXPIRED|RESTRICTED|LOST|STOLEN|FRAUD|\[\d{2}\]/i.test(code);
}

/* B07-Declined (UC-10, 5.7.3): a declined subscription charge in plain words.
   Pure — the caller passes the customer's name, the charged amount and the
   card; every value is escaped here. `declined: false` gives neutral copy for
   a rejection that never reached the bank. */
export function mitDeclineNoticeHTML({ name, amount, currency, brand, last4, declined = true }) {
  const who = String(name || '').trim();
  const first = who.split(/\s+/)[0];
  const n = amount == null || amount === '' ? NaN : Number(amount);
  const sum = Number.isFinite(n) ? `${n.toFixed(currencyDecimals(currency))} ${currency || ''}`.trim() : '';
  const card = `${brandLabel(brand)}${last4 ? ` •••• ${last4}` : ''}`;
  const bank = who ? `${who}’s bank` : 'The bank';
  const ask = first ? `ask ${first}` : 'ask the customer';
  if (!declined) {
    return `<div class="pb-notice error bo-cof-decline" role="status"><b>Subscription charge not completed</b>The charge of ${esc(sum || 'the subscription')} on ${esc(card)} was not completed. Nothing was charged and the plan stays active. Check the response, then try again.</div>`;
  }
  return `<div class="pb-notice error bo-cof-decline" role="status"><b>Subscription charge declined</b>${esc(bank)} declined ${esc(sum || 'the charge')} on ${esc(card)}. Nothing was charged and the plan stays active. Try again later, or ${esc(ask)} to update their card.</div>`;
}

/** The decline notice for this credential, when its last MIT charge failed. */
function credDeclineHTML(c) {
  const last = lastChargeOutcome.get(c.ref);
  const entry = last && getEntry(last.ref);
  if (!last || last.gate || entry?.status !== 'failed') return '';
  return mitDeclineNoticeHTML({
    name: customers.getIdentity().name,
    amount: entry.amount, currency: entry.currency,
    brand: entry.brand || c.brand, last4: entry.last4 || c.last4,
    declined: last.declined !== false,
  });
}

/* Repaint just the notice slots — the ledger subscriber skips renderCof()
   while a charge form is open, and a late PAYMENT_FAILED must still show. */
function refreshDeclineSlots() {
  const byRef = new Map(customers.credentials().map((c) => [c.ref, c]));
  document.querySelectorAll('[data-decline]').forEach((el) => {
    const c = byRef.get(el.getAttribute('data-decline'));
    const html = c ? credDeclineHTML(c) : '';
    if (el.innerHTML !== html) el.innerHTML = html;
  });
}

function credRowHTML(c) {
  const mit = c.recurrence_type === 'recurring';
  const chargeable = mit && (c.kind === 'token' ? !!c.card_id : !!c.network_reference_id);
  const open = cofChargeRef === c.ref;
  const exp = c.expiration_month && c.expiration_year ? `${c.expiration_month}/${c.expiration_year}` : '··/··';
  const blockedHint = c.kind === 'token'
    ? 'Token not captured yet — waiting on PAYMENT_COMPLETED'
    : 'No network_reference_id captured — a vault card cannot be charged without the customer present';
  return `
    <div class="bo-cof-cred ${open ? 'open' : ''}" data-cred="${esc(c.ref)}">
      <div class="bo-cof-credrow">
        <span class="bo-cof-brand">${esc(c.brand || 'Card')} ···${esc(c.last4 || '····')}</span>
        <span class="bo-cof-exp">${esc(exp)}</span>
        ${pill(c.kind === 'token' ? 'card_ token' : 'merchant vault', 'field')}
        ${pill(c.recurrence_type || 'unscheduled', mit ? 'pending' : 'field')}
        ${c.aft ? pill('AFT', 'evt') : ''}
        ${c.network_reference_id ? pill('NRI', 'success') : ''}
        ${mit
          ? `<button class="bo-cof-charge" data-charge="${esc(c.ref)}" ${chargeable && !chargeFiring ? '' : `disabled title="${esc(blockedHint)}"`}>Charge</button>`
          : `<span class="bo-cof-cit">reused from the client site</span>`}
      </div>
      <div data-decline="${esc(c.ref)}">${credDeclineHTML(c)}</div>
      ${open ? chargeFormHTML(c) : ''}
    </div>`;
}

/** The subscription product this credential was saved for — drives the charge
    amount/currency/descriptor. Falls back to the vertical's first subscription
    product (sync-discovered credentials carry no origin). */
function productForCred(c) {
  const v = VERTICALS[c.origin_vertical] || VERTICALS[state.vertical];
  return v.products.find((p) => p.id === c.origin_product)
    || v.products.find((p) => p.billing === 'subscription' && !!p.aft === !!c.aft)
    || v.products.find((p) => p.billing === 'subscription')
    || v.products[0];
}
const chargeDefaultAmount = (c) => (state.env === 'live' ? '0.01' : productForCred(c).amount);

function chargeFormHTML(c) {
  const p = productForCred(c);
  return `
    <div class="bo-charge-form">
      <div class="bo-refund-formhead">Scheduled charge — customer not present</div>
      <div class="bo-charge-meta">
        <span class="bo-charge-prod">${esc(p.name)}</span>
        ${pill('initiation_type: recurring', 'evt')}
        ${c.aft ? pill('AFT · is_direct_purchase', 'evt') : ''}
      </div>
      <div class="bo-charge-note">MIT — no 3DS, no CVV, no client_details; the ${c.kind === 'token' ? '<code>card_***</code> token' : 'stored <code>network_reference_id</code>'} authorises the reuse. In production this fires from your scheduler.</div>
      <div class="bo-refund-field">
        <label>Amount</label>
        <div class="bo-refund-amtfield">
          <input type="text" inputmode="decimal" class="bo-refund-input" id="bo-charge-amount" value="${esc(chargeForm.amount)}" />
          <span class="bo-refund-currency">${esc(p.currency)}</span>
        </div>
      </div>
      <div class="bo-refund-actions">
        <button class="bo-refund-btn cancel" id="bo-charge-cancel">Cancel</button>
        <button class="bo-refund-btn safe" id="bo-charge-fire" ${chargeFiring ? 'disabled' : ''}>${chargeFiring ? 'Processing…' : 'Run scheduled charge now'}</button>
      </div>
    </div>`;
}

/* MIT request body — PLAN §1.1/§1.6: initiation_type recurring, token or
   NRID credential, AFT block for DCA, and deliberately NO 3d_required /
   client_details / address (the customer is not present). */
function mitBody(c, amountInput, ref) {
  const p = productForCred(c);
  const v = VERTICALS[c.origin_vertical] || VERTICALS[state.vertical];
  const body = {
    amount: roundCur(amountInput, p.currency),
    currency: p.currency,
    capture: true,
  };
  const wallet = profileEwallet();
  if (wallet) body.ewallet = wallet;
  if (c.kind === 'token') body.customer = customers.getCustomerId();
  body.merchant_reference_id = ref;
  body.statement_descriptor = v.descriptor;
  body.description = `${p.name} · scheduled charge`;
  body.payment_method = c.kind === 'token'
    ? c.card_id
    : { type: c.type, fields: {
        number: c.number,
        expiration_month: c.expiration_month,
        expiration_year: c.expiration_year,
        name: c.name,
        network_reference_id: c.network_reference_id, // replaces cvv — customer absent
      } };
  body.initiation_type = 'recurring';
  if (c.aft) {
    // The product's own indicators when it carries AFT (only those it sets —
    // forex's has no special_condition_indicator); the crypto pair for an
    // AFT credential whose product carries none (sync-discovered, no origin).
    const ind = p.aft
      ? { purpose_code: p.purpose_code, ...(p.special_condition_indicator ? { special_condition_indicator: p.special_condition_indicator } : {}) }
      : { purpose_code: 'crypto_currency', special_condition_indicator: 'cryptocurrency' };
    body.payment_method_options = {
      aft: true,
      is_direct_purchase: true, // each DCA cycle buys — that's the plan
      ...ind,
    };
  }
  return body;
}

/* ── Right panel: prepared / fired requests ───────────────── */
/* The engine room's back-office source (engine/sequence.js): these painters
   still write markup per side, and the sequence view groups it into one
   event (headers → request → response → webhooks). A side is a tiny shim
   so the painters keep their shape: assigning innerHTML hands the side over,
   and querySelector (fillSignature) reads the painted panel. */
const boPanel = (side) => ({
  set innerHTML(html) { setPanel(side, html, { source: 'backoffice' }); },
  querySelector: (sel) => document.querySelector(`#panel-sequence ${sel}`),
});
function paintGetRequest(entry, prepared) {
  const el = boPanel('request');
  if (!el || state.leftView !== 'backoffice') return;
  const path = `/v1/payments/${entry.payment_id}`;
  const st = newSaltTimestamp();
  el.innerHTML = `
    <div class="req-headline"><span class="method-pill get">GET</span><span class="req-path">${esc(path)}</span></div>
    ${headersHTML(st)}
    <div class="req-bodylabel"><p class="eng-label">Request body</p><span class="hint">${prepared ? 'back office · retrieve (prepared)' : 'back office · retrieve'}</span></div>
    <div class="jsonv"><div class="jsonv-body"><span class="jv-empty">— GET has no request body —</span></div></div>`;
  fillSignature(el, 'get', path, st, null);
}
/* The response side has one owner at a time: the actionSeq of whoever painted
   it last. An async result repaints only while it still owns the panel — so
   a slow GET can't clobber a newer action's response, yet one superseded by
   an action that never touched this panel (opening the charge form) still
   replaces its own "RETRIEVING…" instead of leaving it there forever. */
let responseOwner = 0;

/** `httpStatus` null = still in flight; 0 = no response (network/CORS). */
function paintResponse(data, ok, label, httpStatus = null, owner = actionSeq) {
  const el = boPanel('response');
  if (!el || state.leftView !== 'backoffice') return;
  responseOwner = owner;
  const kind = httpStatus == null ? 'pending' : ok ? 'success' : 'failure';
  const code = httpStatus == null ? 'HTTP …' : esc(resolveTag('http.status', httpCtx(httpStatus)).label);
  el.innerHTML = `
    <div class="eng-pillrow">
      <span class="wh-pill ${kind}">${code}</span>
      <span class="wh-pill ${kind}">${esc(label)}</span>
    </div>
    ${httpStatus == null
      ? `<div class="eng-sending"><span class="spin"></span>Awaiting Rapyd response…</div>`
      : renderJSONView(data ?? { error: 'no response body' })}`;
}
const isOk = (httpStatus, data) => httpStatus >= 200 && httpStatus < 400 && !data?.error;
/** The pill for a failed call: a Rapyd error_code, else the backend's error
    (LIVE_AUTH_REQUIRED, LIVE_LIMIT…), else a transport failure. */
function errLabel(httpStatus, data) {
  if (!httpStatus) return 'NETWORK ERROR';
  return String(data?.raw?.error_code || data?.error || 'ERROR');
}
/* Errors raised by the backend's own gate — Rapyd never saw the request, so
   no Rapyd-shaped failure webhook should be narrated for them. */
const isGateError = (data) => /^(LIVE_|UNKNOWN_PROFILE$|MISSING_)/.test(String(data?.error || ''));
/* No answer, or a 5xx/timeout: the call may or may not have reached Rapyd. */
/* A gate error (MISSING_KEYS 500, LIVE_*) is a definite refusal — never parked. */
const unknownOutcome = (httpStatus, data) => !isGateError(data) && (!httpStatus || httpStatus >= 500);
function paintRefundRequest(body) {
  const el = boPanel('request');
  if (!el || state.leftView !== 'backoffice') return;
  const st = newSaltTimestamp();
  el.innerHTML = `
    <div class="req-headline"><span class="method-pill post">POST</span><span class="req-path">/v1/refunds</span></div>
    ${headersHTML(st)}
    <div class="req-bodylabel"><p class="eng-label">Request body</p><span class="hint">${firing ? 'signed &amp; sent' : 'updates as you edit'}</span></div>
    ${renderJSONView(body)}`;
  fillSignature(el, 'post', '/v1/refunds', st, body);
}
function paintChargeRequest(body, sentNow) {
  const el = boPanel('request');
  if (!el || state.leftView !== 'backoffice') return;
  const st = newSaltTimestamp();
  el.innerHTML = `
    <div class="req-headline"><span class="method-pill post">POST</span><span class="req-path">/v1/payments</span></div>
    ${headersHTML(st)}
    <div class="req-bodylabel"><p class="eng-label">Request body</p><span class="hint">${sentNow ? 'signed &amp; sent' : 'back office · MIT charge (updates as you edit)'}</span></div>
    ${renderJSONView(body)}`;
  fillSignature(el, 'post', '/v1/payments', st, body);
}
function paintListRequest(prepared) {
  const el = boPanel('request');
  if (!el || state.leftView !== 'backoffice') return;
  const cus = customers.getCustomerId();
  if (!cus) return;
  const path = `/v1/customers/${cus}/payment_methods?category=card`;
  const st = newSaltTimestamp();
  el.innerHTML = `
    <div class="req-headline"><span class="method-pill get">GET</span><span class="req-path">${esc(path)}</span></div>
    ${headersHTML(st)}
    <div class="req-bodylabel"><p class="eng-label">Request body</p><span class="hint">${prepared ? 'back office · saved cards (prepared)' : 'back office · saved cards'}</span></div>
    <div class="jsonv"><div class="jsonv-body"><span class="jv-empty">— GET has no request body —</span></div></div>`;
  fillSignature(el, 'get', path, st, null);
}
/* GET /v1/customers/{id} — prepared on hover, fired from the customer view. */
function paintCustomerGetRequest(prepared) {
  const el = boPanel('request');
  const cus = customers.getCustomerId();
  if (!el || !cus || state.leftView !== 'backoffice') return;
  const path = `/v1/customers/${cus}`;
  const st = newSaltTimestamp();
  el.innerHTML = `
    <div class="req-headline"><span class="method-pill get">GET</span><span class="req-path">${esc(path)}</span></div>
    ${headersHTML(st)}
    <div class="req-bodylabel"><p class="eng-label">Request body</p><span class="hint">${prepared ? 'back office · retrieve customer (prepared)' : 'back office · retrieve customer'}</span></div>
    <div class="jsonv"><div class="jsonv-body"><span class="jv-empty">— GET has no request body —</span></div></div>`;
  fillSignature(el, 'get', path, st, null);
}

/* Re-open the original POST /v1/customers beat — the whole point of giving it
   its own card is that it stays readable long after the payment moved on. */
function paintCreateBeat() {
  if (state.leftView !== 'backoffice') return;
  const req = boPanel('request');
  const res = boPanel('response');
  const mySeq = ++actionSeq; // supersede an in-flight GET so it can't overwrite this
  if (req) { req.innerHTML = customerRequestCardHTML(); fillCustomerSignature(); }
  const card = customerResponseCardHTML();
  if (res && card) { res.innerHTML = card; responseOwner = mySeq; }
  setActiveTab('request');
}

async function fireRetrieveCustomer() {
  const cus = customers.getCustomerId();
  if (!cus) return;
  // The cus_*** lives in the CURRENT bucket (customers.js keys by env:profile),
  // so the current env/profile is exactly the pair that minted it.
  const env = state.env, profile = state.profile;
  const mySeq = ++actionSeq;
  paintCustomerGetRequest(false);
  setActiveTab('response');
  paintResponse(null, true, 'RETRIEVING…', null, mySeq);
  let httpStatus = 0, data = null;
  try {
    ({ httpStatus, data } = await retrieveCustomer(cus, env, profile));
  } catch (err) {
    // api.js never throws; belt and braces so the panel can't spin forever.
    data = { error: 'NETWORK_ERROR', message: err?.message || 'request failed' };
  }
  if (responseOwner !== mySeq) return; // a newer action owns the panel
  // A route that isn't deployed yet answers with Vercel's CORS-less 404, which
  // arrives as httpStatus 0 — shown as NETWORK ERROR, not a spinner.
  const ok = isOk(httpStatus, data);
  paintResponse(data, ok, ok ? 'CUSTOMER RETRIEVED' : errLabel(httpStatus, data), httpStatus, mySeq);
}

/* The webhook tab while back office is active. Same card markup as the
   client watcher (webhooks.js eventCardHTML) — escaped, and carrying the
   "unverified — not trusted" chip, so a forged event reads as one here too. */
function paintWebhookCard(events, label = 'back office · refund') {
  const el = boPanel('webhooks');
  if (!el || state.leftView !== 'backoffice') return;
  el.innerHTML = `
    <div class="wh-status live"><span class="wh-status-dot"></span>Delivered<span class="wh-ref">${esc(label)}</span></div>
    ${events.map((e, i) => eventCardHTML(e, i === 0)).join('')}`;
}

/* ── Refund body assembly (route-aware) ───────────────────── */
function computeRefundLegs(entry, route, amountInput) {
  const s = entry.settled || {};
  const fxr = s.fx_rate;
  const custCur = s.currency || entry.currency;
  const merchCur = s.merchant_requested_currency;
  // Each leg is rounded to ITS currency's minor units (JPY has none).
  if (isFx(entry) && route === 'merchant' && merchCur && fxr) {
    const amt = roundCur(amountInput, merchCur);
    return { body: { amount: amt, currency: merchCur }, customer_equiv: roundCur(amt / fxr, custCur),
      merchant_debit_amount: amt, merchant_debit_currency: merchCur };
  }
  const amt = roundCur(amountInput, custCur);
  if (isFx(entry) && route === 'customer' && merchCur && fxr) {
    return { body: { amount: amt, currency: custCur }, customer_equiv: amt,
      merchant_debit_amount: roundCur(amt * fxr, merchCur), merchant_debit_currency: merchCur };
  }
  return { body: { amount: amt, currency: custCur }, customer_equiv: amt,
    merchant_debit_amount: amt, merchant_debit_currency: custCur };
}

function buildBody(entry, refundRef, legs) {
  const body = { payment: entry.payment_id, merchant_reference_id: refundRef, ...legs.body };
  if (form.reason) body.reason = form.reason; // omit rather than send an empty/undefined key
  return body;
}
function currentRefundBody(entry) {
  const legs = computeRefundLegs(entry, form.route, form.amount);
  return buildBody(entry, `${entry.reference}_refund_${entry.refunds.length + 1}`, legs);
}

/* ── Actions ──────────────────────────────────────────────── */
// Monotonic token: any newer right-panel action (another tile's GET, a refund
// fire) supersedes a still-in-flight GET, so a slow response can't clobber the
// panel after the SE has moved on (see responseOwner above).
let actionSeq = 0;

/* Idempotency — one key per LOGICAL refund / MIT charge. A fire whose outcome
   is unknown (no response, 5xx, timeout) parks its key AND reference; firing
   the same body again for the same payment / credential re-sends both, so a
   request that did reach Rapyd is deduped instead of refunding or charging
   twice. A definite answer (2xx/4xx) clears it — the next click is new. */
let refundRetry = null; // { owner: payment reference, sig, key, ref }
let chargeRetry = null; // { owner: credential ref, sig, key, ref }

/* Re-render the body without taking the caret out of the field being typed in. */
function renderBodyKeepingFocus() {
  const a = document.activeElement;
  const id = a?.id && $('#bo-body')?.contains(a) ? a.id : null;
  const sel = id && typeof a.selectionStart === 'number' ? [a.selectionStart, a.selectionEnd] : null;
  renderBody();
  if (!id) return;
  const el = document.getElementById(id);
  el?.focus();
  if (sel) { try { el?.setSelectionRange(sel[0], sel[1]); } catch { /* not a text input */ } }
}

/* GET /v1/payouts/{id} for a payout tile — signed with the env + MID that
   created it, painted like the payment retrieve; the result also settles the
   ledger entry (our own signed call). */
async function retrievePayoutTile(reference) {
  const entry = getEntry(reference);
  if (!entry?.payout_id || state.leftView !== 'backoffice') return;
  const mySeq = ++actionSeq;
  const path = `/v1/payouts/${entry.payout_id}`;
  const el = boPanel('request');
  if (el) {
    const st = newSaltTimestamp();
    el.innerHTML = `
      <div class="req-headline"><span class="method-pill get">GET</span><span class="req-path">${esc(path)}</span></div>
      ${headersHTML(st)}
      <div class="req-bodylabel"><p class="eng-label">Request body</p><span class="hint">back office · retrieve payout</span></div>
      <div class="jsonv"><div class="jsonv-body"><span class="jv-empty">— GET has no request body —</span></div></div>`;
    fillSignature(el, 'get', path, st, null);
  }
  setActiveTab('response');
  paintResponse(null, true, 'RETRIEVING…', null, mySeq);
  const { httpStatus, data } = await retrievePayout(entry.payout_id, entry.env || state.env, entry.profile || state.profile);
  const okResp = isOk(httpStatus, data);
  if (okResp && data?.data) applyPayoutObject(reference, data.data);
  if (responseOwner !== mySeq) return;
  paintResponse(data, okResp, okResp ? `PAYOUT · ${String(data.data?.status || 'RETRIEVED').toUpperCase()}` : errLabel(httpStatus, data), httpStatus, mySeq);
}

async function retrieveAndOpen(reference) {
  const entry = getEntry(reference);
  if (!entry || !entry.payment_id) return;
  const mySeq = ++actionSeq;
  view = 'detail';
  detailRef = reference;
  refundOpen = false;
  renderBody();
  paintGetRequest(entry, false);
  setActiveTab('response');
  paintResponse(null, true, 'RETRIEVING…', null, mySeq);
  let httpStatus = 0, data = null;
  try {
    // signed with the env + MID that created the payment — the only pair that
    // can see it (entries from before env was recorded fall back to the current)
    ({ httpStatus, data } = await retrievePayment(entry.payment_id, entry.env || state.env, entry.profile || state.profile));
  } catch (err) {
    data = { error: 'NETWORK_ERROR', message: err?.message || 'request failed' }; // api.js never throws; belt and braces
  }
  const okResp = isOk(httpStatus, data);
  // The ledger is always safe to update (fresh refunded_amount for X/Y and the
  // refund default), even when the panel paint below is superseded.
  if (okResp && data?.data) applyPaymentObject(reference, data.data);
  if (responseOwner !== mySeq) return; // a newer action owns the panel
  paintResponse(data, okResp, okResp ? 'PAYMENT RETRIEVED' : errLabel(httpStatus, data), httpStatus, mySeq);
}

function openRefundForm() {
  const entry = getEntry(detailRef);
  if (!entry) return;
  const fx = isFx(entry);
  const route = fx ? 'customer' : null;
  // Default to a FULL refund — the most common action — with the amount already
  // set to the whole refundable slice in the default route's currency.
  form = { amount: fmt(fullRefundAmount(entry, route)), reason: '', route, scope: 'full' };
  refundOpen = true;
  renderBody();
  paintRefundRequest(currentRefundBody(entry));
  setActiveTab('request');

  // Rapyd's refunded_amount may have moved since the detail opened — re-read
  // it and re-pin the full-refund default to the fresh remaining slice, unless
  // the SE has moved on (other payment, partial scope, already firing).
  const ref = entry.reference;
  refreshPayment(ref).then(() => {
    if (!refundOpen || detailRef !== ref || firing || form.scope !== 'full') return;
    const fresh = getEntry(ref);
    if (!fresh) return;
    const next = fmt(fullRefundAmount(fresh, form.route));
    if (next === form.amount) return;
    form.amount = next;
    renderBodyKeepingFocus();
    paintRefundRequest(currentRefundBody(fresh));
  }).catch((err) => console.error('refund default refresh failed:', err));
}

/* Full ↔ Partial. Full re-pins the amount to the whole slice; Partial keeps
   whatever's typed so the SE can dial it down. */
function selectScope(scope) {
  const entry = getEntry(detailRef);
  if (!entry || form.scope === scope) return;
  form.scope = scope;
  if (isFx(entry) && !form.route) form.route = 'customer';
  if (scope === 'full') form.amount = fmt(fullRefundAmount(entry, form.route));
  renderBody();
  paintRefundRequest(currentRefundBody(entry));
}

/* Route = which currency of the pair the refund is denominated in. In FULL
   mode it re-pins to the whole slice; in PARTIAL mode it CONVERTS the typed
   amount across the pair so the value carries over rather than resetting. */
function setRefundRoute(route) {
  const entry = getEntry(detailRef);
  if (!entry || form.route === route) return;
  const prev = form.route;
  form.route = route;
  const fxr = (entry.settled || {}).fx_rate || 1;
  if (form.scope === 'full') {
    form.amount = fmt(fullRefundAmount(entry, route));
  } else {
    const amt = round2(form.amount);
    const converted = prev === 'customer' && route === 'merchant' ? round2(amt * fxr)
      : prev === 'merchant' && route === 'customer' ? round2(fxr ? amt / fxr : amt)
      : amt;
    form.amount = fmt(converted);
  }
  renderBody();
  paintRefundRequest(currentRefundBody(entry));
}

// Update the active route card's in/out legs in place (no re-render — the
// amount input must keep focus while the SE types).
function refreshRouteLegs() {
  const entry = getEntry(detailRef);
  if (!entry || !isFx(entry) || !form.route) return;
  const s = entry.settled || {};
  const fxr = s.fx_rate, custCur = s.currency || entry.currency, merchCur = s.merchant_requested_currency;
  const amt = round2(form.amount);
  // textContent below — the plain-text formatter, not the escaped one
  const wallet = form.route === 'customer' ? moneyText(round2(amt * (fxr || 1)), merchCur) : moneyText(amt, merchCur);
  const out = form.route === 'customer' ? moneyText(amt, custCur) : moneyText(round2(fxr ? amt / fxr : amt), custCur);
  const bs = document.querySelectorAll('.bo-route.active .bo-route-leg b');
  if (bs[0]) bs[0].textContent = wallet;
  if (bs[1]) bs[1].textContent = out;
}

function onAmountInput(raw) {
  // digits + single decimal point (mirrors the checkout tile's filter)
  let vlr = raw.replace(/[^\d.]/g, '');
  const dot = vlr.indexOf('.');
  if (dot !== -1) vlr = vlr.slice(0, dot + 1) + vlr.slice(dot + 1).replace(/\./g, '');
  form.amount = vlr;
  const entry = getEntry(detailRef);
  if (entry) paintRefundRequest(currentRefundBody(entry)); // live body repaint, form DOM untouched
  refreshRouteLegs();
}

async function fireRefund() {
  const entry = getEntry(detailRef);
  if (!entry || firing) return;
  const legs = computeRefundLegs(entry, form.route, form.amount);
  // guard blank/zero (legs are already rounded to the currency's minor units)
  if (!validAmount(legs.body.amount, legs.body.currency)) return;

  // Same payment + same body as a fire whose outcome is unknown → the SAME
  // refund: re-send its reference and idempotency key so Rapyd dedupes it.
  const sig = JSON.stringify([legs.body, form.reason || '']);
  const parked = refundRetry?.owner === entry.reference && refundRetry.sig === sig
    ? entry.refunds.find((x) => x.reference === refundRetry.ref && x.status === 'pending') : null;
  // Inherits the payment reference's random part — unguessable like it.
  const refundRef = parked ? refundRetry.ref : `${entry.reference}_refund_${Date.now()}`;
  const idempotencyKey = parked ? refundRetry.key : newIdempotencyKey();
  refundRetry = null;
  const body = buildBody(entry, refundRef, legs);

  ++actionSeq; // supersede any still-in-flight GET so it can't clobber this
  firing = true;
  pendingRefundRef = refundRef;
  if (!parked) {
    recordRefund(entry.reference, {
      reference: refundRef, amount: legs.body.amount, currency: legs.body.currency,
      reason: form.reason, route: form.route,
      merchant_debit_amount: legs.merchant_debit_amount, merchant_debit_currency: legs.merchant_debit_currency,
      customer_equiv: legs.customer_equiv,
    });
  }
  renderBody(); // reflect "Processing…" on the button
  paintRefundRequest(body); // freeze the signed body view (env is transport-only, added at fetch)
  setActiveTab('request');

  try {
    // refunds must be signed by the env + MID that took the payment
    const { httpStatus, data } = await createRefund(
      { ...body, env: entry.env || state.env, profile: entry.profile || state.profile },
      { idempotencyKey });
    const ok = isOk(httpStatus, data);
    paintResponse(data, ok, ok ? 'REFUND CREATED' : errLabel(httpStatus, data), httpStatus);
    setActiveTab('response');
    if (ok) {
      const d = data?.data;
      if (d?.id) updateRefund(entry.reference, refundRef, { refund_id: d.id, amount: d.amount ?? legs.body.amount, currency: d.currency ?? legs.body.currency });
      watchEventForRef(refundRef, 'back office · refund'); // real REFUND_COMPLETED / PAYMENT_REFUND_FAILED
    } else if (unknownOutcome(httpStatus, data)) {
      // No answer, or a 5xx/timeout — the refund may exist. Leave it pending
      // (the ledger poller settles it from a webhook or Retrieve Payment), keep
      // the form open, and park the key so "Process refund" re-sends THIS one.
      refundRetry = { owner: entry.reference, sig, key: idempotencyKey, ref: refundRef };
      watchEventForRef(refundRef, 'back office · refund');
    } else {
      // Rejected synchronously (e.g. amount exceeds refundable) — mark it
      // failed. When Rapyd itself rejected it, surface a PAYMENT_REFUND_FAILED
      // event on the webhook tab, grounded in the real API error; a backend
      // gate error (live token, live cap) never reached Rapyd, so it has none.
      updateRefund(entry.reference, refundRef, { status: 'failed' });
      if (!isGateError(data)) paintWebhookCard([refundFailedEvent(refundRef, body, data)]);
    }
  } catch (err) {
    // api.js never throws — belt and braces: treat it as an unknown outcome.
    paintResponse({ error: 'NETWORK_ERROR', message: err?.message || 'request failed' }, false, 'NETWORK ERROR', 0);
    setActiveTab('response');
    refundRetry = { owner: entry.reference, sig, key: idempotencyKey, ref: refundRef };
  } finally {
    firing = false;
    renderBody();
  }
}

/* A PAYMENT_REFUND_FAILED webhook shape, built from the synchronous Rapyd
   rejection so the webhook tab reflects the failure end-to-end. */
function refundFailedEvent(refundRef, body, data) {
  const rapyd = data?.raw || {};
  return {
    type: 'PAYMENT_REFUND_FAILED',
    status: rapyd.status || 'ERROR',
    raw: {
      type: 'PAYMENT_REFUND_FAILED',
      data: {
        merchant_reference_id: refundRef,
        payment: body.payment,
        amount: body.amount,
        currency: body.currency,
        status: 'ERROR',
        failure_code: rapyd.error_code || data?.error || 'REFUND_ERROR',
        failure_message: rapyd.message || data?.message || 'The refund could not be processed.',
      },
    },
  };
}

/* ── Back-office webhook watcher (card + confirmation beat) ──
   Shared by refunds AND MIT charges — watches one reference until its real
   event lands, paints the card, jumps to the Webhooks tab (locked UX #2).
   Display only: the ledger poller is what settles the refund/charge, and it
   trusts only verified events. So the watch paints whatever lands (an
   unverified one carries its chip) and keeps going until a TRUSTED terminal
   event arrives — a forged or intermediate event must not end it. */
let watchGen = 0; // a newer watch (or a stale tick) never paints over this one
function stopRefundWatch() { if (refundWatchTimer) clearInterval(refundWatchTimer); refundWatchTimer = null; }
function watchEventForRef(ref, label) {
  stopRefundWatch();
  const my = ++watchGen;
  const startedAt = Date.now();
  let painted = '';    // event keys last painted — repaint only on change
  let jumped = false;  // jump to the Webhooks tab once, on the first event
  let busy = false;    // a slow read must not stack overlapping ticks
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const { byRef } = await fetchWebhooksBatch([ref]); // never throws
      if (my !== watchGen) return;
      const events = byRef?.[ref] || [];
      const keys = events.map((e) => `${e.event_id || ''}|${e.received_at || ''}|${e.type || ''}|${e.verified || ''}`).join(',');
      if (events.length && keys !== painted) {
        painted = keys;
        paintWebhookCard(events, label);
        if (!jumped && state.leftView === 'backoffice') { setActiveTab('webhooks'); jumped = true; }
      }
      const settled = events.some((e) => isTrusted(e) && classify(e) !== 'pending');
      if (settled || Date.now() - startedAt > 120000) { if (my === watchGen) stopRefundWatch(); }
    } catch (err) {
      console.error('back-office webhook watch failed:', err); // next tick retries
    } finally {
      busy = false;
    }
  };
  tick();
  refundWatchTimer = setInterval(tick, 3000);
}

/* On refund completion (surfaced by the ledger poller), close the form and
   refresh the detail from the now-updated ledger (wallet + X/Y follow). */
function maybeFinalizeRefund() {
  if (!pendingRefundRef) return;
  for (const e of getLedger()) {
    const r = e.refunds.find((x) => x.reference === pendingRefundRef);
    if (r && (r.status === 'completed' || r.status === 'failed')) {
      pendingRefundRef = null;
      refundOpen = false;
      // Rapyd's refunded_amount on the parent is now stale — re-read it so X/Y
      // and the next full-refund default follow the server (never rejects).
      if (r.status === 'completed') refreshPayment(e.reference);
    }
  }
}

/* ── Customer-on-file actions (MIT charge + live sync) ─────── */
function openChargeForm(credRef) {
  const cred = customers.getCredential(credRef);
  if (!cred || chargeFiring) return;
  ++actionSeq; // supersede any in-flight GET
  cofChargeRef = credRef;
  chargeForm = { amount: chargeDefaultAmount(cred) };
  renderCredSurfaces();
  paintChargeRequest(mitBody(cred, chargeForm.amount, '(assigned on fire)'), false);
  setActiveTab('request');
}
function closeChargeForm() {
  cofChargeRef = null;
  renderCredSurfaces();
}
function onChargeAmountInput(raw) {
  // digits + single decimal point (mirrors the refund form's filter)
  let vlr = raw.replace(/[^\d.]/g, '');
  const dot = vlr.indexOf('.');
  if (dot !== -1) vlr = vlr.slice(0, dot + 1) + vlr.slice(dot + 1).replace(/\./g, '');
  chargeForm.amount = vlr;
  const cred = customers.getCredential(cofChargeRef);
  if (cred) paintChargeRequest(mitBody(cred, chargeForm.amount, '(assigned on fire)'), false); // live body, form DOM untouched
}

async function fireCharge() {
  const cred = customers.getCredential(cofChargeRef);
  if (!cred || chargeFiring) return;
  const p = productForCred(cred);
  const amount = roundCur(chargeForm.amount, p.currency);
  if (!validAmount(amount, p.currency)) return; // guard blank/zero

  // The credential belongs to the bucket on screen — capture its env + MID now,
  // so the signature, the ledger entry and every later retrieve agree even if
  // the SE switches profile while the charge is in flight.
  const env = state.env, profile = state.profile;
  // Same credential + amount as a charge whose outcome is unknown → the SAME
  // charge: re-send its reference and idempotency key so Rapyd dedupes it.
  const sig = JSON.stringify([customers.bucketKey(), cred.ref, amount, p.currency]);
  const parked = chargeRetry?.owner === cred.ref && chargeRetry.sig === sig
    && getEntry(chargeRetry.ref)?.status === 'pending' ? chargeRetry : null;
  const ref = parked ? parked.ref : newReference('pb_mit'); // unguessable — it's the webhook read key
  const idempotencyKey = parked ? parked.key : newIdempotencyKey();
  chargeRetry = null;
  const body = mitBody(cred, chargeForm.amount, ref);

  ++actionSeq; // supersede any still-in-flight GET
  chargeFiring = true;
  pendingChargeRef = ref;
  lastChargeOutcome.set(cred.ref, { ref, gate: false }); // a new charge replaces the last notice
  if (parked) {
    updateStatus(ref, { phase: 'created' }); // same charge, re-sent
  } else {
    recordPayment(ref, {
      model: cred.origin_model || 'own-fields',
      vertical: cred.origin_vertical || state.vertical,
      amount: String(body.amount), currency: body.currency,
      last4: cred.last4, brand: cred.brand,
      origin: 'backoffice', initiation_type: 'recurring', profile, env,
      credential: { kind: cred.kind, label: `${cred.brand || 'Card'} ···${cred.last4 || ''}` },
      aft: cred.aft,
      // the shopper's Orders page lists this renewal under its product
      items: [{ id: p.id, name: p.name, qty: 1, amount: String(body.amount), currency: body.currency, billing: 'subscription' }],
      // the card on file belongs to this bucket's customer — the renewal is theirs
      customer_id: customers.getCustomerId(),
    });
  }
  renderCredSurfaces(); // reflect "Processing…" on the button
  paintChargeRequest(body, true); // freeze the signed body view (env/profile are transport-only)
  setActiveTab('request');

  try {
    const { httpStatus, data } = await createDirectPayment({ ...body, env, profile }, { idempotencyKey });
    const ok = isOk(httpStatus, data);
    paintResponse(data, ok, ok ? 'CHARGE CREATED' : errLabel(httpStatus, data), httpStatus);
    setActiveTab('response');
    if (ok) {
      const d = data?.data;
      if (d?.id) setPaymentId(ref, d.id);
      updateStatus(ref, { phase: 'awaiting_confirmation' });
      watchEventForRef(ref, 'back office · scheduled charge'); // real PAYMENT_COMPLETED / PAYMENT_FAILED
    } else if (unknownOutcome(httpStatus, data)) {
      // No answer, or a 5xx/timeout — the charge may exist. Leave it pending
      // (the ledger poller settles it if its webhook lands) and park the key so
      // "Run scheduled charge now" re-sends THIS charge rather than a second one.
      updateStatus(ref, { phase: 'unconfirmed' });
      chargeRetry = { owner: cred.ref, sig, key: idempotencyKey, ref };
      watchEventForRef(ref, 'back office · scheduled charge');
    } else {
      // Rejected synchronously — mark it failed. When Rapyd itself declined it,
      // surface a PAYMENT_FAILED event on the webhook tab, grounded in the real
      // error; a backend gate error never reached Rapyd, so it has none.
      lastChargeOutcome.set(cred.ref, { ref, gate: isGateError(data), declined: isIssuerDecline(httpStatus, data) });
      updateStatus(ref, { status: 'failed', phase: 'declined' });
      if (!isGateError(data)) paintWebhookCard([paymentFailedEvent(ref, body, data)], 'back office · scheduled charge');
    }
  } catch (err) {
    // api.js never throws — belt and braces: treat it as an unknown outcome.
    paintResponse({ error: 'NETWORK_ERROR', message: err?.message || 'request failed' }, false, 'NETWORK ERROR', 0);
    setActiveTab('response');
    updateStatus(ref, { phase: 'unconfirmed' });
    chargeRetry = { owner: cred.ref, sig, key: idempotencyKey, ref };
  } finally {
    chargeFiring = false;
    renderCredSurfaces();
  }
}

/* A PAYMENT_FAILED webhook shape, built from the synchronous Rapyd rejection
   so the webhook tab reflects the failed MIT charge end-to-end. */
function paymentFailedEvent(ref, body, data) {
  const rapyd = data?.raw || {};
  return {
    type: 'PAYMENT_FAILED',
    status: rapyd.status || 'ERROR',
    raw: {
      type: 'PAYMENT_FAILED',
      data: {
        merchant_reference_id: ref,
        amount: body.amount,
        currency: body.currency,
        initiation_type: body.initiation_type,
        status: 'ERROR',
        failure_code: rapyd.error_code || data?.error || 'PAYMENT_ERROR',
        failure_message: rapyd.message || data?.message || 'The charge could not be processed.',
      },
    },
  };
}

/* The API-visible version of the silent token backfill — fires the real list
   GET, paints its response, and re-derives the credential rows. */
async function fireSync() {
  if (!customers.getCustomerId()) return;
  const mySeq = ++actionSeq;
  // The bucket on screen now — a profile switch mid-call can't misfile the cards.
  const key = customers.bucketKey();
  paintListRequest(false);
  setActiveTab('response');
  paintResponse(null, true, 'RETRIEVING…', null, mySeq);
  let httpStatus = 0, data = null;
  try {
    ({ httpStatus, data } = await customers.refreshTokens({ key }));
  } catch (err) {
    // refreshTokens never rejects; belt and braces so the panel can't stick
    // on RETRIEVING… (and no unhandled rejection from a click handler).
    data = { error: 'NETWORK_ERROR', message: err?.message || 'request failed' };
  }
  if (responseOwner !== mySeq) return; // a newer action owns the panel
  const ok = isOk(httpStatus, data);
  paintResponse(data, ok, ok ? 'SAVED CARDS RETRIEVED' : errLabel(httpStatus, data), httpStatus, mySeq);
}

/* On MIT-charge completion (surfaced by the ledger poller), close the form —
   the new payment tile is already in the list below. */
function maybeFinalizeCharge() {
  if (!pendingChargeRef) return;
  const e = getLedger().find((x) => x.reference === pendingChargeRef);
  if (e && (e.status === 'completed' || e.status === 'failed')) {
    pendingChargeRef = null;
    cofChargeRef = null;
  }
}

/* ── Boot ─────────────────────────────────────────────────── */
export function mount() {
  subscribeLedger(() => {
    if (state.leftView !== 'backoffice') return;
    renderWallet();
    maybeFinalizeRefund();
    maybeFinalizeCharge();
    if (!refundOpen) renderBody(); // never clobber a form the SE is mid-edit on
    if (!cofChargeRef) renderCof(); // same rule for the charge form (fireCharge repaints itself)
    else refreshDeclineSlots(); // …but a late PAYMENT_FAILED notice still lands on its row
    // renderBody() above already repainted the customer view's own rows.
  });

  // Credentials changing (webhook harvest, sync backfill, profile re-key)
  // repaint the customer-on-file card — but never over an open charge form.
  customers.subscribeCustomers(() => {
    if (state.leftView !== 'backoffice') return;
    if (!cofChargeRef) renderCredSurfaces();
  });

  const root = $('#backoffice');

  // hover a completed tile → prepared GET preview on the right;
  // hover the customer card → prepared saved-cards GET
  root.addEventListener('mouseover', (e) => {
    if (firing || chargeFiring) return;
    // Customer view: hovering the card previews the retrieve rather than the
    // saved-cards list — that view's headline action is the customer object.
    if (view === 'customer') {
      if (!e.target.closest('.bo-detail-card') || cofChargeRef || lastHoverRef === 'cus') return;
      lastHoverRef = 'cus';
      paintCustomerGetRequest(true);
      setActiveTab('request');
      return;
    }
    if (view !== 'list') return;
    const cof = e.target.closest('.bo-cof-card');
    if (cof && !cofChargeRef && customers.getCustomerId()) {
      if (lastHoverRef === 'cof') return;
      lastHoverRef = 'cof';
      paintListRequest(true);
      setActiveTab('request');
      return;
    }
    const tile = e.target.closest('.bo-tile.clickable');
    if (!tile || tile.dataset.ref === lastHoverRef) return;
    const entry = getEntry(tile.dataset.ref);
    if (!entry?.payment_id) return;
    lastHoverRef = tile.dataset.ref;
    paintGetRequest(entry, true);
    setActiveTab('request');
  });
  root.addEventListener('mouseleave', () => { lastHoverRef = null; });

  root.addEventListener('click', (e) => {
    // navigation
    if (e.target.closest('#bo-back')) { view = 'list'; detailRef = null; refundOpen = false; lastHoverRef = null; renderBody(); renderCof(); return; }
    const tile = e.target.closest('.bo-tile.clickable');
    if (tile && view === 'list') { retrieveAndOpen(tile.dataset.ref); renderCof(); return; }
    const payoutTile = e.target.closest('.bo-tile.clickable-payout');
    if (payoutTile && view === 'list') { retrievePayoutTile(payoutTile.dataset.payoutRef); return; }

    // customer on file
    if (e.target.closest('#bo-cof-open')) {
      view = 'customer'; detailRef = null; refundOpen = false; lastHoverRef = null;
      renderBody(); renderCof(); // renderCof empties itself outside the list view
      return;
    }
    if (e.target.closest('#bo-cus-retrieve')) { fireRetrieveCustomer(); return; }
    if (e.target.closest('#bo-cus-create')) { paintCreateBeat(); return; }
    if (e.target.closest('#bo-cof-sync')) { fireSync(); return; }
    const chargeBtn = e.target.closest('.bo-cof-charge[data-charge]');
    if (chargeBtn && !chargeBtn.disabled) { openChargeForm(chargeBtn.dataset.charge); return; }
    if (e.target.closest('#bo-charge-cancel')) { closeChargeForm(); return; }
    if (e.target.closest('#bo-charge-fire')) { fireCharge(); return; }

    // refund form
    if (e.target.closest('#bo-refund-open')) { openRefundForm(); return; }
    if (e.target.closest('#bo-refund-cancel')) { refundOpen = false; renderBody(); return; }
    const scopeBtn = e.target.closest('#bo-refund-scope [data-scope]');
    if (scopeBtn) { selectScope(scopeBtn.dataset.scope); return; }
    // Full-refund route cards AND the partial currency selector both pick the
    // denomination — route through the same handler.
    const routeBtn = e.target.closest('.bo-route[data-route], #bo-refund-curseg [data-route]');
    if (routeBtn) { setRefundRoute(routeBtn.dataset.route); return; }
    if (e.target.closest('#bo-refund-fire')) { fireRefund(); return; }
  });

  root.addEventListener('input', (e) => {
    if (e.target.id === 'bo-refund-amount') { onAmountInput(e.target.value); return; }
    if (e.target.id === 'bo-charge-amount') { onChargeAmountInput(e.target.value); return; }
    if (e.target.id === 'bo-refund-reason') {
      form.reason = e.target.value;
      const entry = getEntry(detailRef);
      if (entry) paintRefundRequest(currentRefundBody(entry)); // live body, form DOM untouched
    }
  });
}
