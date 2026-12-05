/* ─────────────────────────────────────────────────────────────
   Own Card Fields flow (PCI-DSS model).
   Merchant fields collect the card; submit fires the real Rapyd
   POST /v1/payments. Focus/typing highlights + updates the live
   request body. The final success/error screen is driven by the
   real webhook (with a Retrieve-Payment fallback). 3DS renders inline.

   Stored-credential additions (card-on-file / recurring / AFT):
   · First payment — a customer-facing "save my card" checkbox plus an
     SE strategy (the demo-controls drawer's Payment behaviour section,
     opened from the "Strategy" link): storage vault/token/both and the
     product-driven recurrence_type (one-time → unscheduled, subscription
     → recurring). Token saves run a TWO-BEAT submit: POST /v1/customers
     (enriched — AFT-ready) then POST /v1/payments with customer +
     save_payment_method. card_*** and network_reference_id are harvested
     from the PAYMENT_COMPLETED webhook (never PAYMENT_SUCCEEDED).
   · Returning customer — saved-card chips replace the form for one-time
     products; charge modes per credential: PAN+CVV re-entry, CVV-less
     PAN+network_reference_id (PCI), or the card_*** token. All CIT:
     initiation_type stays customer_present.
   · AFT (crypto / forex products) — enriched customer + payment_method_options
     {aft, purpose_code, special_condition_indicator, is_direct_purchase};
     the is_direct_purchase fork is a customer-facing toggle (buy now vs
     fund the fiat wallet). MIT recurring charges live in the back office,
     NOT here.

   External 3DS (a MID with tds:'external' — SC2; js/ext3ds.js): the
   merchant's OWN 3DS provider runs first, SIMULATED — a neutral issuer
   page in the frame and a "Simulated" card in the engine room. A pass
   puts its dummy results in payment_method_options (3d_version, cavv,
   eci, ds_trans_id — never 3d_required alongside) on the real POST
   /v1/payments; a fail stops the merchant before Rapyd: no call, no
   ledger entry, a skinned "couldn't verify" decline.

   Live mode: this flow collects NO card data at all. The PAN and CVV
   would travel through this demo's own (non-PCI) backend, so in live the
   form is replaced by a notice pointing at the Checkout Toolkit, whose
   hosted fields keep the card inside Rapyd. The backend refuses raw card
   data in live too (LIVE_RAW_CARD_FORBIDDEN) — this is the front door.
   ───────────────────────────────────────────────────────────── */

import { beatBadge } from '../tags/resolve.js';
import { state } from '../state.js';
import { VERTICALS, activeProduct, customerCharge, chargeText, fxSnapshot, productCta, orderItems } from '../verticals.js';
import { createDirectPayment, newReference } from '../api.js';
import { profileEwallet, nridAvailable, activeProfile } from '../profiles.js';
import { clientDetails } from '../client-details.js';
import { renderJSONView, highlightPaths } from '../json-view.js';
import { setActiveTab, setStatus, esc } from '../ui.js';
import { startWebhookWatch } from '../webhooks.js';
import { setPanel } from '../engine/sequence.js';
import { renderProcessing, render3DS, renderError, renderExternal3DS } from '../screens.js';
import {
  usesExternal3DS, ext3dsPreset, simulateExternal3DS, ext3dsDecision, externalTdsOptions,
  authRequestSummary, EXT3DS_PLACEHOLDER, EXT3DS_PMO_PATHS, EXT3DS_FIELD_MAP,
} from '../ext3ds.js';
import { setAddress, pagePath } from '../seam.js';
import {
  FIELD_MAP, detectBrand, brandLabel,
  formatNumber, formatExpiry, parseExpiry,
  luhn, expiryValid, savedCardExpired, cardExpiryLabel,
} from '../sync.js';
import { headersHTML, fillSignature, newSaltTimestamp } from '../signing.js';
import * as ledger from '../ledger.js';
import * as customers from '../customers.js';
import { identityMode, usesCustomer, reusableCreds, refreshIdentityChooser } from '../identity.js';
import {
  beatCardHTML, customerRequestCardHTML, customerResponseCardHTML,
  fillCustomerSignature, fireCreateCustomer, refreshAccountPanel,
} from '../customer-beat.js';
import {
  fxCardHTML, paymentResponseCardHTML, amountProblem, bodyAmount,
  LIVE_GATE_ERRORS, failureStatusText, httpsUrl, sendIdempotent, isUnknownOutcome,
  terminalHandler, cardSaveSlot, pendingCardSave, confirmingAfter3DS, stillConfirming,
} from './shared.js';
import { signOut } from '../site/session.js';
import { billingPeriod } from '../site/cart.js';
import { ownsPanel as directOwnsPanel, paintPanels as paintDirectPanels, setDirectPurchaseSource } from './direct-wallet.js';
import { repaintSite } from '../steps.js';

const $ = (s, r = document) => r.querySelector(s);

const card = { number: '', expiry: '', cvv: '', name: '' };
let tds = false;
let focusedId = null;
let sent = false;

/* stored-credential state (module-local — survives tab switches, resets only
   with the flow, matching `tds`) */
let save = false;              // customer-facing "save my card"
let storage = 'token';         // SE deck: 'vault' | 'token' | 'both'
let chargeMode = null;         // returning: 'cvv' | 'nrid' | 'token' (validated per credential)
let selectedCredRef = null;    // returning: which chip is active
let useDifferentCard = false;  // returning: fall back to the blank form
let directPurchase = true;     // AFT is_direct_purchase (customer-facing fork)
const saveSlot = cardSaveSlot(); // snapshot between submit and the trusted terminal event

const isLive = () => state.env === 'live';
/** Forget anything typed — a sandbox test PAN must not ride into a live repaint. */
function wipeCard() { card.number = ''; card.expiry = ''; card.cvv = ''; card.name = ''; }

/* ── stored-credential helpers ───────────────────────────── */
const isSubscription = () => activeProduct().billing === 'subscription';
const recurrenceType = () => (isSubscription() ? 'recurring' : 'unscheduled');
/* ── Storage-route availability ───────────────────────────────
   Two independent constraints, so they're resolved in ONE place:
   · token / both need a Rapyd customer → withdrawn from a guest
   · vault needs network_reference_id  → withdrawn on a no-NRID MID
     (customer-absent vault reuse would mean storing the CVV, which
     PCI-DSS forbids)
   Guest on a no-NRID MID withdraws BOTH — the card can't be stored at all,
   and the save checkbox itself has to say so. Keys match `storage` values. */
function storageAvailability() {
  const vault = nridAvailable();
  const token = usesCustomer();
  return { vault, token, both: vault && token, any: vault || token };
}
const firstAvailableStorage = () => {
  const a = storageAvailability();
  return a.token ? 'token' : a.vault ? 'vault' : null;
};
/** Never leave `storage` sitting on a route the current context withdrew. */
function ensureStorageValid() {
  if (storageAvailability()[storage]) return;
  const next = firstAvailableStorage();
  if (next) storage = next;
}
// Subscribing inherently stores the card — the checkbox locks on. But nothing
// can be saved when every route is withdrawn.
const effectiveSave = () => (save || isSubscription()) && storageAvailability().any;

