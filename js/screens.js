/* ─────────────────────────────────────────────────────────────
   Left-panel post-payment screens: processing → (inline 3DS) →
   success / error. The terminal screen is driven by the real
   PAYMENT_COMPLETED / PAYMENT_FAILED webhook (see webhooks.js).

   The event's raw.data reaches innerHTML here (descriptor, last4,
   currency), so every non-constant interpolation goes through esc().
   webhooks.js only hands over TRUSTED events, but a payment object is
   still third-party data — escaping is the renderer's job regardless.
   ───────────────────────────────────────────────────────────── */

import { VERTICALS, activeProduct, depositFor } from './verticals.js';
import { state, setState } from './state.js';
import { esc } from './ui.js';
import { brandLabel } from './sync.js';
import { getEntry } from './ledger.js';
import { markResultShown, landOn } from './steps.js';
import { clearCart } from './site/cart.js';
import { siteHeaderHTML } from './site/chrome.js';
import { isSignedIn } from './site/session.js';
import { seamWrapHTML, SEAM_LABELS, seamExtWrapHTML, setAddress } from './seam.js';
import { EXT3DS_ISSUER } from './ext3ds.js';
import { proc } from './proc-timing.js';

const host = () => document.getElementById('checkout');
const set3DSWidth = (on) => document.querySelector('.browser')?.classList.toggle('wide-3ds', on);
/* End screens always render in the standard narrow card — the toolkit's
   wide stage would otherwise stretch the success/error layout. */
const resetWide = () => document.querySelector('.browser')?.classList.remove('wide-tk');

/* "Visa ending 1111" / "Apple Pay" / "Google Pay ending 4242" — plain text;
   factsHTML() escapes it. The scheme comes from sync.js's one brandLabel()
   (null = unknown, so the request snapshot's network can fill in). */
const WALLETS = new Set(['Apple Pay', 'Google Pay']);
function cardLabel(pay, lp) {
  const pmd = pay.payment_method_data || {};
  const hint = `${pmd.type || ''} ${pmd.name || ''}`;
  const last4 = pmd.last4 || lp.last4;
  const ending = last4 ? ` ending ${last4}` : '';
  const network = brandLabel(hint, null) || lp.network || null;
  if (WALLETS.has(network)) return `${network}${ending}`; // a wallet names itself even without last4
  if (network && last4) return `${network}${ending}`;
  if (last4) return `Card${ending}`;
  return '—';
}

/* Standalone annotations rendered OUTSIDE the client-site window. */
function setOffstage(html) {
  const el = document.getElementById('offstage');
  if (!el) return;
  el.innerHTML = html || '';
  el.hidden = !html;
}

/* ── Customer's bank-app view (statement descriptor) ─────────
   Reads the real payment from the terminal webhook when present,
   falling back to the request snapshot (state.lastPayment). Shows
   the FX variant (charged currency big, original small) when the
   payment carries FX fields — reactive once FX is configured. */