// The returning view is CIT-only: one-time products reusing `unscheduled`
// credentials. Subscription products always run a fresh first payment here
// (their MIT reuse lives in the back office). Shared with identity.js, which
// uses the same list to decide whether "Returning customer" is selectable.
const returningCreds = reusableCreds;
// Returning is now an explicit identity choice, not an auto-detect —
// `useDifferentCard` remains a sub-state INSIDE returning mode ("use a
// different card" shows the blank form but still attaches the cus_***).
// An expired card still shows as a chip but can't be chosen (U09 1.8.7,
// decision 10). With no card left to charge, the shopper gets the blank form.
const usableCreds = () => returningCreds().filter(c => !savedCardExpired(c));
const isReturning = () => identityMode() === 'returning' && !useDifferentCard && usableCreds().length > 0;
function activeCredential() {
  const creds = usableCreds();
  return creds.find(c => c.ref === selectedCredRef) || creds[creds.length - 1] || null;
}
function modesFor(cred) {
  if (!cred) return [];
  if (cred.kind === 'token') return ['token'];
  const m = ['cvv'];
  if (cred.network_reference_id && nridAvailable()) m.push('nrid');
  return m;
}
function currentMode() {
  const modes = modesFor(activeCredential());
  return modes.includes(chargeMode) ? chargeMode : (modes[0] || null);
}
// A wallet deposit fixes it at false — it funds the shopper's balance (the
// product says so: site/wallet.js depositProduct), so there's no fork to show.
const isDirectPurchase = () => {
  const p = activeProduct();
  if (p.is_direct_purchase === false) return false;
  return isSubscription() ? true : directPurchase;
};
setDirectPurchaseSource(isDirectPurchase); // the wallet buttons on this page share the fork
const showsDirectPurchase = (p) => p.aft && !isSubscription() && p.is_direct_purchase !== false;

/* ── External 3DS (js/ext3ds.js) ─────────────────────────────
   The merchant's own provider authenticates only a card the merchant HOLDS: a
   fresh card or its own vault's PAN. A Rapyd card_*** charge carries no card
   data for the merchant's provider to check, so it runs as before.
   extAuth = { reference, phase: 'authenticating' | 'passed' | 'failed',
   request, result } for the payment that ran it; reset with the flow. */
let extAuth = null;
let extPending = null; // resolver of the provider page on screen — resolved null if abandoned
function extApplies() {
  if (isLive() || !usesExternal3DS(state)) return false;
  return !(isReturning() && activeCredential()?.kind === 'token');
}
const extFor = (reference) => (extAuth && reference && extAuth.reference === reference ? extAuth : null);
const extStopped = () => extFor(state.reference)?.phase === 'failed';

/* Put the provider's page in the frame and wait for its answer (an ext3ds.js
   EXT3DS_CHOICES value); null when the page was abandoned (flow reset). */
function runExternal3DS(info) {
  abandonExternal3DS();
  return new Promise((resolve) => {
    extPending = resolve;
    const preset = ext3dsPreset();
    renderExternal3DS(info, {
      auto: preset === 'challenge' ? null : preset,
      over: true, // U06: the issuer page opens over the processing screen
      onChoice: (choice) => { if (extPending === resolve) { extPending = null; resolve(choice); } },
    });
  });
}
function abandonExternal3DS() {
  const r = extPending;
  extPending = null;
  r?.(null);
}

/* ── Request bodies ──────────────────────────────────────── */
function displayBody() {
  const v = VERTICALS[state.vertical];
  const p = activeProduct();
  const returning = isReturning();
  const cred = returning ? activeCredential() : null;
  const mode = returning ? currentMode() : null;
  const aft = !!p.aft;
  const saveToken = !returning && effectiveSave() && storage !== 'vault';
  const cus = customers.getCustomerId();

  const body = {
    amount: bodyAmount(p), // raw text while invalid — the Pay button is gated on it
    currency: p.currency,
  };
  // No-FX flows must omit all three fields entirely — sending any of them
  // without the others errors the call. FX config lives on state.fx —
  // edited in the demo-controls drawer (app.js), not on this page.
  const fx = state.fx;
  if (fx.enabled && fx.requestedCurrency) {
    body.requested_currency = fx.requestedCurrency;
    body.fixed_side = fx.fixedSide;
    body.expiration = Math.floor(Date.now() / 1000) + 24 * 3600; // silent — not an SE-facing control
  }
  body.capture = true;
  // Collection wallet — the active sandbox profile's; live is injected server-side.
  const wallet = profileEwallet();
  if (wallet) body.ewallet = wallet;

  // customer: token saves/charges always reference the session cus_***;
  // a token-less AFT carries the enriched customer INLINE instead — both
  // documented shapes get demonstrated. A GUEST references no account — but
  // an AFT always needs its sender (Rapyd: MISSING_FIELDS CUSTOMER.DATE_OF_
  // BIRTH without one), so a guest's AFT carries the sender inline too.
  if (!usesCustomer()) {
    if (aft) body.customer = customers.enrichedCustomerBody();
  } else {
    // A token-less AFT with no customer yet carries the enriched customer
    // INLINE — the other documented shape, still worth demonstrating.
    const inlineAft = !cus && aft && !saveToken && !(returning && cred?.kind === 'token');
    // Otherwise the chosen identity attaches the session cus_*** — including a
    // vault-only or save-less "Create an account" run, and a returning customer
    // entering a different card (still the same account).
    body.customer = inlineAft ? customers.enrichedCustomerBody() : (cus || '(created on submit)');
  }

  body.merchant_reference_id = state.reference || '(assigned on submit)';
  // NO complete/error_payment_url here: those are for full-redirect flows.
  // With the embedded 3DS iframe they'd render inside the frame after the
  // ACS and flash before the webhook-driven success screen takes over.
  body.statement_descriptor = v.descriptor;
  body.description = p.name; // human-readable mirror of merchant_reference_id

  if (returning && cred?.kind === 'token') {
    body.payment_method = cred.card_id; // the token IS the payment method — no card data
  } else if (returning && cred) {
    // PCI vault reuse — the merchant re-sends its stored PAN; the customer
    // either re-types the CVV or the stored network_reference_id replaces it.
    const fields = {
      number: cred.number,
      expiration_month: cred.expiration_month,
      expiration_year: cred.expiration_year,
    };
    if (mode === 'nrid') fields.network_reference_id = cred.network_reference_id || '(from first payment)';
    else fields.cvv = card.cvv;
    fields.name = cred.name;
    body.payment_method = { type: cred.type, fields };
  } else {
    const { type } = detectBrand(card.number);
    const { month, year } = parseExpiry(card.expiry);
    const fields = {
      number: card.number.replace(/\s/g, ''),
      expiration_month: month,
      expiration_year: year,
      cvv: card.cvv,
      name: card.name,
    };
    // Authorising the card for reuse — the product's billing nature picks the
    // scheme intent (one-time → unscheduled, subscription → recurring).
    if (effectiveSave()) fields.recurrence_type = recurrenceType();
    body.payment_method = { type, fields };
  }
  // Live: no card data is collected here (see the header) — say so in the
  // body rather than show an empty PAN shape.
  if (isLive()) body.payment_method = '(not collected in live — use the Checkout Toolkit)';

  // Everything on this page is customer-present (CIT) — MIT lives in back office.
  body.initiation_type = 'customer_present';

  const pmo = {};
  if (extApplies()) {
    // The merchant's own 3DS results (dummy — simulated provider), or what
    // they will be until it has run. Rapyd's own 3DS is NOT requested
    // alongside: the external-3DS request carries no 3d_required (ext3ds.js).
    Object.assign(pmo, externalTdsOptions(extFor(state.reference)?.result) || EXT3DS_PLACEHOLDER);
  } else if (tds) pmo['3d_required'] = true;
  if (aft) {
    pmo.aft = true;
    pmo.is_direct_purchase = isDirectPurchase();
    pmo.purpose_code = p.purpose_code;
    // Only where the pack sets one — forex's AFT carries none (packs.js).
    if (p.special_condition_indicator) pmo.special_condition_indicator = p.special_condition_indicator;
  }
  if (Object.keys(pmo).length) body.payment_method_options = pmo;

  // 3DS can trigger even when 3d_required is false (SCA cards) — carry the
  // context that optimises it on every customer-present call. Dummy address,
  // harvested client_details; ip_address is injected server-side.
  body.address = customers.demoAddress();
  body.client_details = clientDetails();

  if (saveToken) body.save_payment_method = true; // token path only — vault adds NO fields
  return body;
}
function postBody() {
  const b = displayBody();
  // Defence in depth: an external-3DS payment never leaves without a PASSED
  // result (pay() stops on a fail) — placeholders must never reach Rapyd.
  if (extApplies() && !externalTdsOptions(extFor(state.reference)?.result)) {
    throw new Error('External 3DS has not passed — not calling Rapyd');
  }
  b.merchant_reference_id = state.reference;
  return { ...b, env: state.env, profile: state.profile };
}

/* ── Left panel markup ───────────────────────────────────── */
function directPurchaseHTML() {
  // Customer-facing AFT fork — direct purchase vs funding the balance. The
  // words are the product's (packs.js `dpLabels`): "Buy BTC now" on crypto.
  const [now, later] = Array.isArray(activeProduct().dpLabels) ? activeProduct().dpLabels : ['Buy now', 'Add funds, buy later'];
  return `
    <div class="cof-dp" id="cof-dp">
      <button type="button" data-dp="1" class="${directPurchase ? 'active' : ''}">${esc(now)}</button>
      <button type="button" data-dp="0" class="${!directPurchase ? 'active' : ''}">${esc(later)}</button>
    </div>`;
}

/* A shopper's saved-card chip: brand, last four, expiry. WHICH storage route
   holds it (Rapyd token vs the merchant's own vault) and whether it carries a
   network_reference_id are engine-room facts — they show in the request body
   and the back office, not on the storefront. */
export function chipHTML(c, active, now = new Date()) {
  // last4/expiry/brand can arrive from the list endpoint — escaped like any API data
  const exp = cardExpiryLabel(c);
  const expired = savedCardExpired(c, now);
  return `
    <button type="button" class="cof-chip ${expired ? 'expired' : active ? 'active' : ''}" data-cred="${esc(c.ref)}"${expired ? ' disabled' : ''}>
      <span class="cof-chip-brand">${esc(c.brand || 'Card')}</span>
      <span class="cof-chip-num">···· ${esc(c.last4 || '····')}</span>
      <span class="cof-chip-exp">${expired ? 'Expired ' : ''}${esc(exp)}</span>
    </button>`;
}

function returningHTML() {
  const p = activeProduct();
  const creds = returningCreds();
  const cred = activeCredential();
  const mode = currentMode();
  const first = customers.getIdentity().name.split(' ')[0];
  return `
    <div class="cof-returning" id="cof-returning">
      <div class="cof-head">
        <span class="cof-welcome">Welcome back, ${esc(first)}</span>
        <button type="button" class="cof-link" id="cof-different">Use a different card</button>
      </div>
      <div class="cof-chips">${creds.map(c => chipHTML(c, c.ref === cred?.ref)).join('')}</div>
      <div class="cof-strategy"><button type="button" class="sc-trigger" id="sc-trigger" title="Reuse strategy">Strategy ▸</button></div>
      ${mode === 'cvv' ? `
        <div class="co-row cof-cvvrow">
          <div class="co-field cof-cvv">
            <label>CVV</label>
            <div class="co-input"><input id="f-cvv" inputmode="numeric" autocomplete="cc-csc" placeholder="123" maxlength="4" /></div>
          </div>
          <div class="cof-cvv-note">Just confirm it’s you — your card is on file.</div>
        </div>` : `
        ${mode === 'nrid' ? '' : `<div class="cof-nocvv">No card details needed — we’ll use your saved card.</div>`}`}
      ${showsDirectPurchase(p) ? directPurchaseHTML() : ''}
      ${tdsBoxHTML()}
      <button class="co-cta" id="pay-btn">${esc(productCta())} ${esc(p.amount)} ${esc(p.currency)}</button>
      <div class="cof-foot"><button type="button" class="cof-link subtle" id="cof-forget">Not ${esc(first)}? Sign out</button></div>
    </div>`;
}

/* "Require 3-D Secure" (3d_required — Rapyd's own 3DS). Withdrawn when the
   MID uses an external provider: the merchant's provider authenticates, and
   asking Rapyd for its 3DS too would authenticate the shopper twice. */
function tdsBoxHTML() {
  if (extApplies()) return '';
  return `
    <label class="co-tds">
      <input type="checkbox" id="f-tds" ${tds ? 'checked' : ''} />
      <span>Require 3-D Secure</span>
    </label>`;
}

/* "Save card" + the Strategy chip (opens the drawer's strategy controls). When BOTH storage routes are
   withdrawn (a guest on a no-NRID MID) there's nothing to configure, so the
   checkbox itself is disabled and names both remedies. */
function saveRowHTML() {
  const avail = storageAvailability();
  if (!avail.any) {
    return `
      <div class="co-save-row">
        <label class="co-tds">
          <input type="checkbox" id="f-save" disabled />
          <span>Save card for future purchases</span>
        </label>
      </div>
      <div class="id-caption">Saving a card isn’t available for this order.</div>`;
  }
  return `
    <div class="co-save-row">
      <label class="co-tds">
        <input type="checkbox" id="f-save" ${effectiveSave() ? 'checked' : ''} ${isSubscription() ? 'disabled' : ''} />
        <span>${isSubscription() ? 'Card saved for your subscription' : 'Save card for future purchases'}</span>
      </label>
      ${effectiveSave() ? `<button type="button" class="sc-trigger" id="sc-trigger" title="Stored-credential strategy">Strategy ▸</button>` : ''}
    </div>`;
}

/* Live: the form never renders (see the header). The notice is the SE's cue —
   `.pb-notice.warn` is the shared inline-notice style; the disabled #pay-btn
   stays so app.js's charge repaint still has its target. */
function liveBlockedHTML() {
  const p = activeProduct();
  return `
    <div class="pb-notice warn" id="of-live-note" role="note">
      <b>Own card fields are off in live.</b> They’d send the PAN and CVV through this demo’s own backend, which isn’t PCI-DSS scoped.
      Switch to <b>Checkout Toolkit</b> for live payments — Rapyd’s hosted fields collect the card.
    </div>
    <button class="co-cta" id="pay-btn" disabled title="Own card fields are disabled in live mode">${esc(productCta())} ${esc(p.amount)} ${esc(p.currency)}</button>`;
}