function bankViewHTML(event) {
  const pay = event.raw?.data || {};
  const lp = state.lastPayment || {};
  const descriptor = pay.statement_descriptor || lp.descriptor;
  if (!descriptor) return '';

  // When FX was configured, drive the figures off the checkout snapshot so the
  // statement matches exactly what the customer saw: `charged` is what hit the
  // card (main line); `base` is the merchant's price (the small original line,
  // shown only when the customer paid in a different currency, i.e. 'buy').
  const fx = lp.fx;
  let currency, amount, isFx = false, origCurrency, origAmount;
  if (fx) {
    currency = fx.charged.currency;
    amount = fmtAmount(fx.charged.amount);
    isFx = fx.charged.currency !== fx.base.currency;
    origCurrency = fx.base.currency;
    origAmount = fx.base.amount;
  } else {
    currency = pay.currency_code || lp.currency || '';
    amount = fmtAmount(pay.amount ?? lp.amount);
  }

  const main = `− ${amount} ${currency}`;
  const d = new Date();
  const when = `${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })} ${d.getFullYear()}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

  return `
    <div class="bank-view">
      <div class="bank-view-label">Customer's bank app · <code>statement_descriptor</code></div>
      <div class="bank-card">
        <div class="bank-ico">↑</div>
        <div class="bank-info">
          <div class="bank-desc">${esc(descriptor)}</div>
          <div class="bank-date">${when}</div>
        </div>
        <div class="bank-amt">
          <div class="bank-amt-main">${esc(main)}</div>
          ${isFx ? `<div class="bank-amt-fx">− ${esc(fmtAmount(origAmount))} ${esc(origCurrency)}</div>` : ''}
        </div>
      </div>
    </div>`;
}
function fmtAmount(a) {
  const n = Number(a);
  return Number.isFinite(n) ? n.toFixed(2) : (a ?? '—');
}
/* What the customer paid — the lastPayment snapshot already holds the converted
   figure (under 'buy'), so success/decline screens match the checkout total. */
function paidLabel() {
  const lp = state.lastPayment;
  if (lp && lp.amount != null) return `${fmtAmount(lp.amount)} ${lp.currency || ''}`.trim();
  const p = activeProduct();
  return `${p.amount} ${p.currency}`;
}

export const PROC_LOCK_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2.5"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg>`;
const STEP_TICK_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.6 6.6 11.6 12.6 4.6"></path></svg>`;

/* The processing screens (Agreed 3 Dec, obsProc): one per moment, not per
   flow — every card payment shows the same 'pay' screen, because the shop
   can't know a 3DS is coming until Rapyd answers. `steps` is the shopper's
   checklist; `at` is the step in progress (the ones before it are ticked).
     pay      P07 / P07T   after Pay, before Rapyd answers
     ext      P07E         before the merchant's own 3DS (its issuer page opens over it)
     confirm  P07V         back from Rapyd's 3DS, waiting for Rapyd
     charge   P07W         the merchant's 3DS passed, the Rapyd charge runs
     received              Rapyd's own page / toolkit took the payment
     unknown               no answer to the create call — don't pay again
   The add-card pair (P11T 'check', P11V 'save') lives in site/add-card.js. */
const PAY_STEPS = ['Payment details sent', 'Checking with your bank', 'Confirm it’s you, if your bank asks', 'Order confirmed'];
const BACK_STEPS = ['Payment details sent', 'Verified with your bank', 'Confirming with Rapyd', 'Order confirmed'];
export const PROC_SCREENS = {
  pay: { title: 'Processing your payment', sub: 'We’re sending your payment securely. This usually takes a few seconds.', steps: PAY_STEPS, at: 1 },
  ext: { title: 'Processing your payment', sub: 'We’re checking your card with your bank. They may ask you to confirm it’s you.', steps: PAY_STEPS, at: 1 },
  confirm: { title: 'Confirming your payment', sub: 'Your bank has answered. We’re waiting for Rapyd to confirm the payment.', steps: BACK_STEPS, at: 2 },
  charge: { title: 'Confirming your payment', sub: 'Your bank has answered. We’re sending the payment to Rapyd.',
    steps: ['Payment details sent', 'Verified with your bank', 'Charging your card', 'Order confirmed'], at: 2 },
  received: { title: 'Confirming your payment', sub: 'We’ve received your payment. We’re waiting for Rapyd to confirm it.',
    steps: ['Payment details sent', 'Checking with your bank', 'Confirming with Rapyd', 'Order confirmed'], at: 2 },
  unknown: { title: 'Confirming your payment', sub: 'We didn’t hear back in time — checking whether your payment went through. Please don’t pay again.',
    steps: ['Payment details sent', 'Confirming with Rapyd', 'Order confirmed'], at: 1 },
};
/** The 20 s line (Agreed 3 Dec) — replaces the subtitle in place. P07P's
    'taking a little longer than usual' wording; the polling screens (8 s /
    5:00) extend this line rather than add a second one. */
export const PROC_SLOW_SUB = 'This is taking a little longer than usual. Please stay on this page.';

/** The checklist under a processing screen. `steps` are literals; escaped anyway. */
export function procStepsHTML(steps, at) {
  return `<ol class="proc-steps">${steps.map((label, i) => {
    const cls = i < at ? 'done' : i === at ? 'now' : '';
    return `<li class="${cls}"><i aria-hidden="true">${i < at ? STEP_TICK_SVG : ''}</i>${esc(label)}</li>`;
  }).join('')}</ol>`;
}

/** Swap the subtitle of the processing screen on the page for the slow line. */
export function showProcSlow() {
  const el = document.querySelector('#checkout .screen.proc .proc-sub');
  if (el) el.textContent = PROC_SLOW_SUB;
}

/** `kind` is a PROC_SCREENS key (an unknown one reads as 'pay'). A page of the
    merchant site, like the result screens — its header on top, then a calm,
    centred card: spinner, the step, what is being paid to whom, and the
    shopper's checklist. Not a result: markResultShown() is left to the
    terminal screen. Starts the 0.8 s minimum and the 20 s slow line
    (proc-timing.js). */
export function renderProcessing(kind = 'pay') {
  const s = PROC_SCREENS[kind] || PROC_SCREENS.pay;
  set3DSWidth(false);
  resetWide();
  setOffstage(null);
  const v = VERTICALS[state.vertical];
  host().innerHTML = `${siteHeaderHTML('checkout')}<main class="site-main site-narrow">
    <div class="screen proc" role="status" aria-live="polite" data-proc="${esc(kind)}">
      <div class="proc-spinner" aria-hidden="true"></div>
      <div class="proc-title">${esc(s.title)}</div>
      <div class="proc-sub">${esc(s.sub)}</div>
      <div class="proc-meta">
        <span>${esc(v.merchant)}</span>
        <span class="proc-amt">${esc(paidLabel())}</span>
      </div>
      ${procStepsHTML(s.steps, s.at)}
      <div class="proc-secure">${PROC_LOCK_SVG}Please don’t refresh or close this page.</div>
    </div>
  </main>`;
  proc.shown(showProcSlow);
}

const LOCK_SVG = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#5b564d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="11" rx="2.5"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path><circle cx="12" cy="15.5" r="1.3" fill="#5b564d"></circle></svg>`;

/* The challenge URL is Rapyd's redirect_url — only http(s) may load in the
   frame: a javascript:/data: src would run in (or be framed by) this origin. */
function safeFrameUrl(url) {
  const u = String(url ?? '').trim();
  return /^https?:\/\//i.test(u) ? u : 'about:blank'; // Rapyd's redirect_url is always absolute
}

export function render3DS(url) {
  proc.left(); // never delayed: the challenge paints at once
  set3DSWidth(true);
  setOffstage(null);
  host().innerHTML = `
    <div class="screen-3ds">
      <div class="screen-3ds-bar">
        <span class="tds-ico">${LOCK_SVG}</span>
        <div>
          <div class="screen-3ds-title">3-D Secure verification</div>
          <div class="screen-3ds-sub">Your bank needs to confirm it’s you — follow the steps below to finish paying.</div>
        </div>
      </div>
      ${seamWrapHTML(`<iframe class="tds-frame" src="${esc(safeFrameUrl(url))}" title="3-D Secure challenge"></iframe>`, SEAM_LABELS.tds, 'seam-tds')}
    </div>`;
}

/* ── External 3DS: the merchant's own provider (SIMULATED) ──────
   A MID set up for an external 3DS provider (js/ext3ds.js) authenticates
   BEFORE any Rapyd call. This page stands in for that provider's challenge —
   an issuer page on the issuer's domain, so it is neither the merchant's skin
   nor Rapyd: fixed neutral greys and a slate accent (css .x3ds-*), its own
   grey seam marker (seamExtWrapHTML), never the Rapyd one.

   `info` = { merchant, amount, card } (plain text, escaped here). `auto` =
   null for a challenge (the shopper picks: Pass / Fail, or the simulator's
   Frictionless shortcut), or 'frictionless' / 'fail' to answer by itself
   after a beat — the SE's preset (drawer). `onChoice(choice)` gets an
   ext3ds.js EXT3DS_CHOICES value, once, and only while this page is up.
   `over` = open it as a modal over the processing screen on the page (U06,
   Agreed 3 Dec) instead of in place of it; with no processing screen up it
   falls back to the full page. */
const SHIELD_SVG = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4.2-2.9 7.7-7 9-4.1-1.3-7-4.8-7-9V6l7-3z"></path><path d="M9 12l2 2 4-4"></path></svg>`;
let x3dsToken = 0;
export function renderExternal3DS(info, { auto = null, onChoice, over = false } = {}) {
  const overlay = over && !!host().querySelector('.screen.proc');
  proc.left(); // the issuer page is up: no slow line behind it, nothing to hold
  if (!overlay) set3DSWidth(true);
  resetWide();
  setOffstage(null);
  const token = ++x3dsToken;
  const issuer = EXT3DS_ISSUER;
  setAddress(issuer.host, issuer.path, false); // the issuer's domain: not the merchant's, not Rapyd's
  const facts = [['Merchant', info.merchant], ['Amount', info.amount], ['Card', info.card]]
    .map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
  const body = auto
    ? `
      <div class="x3ds-title">Checking with your bank…</div>
      <p class="x3ds-sub">${esc(issuer.name)} is confirming this purchase. This only takes a moment.</p>
      <div class="x3ds-facts">${facts}</div>
      <div class="x3ds-wait"><span class="x3ds-spin"></span>Authenticating</div>`
    : `
      <div class="x3ds-title">Verify it’s you</div>
      <p class="x3ds-sub">${esc(issuer.name)} wants to confirm this purchase. In a real challenge you’d enter a one-time code or approve it in your banking app.</p>
      <div class="x3ds-facts">${facts}</div>
      <div class="x3ds-actions">
        <button type="button" class="x3ds-btn" data-x3ds="challenge-fail">Fail</button>
        <button type="button" class="x3ds-btn primary" data-x3ds="challenge-pass">Pass</button>
      </div>
      <button type="button" class="x3ds-link" data-x3ds="frictionless">Frictionless — authenticate without a challenge</button>`;
  const stage = `
    <div class="x3ds-stage">
      ${seamExtWrapHTML(`
        <div class="x3ds" id="x3ds">
          <div class="x3ds-head">
            <span class="x3ds-shield">${SHIELD_SVG}</span>
            <div class="x3ds-brand"><b>${esc(issuer.name)}</b><span>Verified by ${esc(issuer.name)}</span></div>
            <span class="x3ds-sim">Simulator</span>
          </div>
          <div class="x3ds-body">${body}</div>
          <div class="x3ds-foot">Simulated authentication — no real bank is contacted.</div>
        </div>`)}
    </div>`;
  if (overlay) {
    host().querySelector('.x3ds-overlay')?.remove();
    host().insertAdjacentHTML('beforeend', `<div class="x3ds-overlay" role="dialog" aria-modal="true" aria-label="${esc(issuer.name)} verification">${stage}</div>`);
  } else {
    host().innerHTML = stage;
  }
  let done = false;
  const choose = (choice) => {
    // Once, and only while THIS page is the one on screen (a reset or a newer
    // render must not answer for it).
    if (done || token !== x3dsToken || !document.getElementById('x3ds')) return;
    done = true;
    onChoice?.(choice);
  };
  if (auto) {
    setTimeout(() => choose(auto === 'fail' ? 'frictionless-fail' : 'frictionless'), 1400);
    return;
  }
  host().querySelectorAll('[data-x3ds]').forEach((btn) =>
    btn.addEventListener('click', () => choose(btn.dataset.x3ds)));
}

/* Receipt rows. Values are set in the UI face, not mono, and are not
   click-to-copy: a receipt is something a shopper reads, and the mono +
   "Copied ✓" treatment made it read as a debug dump. The ids the SE needs —
   payment, reference, customer — are one pane to the right.
   Values are plain text (card label, amounts) and escaped here. `tail` is a
   last row built (and escaped) by the caller — P07Q's status pill. */
function factsHTML(rows, tail = '') {
  return `<div class="screen-facts rise-4">` + rows
    .filter(([, value]) => value != null && value !== '')
    .map(([label, value]) => `<div><span>${esc(label)}</span><b>${esc(value)}</b></div>`)
    .join('') + tail + `</div>`;
}

/* A shop's order number. Derived from the demo reference's own timestamp, so it
   is stable for the run and the SE can still tie it to the pb_* reference in
   the right pane — but it reads like something a store would print. */
function orderNumber() {
  const ref = state.reference || '';
  const digits = ref.replace(/\D/g, '');
  return digits ? `#${digits.slice(-4)}` : '#0001';
}

const CHECK_SVG = `<svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"></path></svg>`;
const CROSS_SVG = `<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><path d="M7 7l10 10"></path><path d="M17 7L7 17"></path></svg>`;

function badgeHTML(kind) {
  const err = kind === 'err';
  return `
    <div class="cs-badge-wrap">
      <span class="cs-ring ${err ? 'err' : ''}"></span>
      <span class="cs-glow ${err ? 'err' : ''}"></span>
      <span class="cs-badge ${err ? 'err' : 'ok'}">${err ? CROSS_SVG : CHECK_SVG}</span>
    </div>`;
}

/* What the order was, from the ledger entry the flow recorded for this payment
   (verticals.js orderItems) — "Oak Lounge Chair × 2, Walnut Monitor Riser". */
function itemsLabel() {
  const items = getEntry(state.reference)?.items;
  if (!Array.isArray(items) || !items.length) return null;
  return items.map((i) => (i.qty > 1 ? `${i.name} × ${i.qty}` : i.name)).join(', ');
}

/* The terminal screens are pages of the merchant site: its header stays on top
   (its links reset the flow — steps.js navigate), the receipt sits below. */
function sitePage(inner) {
  markResultShown();
  return `${siteHeaderHTML('checkout')}<main class="site-main site-narrow">${inner}</main>`;
}

/* Both terminal screens wait out the processing screen's 0.8 s minimum
   (proc-timing.js) — a fast answer must not flash past it. */
export function renderSuccess(event = {}) {
  proc.paint(() => paintSuccess(event));
}
function paintSuccess(event) {
  set3DSWidth(false);
  resetWide();
  const v = VERTICALS[state.vertical];
  const pay = event.raw?.data || {};
  const lp = state.lastPayment || {};
  const items = itemsLabel();
  // A wallet deposit (js/site/wallet.js) bought nothing from the bag — the
  // bag stays as it was, and the receipt leads back to the wallet.
  const dep = depositFor();
  // Paid — the bag has been bought. Emptied before the header renders, so its
  // badge reads 0. (A decline leaves the bag alone: the shopper retries it.)
  if (!dep) clearCart();
  // Product/AFT-aware copy: the flow picks the note at pay time (e.g. the
  // crypto "wallet funded, buy later" variant when is_direct_purchase=false).
  const note = lp.note || v.successNote;
  // A receipt, not a debug dump: the rows below are what a shopper would see —
  // ids they might quote back, and the payment's own status. The stored-
  // credential mechanics (card_*** / network_reference_id / initiation_type /
  // AFT) live in the engine room, and the SE narrates them.
  // (factsHTML drops null/empty values, so absent rows simply don't render.)
  host().innerHTML = sitePage(`
    <div class="screen success">
      ${badgeHTML('ok')}
      <div class="screen-title rise-1">${esc(dep ? dep.cta : successVerb(v))} confirmed</div>
      <div class="screen-sub rise-2">${esc(v.merchant)} · <strong>${esc(paidLabel())}</strong></div>
      ${note ? `<div class="screen-next rise-3">${esc(note)}</div>` : ''}
      ${factsHTML([
        ['Order', orderNumber()],
        ['Items', items],
        ['Paid', paidLabel()],
        ['Method', cardLabel(pay, lp)],
        ['Saved card', lp.credential_label],
      ])}
      <div class="screen-actions rise-5">
        ${dep
          ? `<button class="cs-secondary" data-land="shop">Continue shopping</button>
             <button class="co-cta site-cta" data-land="wallet">Back to wallet</button>`
          : `${isSignedIn() ? `<button class="cs-secondary" data-land="orders">View orders</button>` : ''}
             <button class="co-cta site-cta" data-land="shop">Continue shopping</button>`}
      </div>
    </div>`);
  // bank-app view lives OUTSIDE the client window
  setOffstage(bankViewHTML(event));
  wireReset();
}

/* `opts.note` replaces the decline sentence — the external-3DS stop uses it
   ("We couldn't verify this payment with your bank"). Always a literal from
   the caller, never gateway text. */
export function renderError(event = {}, opts = {}) {
  proc.paint(() => paintError(event, opts));
}
function paintError(event, opts) {
  set3DSWidth(false);
  resetWide();
  setOffstage(null);
  const v = VERTICALS[state.vertical];
  const pay = event.raw?.data || {};
  const lp = state.lastPayment || {};
  // One sentence, always ours. The gateway's own message (and any SDK error that
  // reached this far) is engine-room material — printing it here put strings like
  // "Failed to fetch" in front of the shopper.
  const note = opts.note || 'Your card was declined — no charge was made. Try a different card, or contact your bank if it keeps happening.';
  const dep = depositFor();
  host().innerHTML = sitePage(`
    <div class="screen error">
      ${badgeHTML('err')}
      <div class="screen-title rise-1">Payment declined</div>
      <div class="screen-sub rise-2">${esc(v.merchant)} · <strong>${esc(paidLabel())}</strong></div>
      <div class="screen-next err rise-3">${esc(note)}${dep ? ' Your balance hasn’t changed.' : ' Your items are still in your bag.'}</div>
      ${factsHTML([
        ['Order', orderNumber()],
        ['Method', cardLabel(pay, lp)],
      ])}
      <div class="screen-actions rise-5">
        ${dep ? backToWallet : `<button class="cs-secondary" data-land="bag">Back to bag</button>`}
        <button class="co-cta site-cta" data-land="checkout">Try a different card</button>
      </div>
    </div>`);
  wireReset();
}

/* P07Q (Agreed 3 Dec, obsProc): the 5-minute watch ended and Rapyd hasn't
   given a final answer — the payment may still go through, so the shopper
   must not pay again. Not a decline: the bag is left alone and the order
   reads Pending; the ledger's own poller settles it later. */
export const STILL_CONFIRMING = {
  title: 'We’re still confirming your payment',
  note: 'Your payment hasn’t been confirmed yet. Please don’t pay again — your order will update as soon as it’s confirmed.',
  status: 'Pending confirmation',
};
const CLOCK_SVG = `<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5V12l3 2"></path></svg>`;

export function renderStillConfirming() {
  proc.paint(paintStillConfirming);
}
function paintStillConfirming() {
  set3DSWidth(false);
  resetWide();
  setOffstage(null);
  const v = VERTICALS[state.vertical];
  const s = STILL_CONFIRMING;
  const facts = factsHTML([
    ['Order', orderNumber()],
    ['Items', itemsLabel()],
    ['Amount', paidLabel()],
  ], `<div><span>Status</span><b><span class="screen-pend">${esc(s.status)}</span></b></div>`);
  host().innerHTML = sitePage(`
    <div class="screen pending" role="status">
      <div class="cs-badge-wrap"><span class="cs-badge pend">${CLOCK_SVG}</span></div>
      <div class="screen-title rise-1">${esc(s.title)}</div>
      <div class="screen-sub rise-2">${esc(v.merchant)} · <strong>${esc(paidLabel())}</strong></div>
      <div class="screen-next rise-3">${esc(s.note)}</div>
      ${facts}
      <div class="screen-actions rise-5">
        ${isSignedIn() ? `<button class="cs-secondary" data-land="orders">View orders</button>` : ''}
        <button class="co-cta site-cta" data-land="shop">Continue shopping</button>
      </div>
    </div>`);
  wireReset();
}

/* The hosted page's cancel return (cancel_checkout_url): the shopper left
   Rapyd's page and is back on the MERCHANT's site — its header, its words.
   Nothing was charged; the bag is untouched. Not an error: no badge. */
export function renderCancelled() {
  set3DSWidth(false);
  resetWide();
  setOffstage(null);
  const v = VERTICALS[state.vertical];
  const dep = depositFor();
  host().innerHTML = sitePage(`
    <div class="screen cancelled">
      <div class="screen-title rise-1">Payment cancelled</div>
      <div class="screen-sub rise-2">${esc(v.merchant)} · <strong>${esc(paidLabel())}</strong></div>
      <div class="screen-next rise-3">You left the payment page — nothing was charged.${dep ? ' Your balance hasn’t changed.' : ' Your items are still in your bag.'}</div>
      <div class="screen-actions rise-5">
        ${dep ? backToWallet : `<button class="cs-secondary" data-land="bag">Back to bag</button>`}
        <button class="co-cta site-cta" data-land="checkout">Return to checkout</button>
      </div>
    </div>`);
  wireReset();
}

const backToWallet = `<button class="cs-secondary" data-land="wallet">Back to wallet</button>`;

function successVerb(v) {
  return v.cta === 'Deposit' ? 'Deposit' : v.cta === 'Buy' ? 'Purchase' : 'Payment';
}

/* Both terminal screens' buttons reset the flow (fresh reference, fresh watch)
   and land on a page of the site — the shop, the orders, the bag or straight
   back into the checkout. The labels are the SHOP's words, not the demo's:
   "Run another payment" was a control the SE reads out, printed where a store
   would say "Continue shopping". */
function wireReset() {
  host().querySelectorAll('[data-land]').forEach((btn) =>
    btn.addEventListener('click', () => { landOn(btn.dataset.land); setState({}); }));
}