export function renderPaymentHTML() {
  const p = activeProduct();
  if (isLive()) return liveBlockedHTML();
  ensureStorageValid(); // the identity mode / MID may have withdrawn the active route
  if (isReturning()) return returningHTML();
  return `
    <div class="co-field">
      <label>Card number</label>
      <div class="co-input">
        <span class="field-ico"><svg width="22" height="22" viewBox="0 0 24 24" fill="none"><rect x="2" y="5" width="20" height="14" rx="2.5" fill="#e8e3f7"></rect><rect x="2" y="8" width="20" height="3" fill="#7c3aed"></rect><rect x="5" y="14" width="6" height="2" rx="1" fill="#b8a9e6"></rect></svg></span>
        <input id="f-number" inputmode="numeric" autocomplete="cc-number" placeholder="4111 1111 1111 1111" maxlength="23" />
        <span class="card-brand" id="card-brand"></span>
      </div>
    </div>
    <div class="co-row">
      <div class="co-field">
        <label>Expiry</label>
        <div class="co-input"><input id="f-expiry" inputmode="numeric" autocomplete="cc-exp" placeholder="12 / 27" maxlength="7" /></div>
      </div>
      <div class="co-field">
        <label>CVV</label>
        <div class="co-input"><input id="f-cvv" inputmode="numeric" autocomplete="cc-csc" placeholder="123" maxlength="4" /></div>
      </div>
    </div>
    <div class="co-field">
      <label>Name on card</label>
      <div class="co-input"><input id="f-name" autocomplete="cc-name" placeholder="Jordan Taylor" /></div>
    </div>
    ${showsDirectPurchase(p) ? directPurchaseHTML() : ''}
    ${saveRowHTML()}
    ${tdsBoxHTML()}
    <button class="co-cta" id="pay-btn">${esc(productCta())} ${esc(p.amount)} ${esc(p.currency)}</button>`;
}

/* ── Stored-credential strategy — SE controls (demo-controls drawer) ──
   Rendered in the demo-controls drawer (app.js), which the "Strategy" link
   beside the "Save card" row (first payment) or the saved-card chips
   (returning) opens. Never part of the customer-facing page. deckHTML()
   builds the body; strategyHTML() is the drawer's entry point. */
function deckHTML() {
  const returning = isReturning();
  if (!returning) {
    if (!effectiveSave()) {
      return `<div class="se-deck-empty">Tick <b>“save card”</b> to configure how this card is stored for reuse.</div>`;
    }
    const nridOk = nridAvailable();
    const avail = storageAvailability();
    const needsCustomer = storage !== 'vault'; // token / both → a Rapyd customer holds the card_***
    const id = customers.getIdentity();
    const WHY_NO_VAULT = 'This credential returns no network_reference_id — customer-absent vault reuse isn’t possible';
    const WHY_NO_TOKEN = 'A Rapyd card_*** token is held by a customer — switch to “Create an account”';
    const stBtn = (val, label, ok, why) =>
      `<button type="button" data-val="${val}" class="${storage === val ? 'active' : ''}"${ok ? '' : ` disabled title="${esc(why)}"`}>${label}</button>`;
    return `
      <div class="se-row">
        <div class="se-lab">Storage<code>save_payment_method</code></div>
        <div class="se-seg" data-opt="storage">
          ${stBtn('vault', 'Merchant vault (PCI)', avail.vault, WHY_NO_VAULT)}
          ${stBtn('token', 'Rapyd token', avail.token, WHY_NO_TOKEN)}
          ${stBtn('both', 'Both', avail.both, avail.vault ? WHY_NO_TOKEN : WHY_NO_VAULT)}
        </div>
      </div>
      <div class="se-row">
        <div class="se-lab">Purpose<code>payment_method.fields.recurrence_type</code></div>
        <div class="se-fixed"><code>${recurrenceType()}</code><span class="se-note">${isSubscription()
          ? 'subscription product → recurring'
          : 'one-time product → unscheduled'}</span></div>
      </div>
      ${needsCustomer ? `
      <div class="sc-cust">
        <div class="sc-cust-head">Rapyd customer<span class="se-deck-hint">prerequisite · created first</span></div>
        <div class="sc-cust-body">Saves under <code>${esc(customers.getCustomerId() || 'cus_***')}</code>.</div>
        <div class="sc-cust-id"><code>${esc(id.name)}</code><code>${esc(id.email)}</code></div>
      </div>` : `
      <div class="sc-cust vault">
        <div class="sc-cust-body">Merchant vault — no <code>cus_***</code>.</div>
      </div>`}
      ${/* A control may explain its OWN disabled state (design system §5.1: disabled
            carries a reason). What it may not do is stage-direct the SE to another
            surface — "pick SC2 via the Sandbox picker", "switch to Create an
            account" — which is their line, and it was printing it for them. */''}
      ${!nridOk ? `<div class="se-warn">${esc(activeProfile().label)} returns no <code>network_reference_id</code> — vault reuse unavailable.</div>` : ''}
      ${!avail.token ? `<div class="se-warn">Guest checkout has no <code>cus_***</code> — token route unavailable.</div>` : ''}`;
  }
  const cred = activeCredential();
  if (!cred) return '';
  if (cred.kind === 'token') {
    return `
      <div class="se-row">
        <div class="se-lab">Charge with<code>payment_method</code></div>
        <div class="se-fixed"><code>${esc(cred.card_id || 'card_***')}</code><span class="se-note">Rapyd token — no card data in the request</span></div>
      </div>`;
  }
  const nridOk = !!cred.network_reference_id && nridAvailable();
  const nridTitle = !nridAvailable()
    ? `${activeProfile().label} returns no network_reference_id — pick SC2/SC3 or save a Rapyd token`
    : 'No network_reference_id captured yet for this card';
  const mode = currentMode();
  return `
    <div class="se-row">
      <div class="se-lab">Reuse mode<code>payment_method.fields</code></div>
      <div class="se-seg" data-opt="mode">
        <button type="button" data-val="cvv" class="${mode === 'cvv' ? 'active' : ''}">PAN + CVV</button>
        <button type="button" data-val="nrid" class="${mode === 'nrid' ? 'active' : ''}" ${nridOk ? '' : `disabled title="${esc(nridTitle)}"`}>PAN + network_reference_id</button>
      </div>
    </div>`;
}
/** The stored-credential strategy, for the demo-controls drawer's Payment
    behaviour section (app.js). SE-only — never part of the customer's page. */
export function strategyHTML() {
  if (isLive()) return `<div class="se-deck-empty">Own card fields are off in live — nothing is stored.</div>`;
  ensureStorageValid();
  return `<div class="se-strategy">${deckHTML()}</div>`;
}
/* The drawer repaints itself on this event (app.js) — fired whenever anything
   the strategy shows changes. */
function notifyControls() {
  document.dispatchEvent(new CustomEvent('demo:controls-changed'));
}
/* The Name-on-card inherits the customer identity whenever the chosen route
   creates a customer (token/both) and the field hasn't been typed into. */
function syncNameInheritance() {
  if (isReturning()) return;
  const el = $('#f-name');
  const needsCustomer = effectiveSave() && storage !== 'vault';
  if (needsCustomer && !card.name) {
    card.name = customers.getIdentity().name;
    if (el) el.value = card.name;
    renderRequest();
  }
}

/* ── Request panel ───────────────────────────────────────────
   Two stacked beat cards: the customer create (owned by customer-beat.js,
   absent for a guest) above this flow's payment. The customer card used to be
   painted here and then destroyed by the payment one tick later — stacking
   them keeps beat 1 inspectable for the whole session. */
function renderRequest() {
  // A simulated direct-wallet run owns the engine room until it ends.
  if (directOwnsPanel()) { paintDirectPanels(); return; }
  const st = newSaltTimestamp();
  const body = displayBody();
  const cusCard = customerRequestCardHTML();
  const extCard = extCardHTML(cusCard ? 2 : 1);
  const n = (cusCard ? 1 : 0) + (extCard ? 1 : 0) + 1;
  const stopped = !sent && extStopped();
  const hint = sent ? 'signed &amp; sent'
    : stopped ? 'never sent — the merchant’s 3DS failed'
    : isLive() ? 'own card fields are off in live' : 'updates as you type';
  setPanel('request', cusCard + extCard + beatCardHTML({
    id: 'beat-pay', n: n > 1 ? n : null, method: 'POST', path: '/v1/payments', skip: stopped,
    ...(sent ? beatBadge('request.sent') : stopped ? beatBadge('request.not_sent') : {}),
    inner: `
      ${headersHTML(st)}
      <div class="req-bodylabel"><p class="eng-label">Request body</p><span class="hint">${hint}</span>${extApplies() ? '<span class="hint"><span class="inject-key"></span>from the merchant’s 3DS provider</span>' : ''}</div>
      <div id="req-json">${renderJSONView(body)}</div>`,
  }) + fxCardHTML());
  fillCustomerSignature();
  fillSignature($('#beat-pay'), 'post', '/v1/payments', st, body); // live — recomputes with the body
  applyHighlight();
}
/* Only the payment body: the account frame's fields highlight their own card,
   from customer-beat.js (which owns #req-json-cus and works under both models). */
export function applyHighlight() {
  highlightPaths($('#req-json'), focusedId ? (FIELD_MAP[focusedId] || []) : []);
  // The external-3DS fields stay marked — they're injected, not typed.
  highlightPaths($('#req-json'), extApplies() ? EXT3DS_PMO_PATHS : [], 'inject-hit');
}

/* The merchant → its 3DS server exchange, SIMULATED and outside Rapyd: the
   AReq it sends (summarised, masked PAN) and the provider's result (EMV
   names, dummy values), then how those land in Rapyd's fields — or why
   Rapyd is never called. Shown whenever the external provider applies. */
function extCardHTML(n) {
  const ext = extFor(state.reference);
  if (!ext && !extApplies()) return '';
  let request = ext?.request;
  if (!request) {
    const cred = isReturning() ? activeCredential() : null;
    const digits = card.number.replace(/\D/g, '');
    const charge = customerCharge();
    request = authRequestSummary({
      last4: cred ? cred.last4 : digits.slice(-4), brand: cred ? cred.brand : brandLabel(digits, null),
      amount: String(charge.amount ?? activeProduct().amount), currency: charge.currency,
      merchant: VERTICALS[state.vertical].merchant,
    });
  }
  const phase = ext?.phase || 'draft';
  let result;
  if (phase === 'draft') {
    result = `<div class="ext-wait">Runs first when the shopper pays — before any Rapyd call.</div>`;
  } else if (phase === 'authenticating') {
    result = `<div class="ext-wait">Waiting on the provider’s page…</div>`;
  } else {
    const passed = phase === 'passed';
    result = `
      <div class="req-bodylabel"><p class="eng-label">Result</p><span class="hint">dummy values</span></div>
      ${renderJSONView(ext.result)}
      <div class="beat-foot">${passed
        ? `<code>transStatus: "Y"</code> → the merchant calls Rapyd with the results in <code>payment_method_options</code>:
           <ul class="ext-map">${EXT3DS_FIELD_MAP.map(([rapyd, prov]) => `<li><code>${esc(rapyd)}</code> ← ${esc(prov)}</li>`).join('')}</ul>`
        : `<code>transStatus: "N"</code> → the merchant stops here. <b>No POST /v1/payments</b> — Rapyd never sees this attempt.`}</div>`;
  }
  return beatCardHTML({
    id: 'beat-ext3ds', n, method: '3DS', path: 'Merchant → its 3DS server', sim: true,
    ...beatBadge('sim.pending'),
    inner: `
      <div class="ext-who"><span class="sim-badge">Simulated</span>Outside Rapyd — the merchant’s own 3DS server. Not a Rapyd call.</div>
      <div class="req-bodylabel"><p class="eng-label">Authentication request</p><span class="hint">AReq, summarised</span></div>
      ${renderJSONView(request)}
      ${result}`,
  });
}

/* ── Response panel ──────────────────────────────────────────
   Same two-card stack as the request: the customer create's response (owned by
   customer-beat.js) above this flow's payment response. */
let lastResponse = null;      // persisted so switching back from back office can repaint without resetting anything
let responseSending = false;

function paintResponsePanel() {
  if (directOwnsPanel()) { paintDirectPanels(); return; }
  const cusCard = customerResponseCardHTML();
  let payCard = '';
  if (!responseSending && !lastResponse && extStopped()) {
    // The merchant's 3DS failed — there IS no Rapyd response, and saying so
    // is the point.
    payCard = beatCardHTML({
      id: 'beat-pay-res', n: cusCard ? 2 : null, method: 'POST', path: '/v1/payments', skip: true,
      ...beatBadge('request.not_sent'),
      inner: `<div class="beat-foot">The merchant’s 3DS provider returned <code>transStatus: "N"</code>, so the merchant stopped before calling Rapyd — no request, no payment, nothing in Rapyd’s records or the ledger.</div>`,
    });
  } else if (responseSending) {
    payCard = beatCardHTML({
      id: 'beat-pay-res', n: cusCard ? 2 : null, method: 'POST', path: '/v1/payments',
      ...beatBadge('request.sending'),
      inner: `<div class="eng-sending"><span class="spin"></span>Awaiting Rapyd response…</div>`,
    });
  } else if (lastResponse) {
    const { httpStatus, data } = lastResponse;
    payCard = paymentResponseCardHTML({ id: 'beat-pay-res', n: cusCard ? 2 : null, httpStatus, data });
  }
  setPanel('response', cusCard + payCard);
}
function renderResponseSending() { responseSending = true; paintResponsePanel(); }
function renderResponse(httpStatus, data) {
  responseSending = false;
  lastResponse = { httpStatus, data };
  paintResponsePanel();
}

/** Repaint this flow's calls from its own persisted state (the SE switched
    back from the back office, or published tags changed a label). */
export function refreshRightPanel() {
  renderRequest();
  paintResponsePanel();
}

/** app.js calls this (FLOWS[model].refreshSummary) after every tile / FX edit
    has repainted the totals and the pay button's label — re-run the gates,
    since the amount may have just become invalid (or valid again). */
export function refreshSummary() {
  refreshPayValidity();
}

/** Profile switch (SC1/SC2/SC3): credentials re-key per MID, NRID gating and
    the body's ewallet change — repaint without resetting the flow. */
export function refreshProfile() {
  // A profile with no network_reference_id can't back a customer-absent vault
  // reuse — never leave the strategy sitting on a withdrawn route.
  ensureStorageValid();
  // The new bucket may hold no cards (withdrawing "Returning") and its NRID
  // support changes which storage routes exist. The customer re-keys too, so
  // the account step can flip back to its create form.
  refreshIdentityChooser();
  refreshAccountPanel();
  const region = $('#pay-region');
  if (region && state.model === 'own-fields') rerenderPayRegion();
  else renderRequest();
  notifyControls();
}

/* ── Terminal (trusted webhook or Retrieve) → left screen ─────
   Built per payment by shared.js terminalHandler(): webhooks.js only fires it
   with a TRUSTED event — a signature-verified PAYMENT_COMPLETED/FAILED, or its
   retrieve-derived status event (which carries the full payment as raw.data,
   so the card_*** / network_reference_id harvest works from either). */
const onTerminalFor = (reference) => terminalHandler({ reference, paidLabel: 'Paid', slot: saveSlot });

/* ── Submit ──────────────────────────────────────────────── */
/** A failure the Pay path didn't anticipate (a throwing renderer, say) — the
    click handler's promise would otherwise reject unhandled and leave the
    button stuck on "Processing…". */
let payRef = null;         // the reference the in-flight pay() created — a crash marks only that one
let payDispatched = false; // the POST went out — from here the payment may exist at Rapyd

const payCta = () => {
  const per = billingPeriod(activeProduct());
  return `${productCta()} ${chargeText(customerCharge())}${per ? ` /${per.short}` : ''}`;
};

function payCrashed(err) {
  console.error('own-fields pay failed:', err);
  sent = false;
  // pay() set busy before its first await; a throw ahead of its try/finally
  // would otherwise leave Pay disabled on "Processing…" until a remount
  // (refreshPayValidity bails while busy is set).
  const btn = $('#pay-btn');
  if (btn) delete btn.dataset.busy;
  try {
    if (btn) btn.textContent = payCta();
    refreshPayValidity();
  } catch { /* the crash may be in these very renderers — the error UI below still matters */ }
  renderResponse(0, { error: 'CLIENT_ERROR', message: err?.message || String(err) });
  setStatus('Error', 'error');
  renderError({ status: 'ERR' });
  // Only a payment that never left the browser is known to have failed. Once
  // dispatched it may still settle — the ledger poller (by reference) and the
  // armed save slot are left to finish it rather than being cut off here. No
  // payRef = the crash came before this click armed anything, so an earlier
  // payment's pending save is left alone.
  if (payRef && !payDispatched) {
    ledger.updateStatus(payRef, { status: 'failed', phase: 'error' });
    saveSlot.clear(payRef);
  }
}

async function pay() {
  const btn = $('#pay-btn');
  if (!btn || btn.dataset.busy) return;
  payRef = null;
  payDispatched = false;
  if (isLive()) return; // defence in depth — the live page renders no form and a disabled button
  const v = VERTICALS[state.vertical];
  const p = activeProduct();
  const returning = isReturning();
  const cred = returning ? activeCredential() : null;
  const mode = returning ? currentMode() : null;

  // Amount gate — never send '' (Number('') = 0) or more decimals than the currency has.
  const badAmount = amountProblem(p);
  if (badAmount) {
    refreshPayValidity();
    $('#tile-amount')?.focus();
    toast(badAmount, 'err');
    return;
  }

  if (returning && mode === 'cvv' && !card.cvv) {
    $('#f-cvv')?.focus();
    toast('Enter the CVV to confirm it’s you', 'err');
    return;
  }

  // Fresh-card completeness/validity gate — never fire the POST into a failure.
  if (!returning && !cardValid()) {
    refreshPayValidity();
    const firstBad = !card.number ? 'f-number' : !card.expiry ? 'f-expiry' : !card.cvv ? 'f-cvv'
      : !card.name.trim() ? 'f-name' : (document.querySelector('#pay-region .co-input.is-invalid input')?.id || 'f-number');
    $(`#${firstBad}`)?.focus();
    toast('Complete the card details first', 'err');
    return;
  }

  const btnLabel = btn.textContent;
  btn.disabled = true;
  btn.dataset.busy = '1'; // a double click must not start a second logical payment
  btn.textContent = 'Processing…';
  setStatus('Processing…', 'processing');

  // Beat 1 — create the cus_*** when it doesn't exist yet and this payment
  // needs one: either the token route requires it, or the SE chose "Create an
  // account" (which promises an account even for a vault-only or save-less
  // run). A guest never creates one. This is the LAZY fallback — the account
  // step on the page fires the same beat explicitly, and having already run it
  // simply short-circuits this. Failure STOPS: no payment, no ledger entry.
  const needsCustomer = !customers.getCustomerId() && !returning && usesCustomer()
    && (identityMode() === 'account' || (effectiveSave() && storage !== 'vault'));
  if (needsCustomer) {
    const ok = await fireCreateCustomer();
    if (!ok) { delete btn.dataset.busy; btn.disabled = false; btn.textContent = btnLabel; return; }
  }

  const ext = extApplies(); // decided at the click — the profile may change during the challenge
  state.reference = newReference(`pb_${state.vertical}`); // unguessable — it's the webhook read key
  const reference = state.reference; // the payment this click owns, whatever state.reference becomes
  payRef = reference;
  {
    const digits = card.number.replace(/\D/g, '');
    const network = cred ? cred.brand : brandLabel(digits, null);
    const last4 = cred ? cred.last4 : digits.slice(-4);
    const fx = state.fx;
    // amount/currency = what the CUSTOMER paid (converted under 'buy'), so the
    // success screen + bank statement match the checkout; fx carries the legs.
    const charge = customerCharge();
    const note = p.aft && !isDirectPurchase() ? (p.fundedNote || p.successNote) : (p.successNote || v.successNote);
    state.lastPayment = {
      descriptor: v.descriptor, amount: charge.amount ?? p.amount, currency: charge.currency,
      last4, network, fx: fxSnapshot(),
      customer_id: customers.getCustomerId(),
      // Receipt copy — the storage route and the scheme's recurrence value are
      // engine-room facts, not something a shopper's receipt states.
      // The Card row above already names the card; this row only answers "was it
      // kept?". Reuse leaves it out — it would just repeat the card.
      credential_label: !cred && effectiveSave() ? 'Yes' : null,
      initiation_type: 'customer_present',
      aft: !!p.aft, is_direct_purchase: p.aft ? isDirectPurchase() : null,
      note,
    };

    // Every card payment shows the processing screen from here until Rapyd
    // answers (Agreed 3 Dec, P07 / P07T / P07E) — the shop can't know yet
    // whether a 3DS is coming.
    renderProcessing(ext ? 'ext' : 'pay');

    // External 3DS: the merchant's own provider answers BEFORE anything is
    // recorded or sent. Only a pass continues to Rapyd.
    if (ext) {
      const profile = state.profile;
      extAuth = {
        reference, phase: 'authenticating', result: null,
        request: authRequestSummary({
          last4, brand: network, amount: String(charge.amount ?? p.amount), currency: charge.currency, merchant: v.merchant,
        }),
      };
      lastResponse = null;
      setActiveTab('request');
      renderRequest();
      setStatus('3DS · merchant’s provider', 'action');
      const choice = await runExternal3DS({
        merchant: v.merchant, amount: chargeText(charge), card: `${network || 'Card'} •••• ${last4 || '····'}`,
      });
      // Abandoned (the flow reset under it) — nothing was sent, nothing to undo.
      if (!choice || state.reference !== reference) return;
      setAddress(v.domain, pagePath('checkout')); // back on the merchant's site
      if (state.profile !== profile || !usesExternal3DS(state)) {
        // The SE switched MID mid-challenge: this authentication was for
        // another merchant account — start the checkout again.
        extAuth = null;
        setStatus('Awaiting input', 'idle');
        repaintSite();
        toast('Sandbox credentials changed during 3DS — pay again', 'err');
        return;
      }
      const result = simulateExternal3DS(choice, network);
      const { callRapyd } = ext3dsDecision(result);
      extAuth = { ...extAuth, phase: callRapyd ? 'passed' : 'failed', result };
      if (!callRapyd) {
        // The merchant stops: no Rapyd call, so nothing in the ledger either —
        // the ledger mirrors payments that exist at Rapyd, and this one never will.
        renderRequest();
        paintResponsePanel();
        setStatus('3DS failed · Rapyd not called', 'error');
        renderError({ status: '3DS' }, {
          note: 'We couldn’t verify this payment with your bank — no charge was made. Try again, or use a different card.',
        });
        return;
      }
      renderProcessing('charge'); // P07W — the bank answered, the Rapyd charge runs
    }

    ledger.recordPayment(reference, {
      model: 'own-fields', vertical: state.vertical, amount: p.amount, currency: p.currency,
      requested_currency: fx.enabled ? fx.requestedCurrency : null, fixed_side: fx.enabled ? fx.fixedSide : null,
      last4, brand: network,
      origin: 'client', initiation_type: 'customer_present', profile: state.profile,
      credential: cred ? { kind: cred.kind, label: `${cred.brand} ···${cred.last4}` } : null,
      aft: !!p.aft,
      items: orderItems(p),
      // whatever the body's `customer` references: the session cus_*** for an
      // account/returning checkout, nothing for a guest (or an inline AFT customer)
      customer_id: usesCustomer() ? customers.getCustomerId() : null,
    });
    // Armed now, synchronously before the POST — so it captures THIS payment's
    // reference and customer bucket (env:profile), whatever the SE switches to
    // during a 3DS challenge.
    saveSlot.arm((!returning && effectiveSave()) ? pendingCardSave({
      vault: storage === 'vault' || storage === 'both',
      token: storage === 'token' || storage === 'both',
      recurrence_type: recurrenceType(),
      aft: !!p.aft,
      origin_model: 'own-fields',
      origin_product: p.id,
      snapshot: {
        type: detectBrand(card.number).type,
        number: digits,
        expiration_month: parseExpiry(card.expiry).month,
        expiration_year: parseExpiry(card.expiry).year,
        name: card.name,
        brand: network || 'Card',
        last4: digits.slice(-4),
      },
    }) : null);
  }
  sent = true;
  renderRequest(); // fresh salt/timestamp/signature for the send
  setActiveTab('response');
  renderResponseSending();

  try {
    // One Idempotency-Key for this click; an unknown outcome (no response /
    // 502 / 504) is re-sent once under the same key — see shared.js.
    const reqBody = postBody();
    payDispatched = true;
    const { httpStatus, data } = await sendIdempotent(createDirectPayment, reqBody, {
      onRetry: () => setStatus('Retrying…', 'processing'),
    });
    renderResponse(httpStatus, data);
    const d = data?.data;

    // No answer even after the same-key retry: the charge may have gone
    // through, so this is NOT a decline. Keep the entry pending and the card
    // save armed, and watch the reference — the id comes from the webhook or a
    // Retrieve-confirmed claim (webhooks.js).
    if (isUnknownOutcome(httpStatus)) {
      setStatus('Outcome unknown · confirming', 'processing');
      renderProcessing('unknown');
      ledger.updateStatus(reference, { phase: 'unconfirmed' });
      startWebhookWatch({ reference, onTerminal: onTerminalFor(reference), onTimeout: stillConfirming(reference) });
      return;
    }

    // api.js never throws: a transport failure is httpStatus 0 + NETWORK_ERROR,
    // and the live gate's refusals (LIVE_*) arrive here as normal errors.
    if (!d || data?.error || httpStatus >= 400 || httpStatus === 0) {
      setStatus(failureStatusText(data, httpStatus === 0 ? 'Error' : 'Declined'), 'error');
      renderError({ status: data?.error || 'ERR' }); // the decline copy is screens.js's, always
      ledger.updateStatus(reference, { status: 'failed', phase: httpStatus === 0 ? 'error' : 'declined' });
      saveSlot.clear(reference);
      if (LIVE_GATE_ERRORS.has(data?.error) && data?.message) toast(data.message, 'err');
      return;
    }

    ledger.setPaymentId(reference, d.id);

    if (d.status === 'ACT' && d.next_action === '3d_verification') {
      setStatus('3DS challenge', 'action');
      render3DS(httpsUrl(d.redirect_url) || 'about:blank');
      ledger.updateStatus(reference, { phase: 'pending_3ds' });
    } else if (d.status === 'CLO' && d.paid) {
      // The processing screen stays up (and keeps its 0.8 s clock) until the
      // terminal webhook paints the result.
      setStatus('Authorized · confirming', 'processing');
      ledger.updateStatus(reference, { phase: 'awaiting_confirmation' });
    }
    startWebhookWatch({
      reference, payment_id: d.id, onTerminal: onTerminalFor(reference),
      onProgress: confirmingAfter3DS(reference), // back from Rapyd's 3DS → P07V
      onTimeout: stillConfirming(reference), // nothing final by 5:00 → P07Q
    });
  } finally {
    sent = false;
    delete btn.dataset.busy;
  }
}

/* ── Fields ──────────────────────────────────────────────── */
function updateBrand() { const el = $('#card-brand'); if (el) el.textContent = detectBrand(card.number).brand; }

function fillTestCard() {
  const set = (id, val) => { const el = $(`#${id}`); el.value = val; el.dispatchEvent(new Event('input', { bubbles: true })); };
  set('f-number', '4111 1111 1111 1111');
  set('f-expiry', '12 / 27');
  set('f-cvv', '123');
  set('f-name', 'Jordan Taylor');
}

/* ── Validation ──────────────────────────────────────────── */
function cardValid() {
  const digits = card.number.replace(/\D/g, '');
  const { month, year } = parseExpiry(card.expiry);
  return digits.length >= 13 && digits.length <= 19 && luhn(digits)
    && expiryValid(month, year)
    && /^\d{3,4}$/.test(card.cvv)
    && card.name.trim().length > 0;
}
/* Gate the pay button, and flag any field whose CONTENT is invalid (empty
   fields stay unflagged — they just keep the button disabled). The amount is
   gated too (shared.js amountProblem): the tile is free text, so '' or
   '149.999' must never reach a body. The tile and its invalid styling belong
   to app.js's shell, which also calls this back (FLOWS[model].refreshPayValidity)
   when a bad amount is fixed. */
export function refreshPayValidity() {
  const btn = $('#pay-btn');
  if (!btn) return;
  const badAmount = amountProblem();
  if (btn.dataset.busy) return; // mid-send — pay() owns the button until it settles
  if (isLive()) { btn.disabled = true; return; }
  btn.title = badAmount || '';
  if (isReturning()) { btn.disabled = !!badAmount || (currentMode() === 'cvv' && !card.cvv); return; }
  btn.disabled = !!badAmount || !cardValid();
  const flag = (id, bad) => $(`#${id}`)?.closest('.co-input')?.classList.toggle('is-invalid', bad);
  const digits = card.number.replace(/\D/g, '');
  const { month, year } = parseExpiry(card.expiry);
  flag('f-number', digits.length > 0 && !(digits.length >= 13 && digits.length <= 19 && luhn(digits)));
  flag('f-expiry', card.expiry.length > 0 && !expiryValid(month, year));
  flag('f-cvv', card.cvv.length > 0 && !/^\d{3,4}$/.test(card.cvv));
}

/* Repaint ONLY the payment region (chips/CVV/form) — the shell (tile, totals,
   FX badge) stays put, so an SE narration isn't disturbed. */
function rerenderPayRegion() {
  const region = $('#pay-region');
  if (!region) return; // checkout replaced by a screen
  if (isReturning()) card.cvv = ''; // CVV is fresh per payment
  region.innerHTML = renderPaymentHTML();
  wirePayRegion();
  notifyControls();
  renderRequest();
  const payBtn = $('#pay-btn');
  if (payBtn) payBtn.textContent = payCta();
  refreshPayValidity();
}

// A rejected pay() must not go unhandled — see payCrashed().
const onPayClick = () => { pay().catch(payCrashed); };

function wirePayRegion() {
  const useTest = $('#use-test');
  if (useTest) useTest.style.display = isReturning() || isLive() ? 'none' : '';
  if (isLive()) { refreshPayValidity(); return; } // notice + disabled button only — nothing to wire

  if (isReturning()) {
    const root = $('#cof-returning');
    if (!root) return;
    root.addEventListener('click', e => {
      const chip = e.target.closest('.cof-chip');
      if (chip?.disabled) return; // an expired card is not selectable
      if (chip) {
        if (selectedCredRef !== chip.dataset.cred) { selectedCredRef = chip.dataset.cred; chargeMode = null; rerenderPayRegion(); }
        return;
      }
      if (e.target.closest('#cof-different')) { useDifferentCard = true; rerenderPayRegion(); return; }
      // "Not Jordan? Sign out" is the SITE's sign-out: the shopper carries on
      // as a guest and the cus_*** stays filed (session.js). The whole page
      // repaints — the site header's account links change too, not just the
      // payment region.
      if (e.target.closest('#cof-forget')) { useDifferentCard = false; signOut(); repaintSite(); return; }
      const dp = e.target.closest('#cof-dp button[data-dp]');
      if (dp) { directPurchase = dp.dataset.dp === '1'; rerenderPayRegion(); return; }
    });
    const cvv = $('#f-cvv');
    cvv?.addEventListener('input', () => {
      cvv.value = cvv.value.replace(/\D/g, '').slice(0, 4);
      card.cvv = cvv.value;
      setStatus('Drafting request', 'drafting');
      renderRequest();
      refreshPayValidity();
    });
    $('#f-tds')?.addEventListener('change', e => { tds = e.target.checked; renderRequest(); });
    $('#pay-btn')?.addEventListener('click', onPayClick);
    refreshPayValidity();
    return;
  }

  const els = { number: $('#f-number'), expiry: $('#f-expiry'), cvv: $('#f-cvv'), name: $('#f-name') };
  if (!els.number) return; // checkout replaced by a screen
  els.number.value = card.number;
  els.expiry.value = card.expiry;
  els.cvv.value = card.cvv;
  els.name.value = card.name;
  updateBrand();

  const wire = (key, el, formatter) => {
    el.addEventListener('input', () => {
      if (formatter) el.value = formatter(el.value);
      card[key] = el.value;
      if (key === 'number') updateBrand();
      setStatus('Drafting request', 'drafting');
      renderRequest();
      refreshPayValidity();
    });
  };
  wire('number', els.number, formatNumber);
  wire('expiry', els.expiry, formatExpiry);
  wire('cvv', els.cvv, v => v.replace(/\D/g, '').slice(0, 4));
  wire('name', els.name, null);

  $('#f-save')?.addEventListener('change', e => {
    save = e.target.checked;
    rerenderPayRegion(); // show/hide the Strategy trigger, re-inherit the name, re-validate
  });
  $('#f-tds')?.addEventListener('change', e => { tds = e.target.checked; renderRequest(); });
  const dpSeg = $('#cof-dp');
  dpSeg?.addEventListener('click', e => {
    const btn = e.target.closest('button[data-dp]');
    if (!btn) return;
    directPurchase = btn.dataset.dp === '1';
    dpSeg.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
    renderRequest();
  });
  $('#pay-btn').addEventListener('click', onPayClick);
  $('#use-test')?.addEventListener('click', fillTestCard);
  syncNameInheritance();
  refreshPayValidity();
}

export function mount() {
  sent = false;
  abandonExternal3DS(); // a provider page left on screen by a reset never answers now
  extAuth = null;
  if (isLive()) wipeCard(); // nothing typed in sandbox survives into live
  useDifferentCard = false; // returning view is the default whenever credentials exist
  wirePayRegion();
  notifyControls();
  renderRequest();
}

// Highlight sync — delegated on `document` via focusin/focusout (which,
// unlike focus/blur, bubble) so it's wired exactly ONCE at module load and
// keeps working regardless of how often the underlying element gets
// recreated: card fields on every own-fields mount(), the price tile on
// every vertical/model/env reset, the drawer's FX fields on every drawer
// re-render (app.js rebuilds the drawer's innerHTML far more often than
// mount() runs — a per-element listener there would silently go stale).
// f-cus-* belong to the account frame's own card (customer-beat.js owns that
// highlight) — this flow only tracks fields of the PAYMENT body.
const ownsField = id => id in FIELD_MAP && !id.startsWith('f-cus-');
document.addEventListener('focusin', e => {
  if (!ownsField(e.target.id)) return;
  focusedId = e.target.id;
  applyHighlight();
});
document.addEventListener('focusout', e => {
  if (!ownsField(e.target.id)) return;
  focusedId = null;
  applyHighlight();
});

// Strategy interactions — the deck renders in the demo-controls drawer, whose
// body is rebuilt far more often than mount() runs, so it's delegated once.
document.addEventListener('click', e => {
  const btn = e.target.closest('.se-strategy .se-seg button[data-val]');
  if (!btn || btn.disabled) return;
  const opt = btn.closest('.se-seg').dataset.opt;
  if (opt === 'storage') { storage = btn.dataset.val; syncNameInheritance(); notifyControls(); renderRequest(); }
  if (opt === 'mode') { chargeMode = btn.dataset.val; rerenderPayRegion(); notifyControls(); }
});
// The "Strategy" link beside Save card / the saved cards opens the drawer there.
document.addEventListener('click', e => {
  if (!e.target.closest('#sc-trigger')) return;
  document.dispatchEvent(new CustomEvent('demo:open-controls', { detail: { section: 'behaviour' } }));
});

// Credentials changing (webhook harvest, list backfill, profile re-key) —
// refresh the drawer's strategy and the chips if they're on screen.
customers.subscribeCustomers(() => {
  if (state.model !== 'own-fields' || state.leftView !== 'client') return;
  refreshIdentityChooser(); // a new card can unlock "Returning" (or a re-key withdraw it)
  notifyControls();
  if ($('#cof-returning')) rerenderPayRegion(); // NRI badges / new tokens
});

/* ── Toast ───────────────────────────────────────────────── */
function toast(msg, type = 'ok') {
  document.querySelector('.toast')?.remove();
  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3600);
}
