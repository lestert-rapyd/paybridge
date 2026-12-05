/* ─────────────────────────────────────────────────────────────
   The customer beat — POST /v1/customers as a step of its own.

   The cus_*** is a prerequisite (a card_*** token is held BY a customer;
   AFT needs its KYC), but the call that mints it used to be invisible: it
   was painted into the request panel for one tick and then overwritten by
   the payment, and the toolkit only logged a console line. This module gives
   it a place of its own on BOTH sides of the split:

     left  · the account step preceding the cart (accountPanelHTML) — the SE
             edits name/email, fires the call on its own clock, and the panel
             collapses into the created account row afterwards.
     right · its own event in the engine room's sequence (beatCardHTML →
             engine/sequence.js) that survives the payment call, so its
             body/response stay inspectable — and its CUSTOMER_CREATED lands
             under it (webhooks.js polls, the sequence attributes).

   Creation stays LAZY as a fallback: an SE who skips the step and hits Pay
   still gets beat 1 out of the flow's own submit — through this same
   fireCreateCustomer(), so both paths paint identically.

   Record is keyed `${env}:${profile}` like customers.js's buckets: a cus_***
   minted under one sandbox MID does not exist under another, and neither does
   the call that made it. The POST captures both keys when it is SENT — the SE
   can switch profile while it's in flight, and the cus_*** must land in the
   bucket of the MID that minted it.
   ───────────────────────────────────────────────────────────── */

import { beatBadge, badgePillHTML, httpPillHTML, resolveBeatBadge, stepOf } from './tags/resolve.js';
import { state } from './state.js';
import { VERTICALS } from './verticals.js';
import * as customers from './customers.js';
import { identityMode, usesCustomer } from './identity.js';
import { createCustomer, newIdempotencyKey } from './api.js';
import { renderJSONView, highlightPaths } from './json-view.js';
import { FIELD_MAP } from './sync.js';
import { headersHTML, fillSignature, newSaltTimestamp } from './signing.js';
import { setActiveTab, setStatus, esc } from './ui.js';
import { setCustomerBeat } from './webhooks.js';
import { setEventOpen } from './engine/sequence.js';

const $ = (s, r = document) => r.querySelector(s);

/* ── The beat record ─────────────────────────────────────── */
const records = new Map(); // `${env}:${profile}` -> record
const key = () => `${state.env}:${state.profile}`;

function record() {
  if (!records.has(key())) {
    records.set(key(), { state: 'draft', body: null, httpStatus: null, data: null, at: null });
    // A fired beat folds its card away (its job is done). The fold is per CARD
    // but the record is per env:profile, so a switch to a MID that has no
    // customer yet would inherit the fold and hide the draft the SE is about to
    // author. Anything back at 'draft' gets its card back open.
    setEventOpen('beat-cus', true);
  }
  const r = records.get(key());
  // Keep the record and the store in agreement in BOTH directions, so the card
  // can never contradict the account row:
  // · "Forget this profile" drops the customer — a 'created' beat with no
  //   customer would be a lie.
  // · a customer that arrived without going through this beat (a backfill, or a
  //   session restored some other way) still has to read as created.
  if (r.state === 'created' && !customers.getCustomerId()) {
    Object.assign(r, { state: 'draft', body: null, httpStatus: null, data: null, at: null });
    setEventOpen('beat-cus', true); // back to a draft — same reasoning as above
  } else if (r.state === 'draft' && customers.getCustomerId()) {
    r.state = 'created';
  } else if (r.state === 'created' && r.data?.data?.id && r.data.data.id !== customers.getCustomerId()) {
    // A different customer now holds the bucket (signed in with a customer ID,
    // or restored from a remembered session) — this create call isn't theirs.
    Object.assign(r, { body: null, httpStatus: null, data: null, at: null });
  }
  return r;
}

/** 'idle' (guest — no beat at all) | 'draft' | 'sending' | 'created' | 'error' */
export function beatState() {
  return usesCustomer() ? record().state : 'idle';
}
/** When the beat ran, for the back office's customer view. */
export const beatCreatedAt = () => record().at;
/** The stored request/response of the create call, for "View create call". */
export const beatRecord = () => ({ ...record() });

/* Push the state into webhooks.js (which starts the
   CUSTOMER_* watch). One-way — that module never imports this one back. */
function syncWebhooks() {
  const st = beatState();
  setCustomerBeat({ id: st === 'created' ? customers.getCustomerId() : null, state: st });
}

/* ── Beat cards (shared shell) ───────────────────────────────
   Every flow describes a call side as one card: `beat-<step>` for the
   request, `beat-<step>-res` for the response. The engine room's sequence
   view (engine/sequence.js) parses these and groups both sides of a call —
   plus its webhooks — into one event; it owns the open/closed state. */
/* `path` and `badge` are text that can carry API data (a cus_*** id, a Rapyd
   error code). Some callers still pass the pre-escaped literal 'signed &amp;
   sent', so un-escape &amp; first: the result is then escaped exactly once
   either way, and nothing a value carries can open a tag. */
const asText = (v) => esc(String(v ?? '').replace(/&amp;/g, '&'));

/** The card shell every beat uses — the flows pass their own inner block
    (`inner` is HTML and the caller's to escape; everything else is text). */
export function beatCardHTML({ id, n, method, path, badge, badgeKind = '', badgeKey, badgeVars, inner, sim = false, skip = false }) {
  // A tag key (beatBadge) resolves for THIS card's step — the Tag Studio can
  // give each card its own label; a literal badge still works as before.
  if (badgeKey) ({ badge, badgeKind } = resolveBeatBadge(badgeKey, badgeVars, stepOf(id)));
  // `sim`: a SIMULATED step outside Rapyd (external 3DS) — dashed card, its
  // own pill colour; the caller also passes the "Simulated" badge.
  // `skip`: a call that was never made (the merchant's 3DS failed) — the
  // engine room shows it faded, "Not called".
  return `
    <details class="beat-card${sim ? ' sim' : ''}${skip ? ' skip' : ''}" id="${esc(id)}" open>
      <summary class="beat-head">
        <span class="beat-chev">▸</span>
        ${n ? `<span class="beat-n">${esc(n)}</span>` : ''}
        <span class="method-pill ${sim ? 'sim' : esc(String(method).toLowerCase())}">${esc(String(method).toUpperCase())}</span>
        <span class="req-path">${asText(path)}</span>
        ${badge ? `<span class="beat-state ${esc(badgeKind)}">${asText(badge)}</span>` : ''}
      </summary>
      <div class="beat-body">${inner}</div>
    </details>`;
}

/* ── Request card ────────────────────────────────────────── */
const REQ_HINT = {
  draft: 'updates as you type',
  sending: 'signed &amp; sent',
  created: 'signed &amp; sent',
  error: 'signed &amp; sent',
};
function reqBadge(st) {
  if (st === 'created') return beatBadge('customer.id', { id: customers.getCustomerId() || 'created' });
  if (st === 'sending') return beatBadge('request.sending');
  if (st === 'error') return beatBadge('request.failed');
  return beatBadge('customer.first');
}

/* What the card last rendered — the signature has to be computed over exactly
   that salt/timestamp/body pair, so it's stashed rather than re-derived. */
let painted = null;

/** '' for a guest — the panel then looks exactly as it did before this module. */
export function customerRequestCardHTML() {
  const st = beatState();
  if (st === 'idle') { painted = null; return ''; }
  // A customer this tab didn't create (signed in with a customer ID, or
  // remembered from an earlier session) has no create call to show.
  if (st === 'created' && !record().body) { painted = null; return ''; }
  const body = record().body || customers.enrichedCustomerBody();
  const salt = newSaltTimestamp();
  painted = { salt, body };
  return beatCardHTML({
    id: 'beat-cus', n: 1, method: 'POST', path: '/v1/customers', ...reqBadge(st),
    inner: `
      ${headersHTML(salt)}
      <div class="req-bodylabel"><p class="eng-label">Request body</p><span class="hint">${REQ_HINT[st]} · enriched, so the same customer is AFT-ready</span></div>
      <div id="req-json-cus">${renderJSONView(body)}</div>`,
  });
}

/** Sign the customer card in place. Scoped to the CARD, not the panel — two
    cards in one panel each carry their own .hv-sig, and a shared staleness
    counter would let one cancel the other (see signing.js). */
export function fillCustomerSignature() {
  const card = $('#beat-cus');
  if (!card || !painted) return;
  fillSignature(card, 'post', '/v1/customers', painted.salt, painted.body, 'beat-cus');
}

/* The active flow's field↔JSON highlighter. Rebuilding the card drops the
   .sync-hit classes with it, so it has to be re-applied — and only the flow
   knows which field is focused (own-fields owns FIELD_MAP + focusin). */
let reapplyHighlight = () => {};
export function setHighlightHook(fn) { reapplyHighlight = fn; }

/** Repaint after a keystroke in the account step. The sequence view rebuilds
    the whole panel, so both highlights (this card's and the flow's) are
    re-applied after. */
export function refreshCustomerBeatCard() {
  repaintPanels();
  applyCustomerHighlight();
  reapplyHighlight();
}

/* ── Response card ───────────────────────────────────────── */
export function customerResponseCardHTML() {
  const st = beatState();
  if (st === 'idle' || st === 'draft') return '';
  const r = record();
  if (st === 'sending') {
    return beatCardHTML({
      id: 'beat-cus-res', n: 1, method: 'POST', path: '/v1/customers', ...beatBadge('request.sending'),
      inner: `<div class="eng-sending"><span class="spin"></span>Awaiting Rapyd response…</div>`,
    });
  }
  // Created, but this beat never saw the response (the customer came from
  // elsewhere) — better no card than a card claiming an empty body.
  if (st === 'created' && !r.data) return '';
  const ok = st === 'created';
  const id = r.data?.data?.id;
  const [key, vars] = ok ? ['customer.created', { id }] : ['response.error', { error: String(r.data?.error || 'ERROR') }];
  return beatCardHTML({
    id: 'beat-cus-res', n: 1, method: 'POST', path: '/v1/customers',
    ...beatBadge(key, vars),
    inner: `
      <div class="eng-pillrow">
        ${httpPillHTML(r.httpStatus, ok ? null : String(r.data?.error || 'ERROR'), 'cus-res')}
        ${badgePillHTML(key, vars, 'cus-res')}
      </div>
      ${renderJSONView(r.data ?? { error: 'no response body' })}
      ${ok && id ? `<div class="beat-foot">Every payment on this session now references <code>${esc(id)}</code> — and a saved card_*** is held under it.</div>` : ''}`,
  });
}

/* ── The fire action — shared by the account step and both flows ── */
let repaintPanels = () => {}; // set by app.js (it's the only module that knows the flows)
export function setPanelRepainter(fn) { repaintPanels = fn; }

/* Idempotency: one key per LOGICAL create. A retry after an unknown outcome
   (no response, 5xx/timeout) with the same body reuses it, so a POST that did
   reach Rapyd can't mint a second cus_***; a definite answer (or an edited
   body) starts a fresh key. Kept off the record — beatRecord() is painted. */
const idem = new WeakMap(); // record -> { key, sig }
// A backend gate refusal (MISSING_KEYS 500, LIVE_*, UNKNOWN_PROFILE) never reached
// Rapyd — a definite answer, so the next try is a new create.
const isGateError = (data) => /^(LIVE_|UNKNOWN_PROFILE$|MISSING_)/.test(String(data?.error || ''));
const unknownOutcome = (httpStatus, data) => !isGateError(data) && (!httpStatus || httpStatus >= 500);

export async function fireCreateCustomer() {
  const r = record();
  if (r.state === 'sending') return false;
  if (customers.getCustomerId()) return true; // already exists — the beat is done

  const body = customers.enrichedCustomerBody();
  // Captured at SEND time: the response must be filed under this MID's bucket
  // even if the SE switches profile while the call is in flight.
  const bucket = customers.bucketKey();
  const env = state.env, profile = state.profile;
  const sig = JSON.stringify([bucket, body]);
  const prev = idem.get(r);
  const idempotencyKey = prev && prev.sig === sig ? prev.key : newIdempotencyKey();
  idem.set(r, { key: idempotencyKey, sig });

  Object.assign(r, { state: 'sending', body, httpStatus: null, data: null });
  setStatus('Creating customer…', 'processing');
  refreshAccountPanel();
  syncWebhooks();
  repaintPanels();
  setActiveTab('request');

  // api.js never throws (a transport failure is httpStatus 0 + NETWORK_ERROR);
  // the catch is belt and braces so the beat can never stick on 'sending'.
  let httpStatus = 0, data = null;
  try {
    ({ httpStatus, data } = await createCustomer({ ...body, env, profile }, { idempotencyKey }));
  } catch (err) {
    data = { error: 'NETWORK_ERROR', message: err?.message || 'request failed' };
  }
  const id = data?.data?.id;
  r.httpStatus = httpStatus;
  r.data = data;
  if (!unknownOutcome(httpStatus, data)) idem.delete(r); // Rapyd answered — the next try is a new create

  if (httpStatus >= 400 || !httpStatus || data?.error || !id) {
    r.state = 'error';
    setStatus('Error', 'error');
    syncWebhooks();
    refreshAccountPanel();
    repaintPanels();
    setActiveTab('response');
    return false;
  }

  r.state = 'created';
  r.at = Date.now();
  setEventOpen('beat-cus', false); // its job is done — fold it away, the payment is the live one
  setStatus('Customer created', 'ok');
  customers.setCustomerId(id, { key: bucket }); // notifies: the chooser, the panel and the back office follow
  syncWebhooks();                   // starts the CUSTOMER_* watch
  refreshAccountPanel();
  repaintPanels();
  setActiveTab('response');
  return true;
}

/* ── Left panel: the account step ────────────────────────── */
/* The form mirrors the request body, in the body's own order — one field per
   row, so the SE can read straight across from a field to the line it writes.
   Every one is registered in sync.js FIELD_MAP, so focusing it lights that line
   up. `addresses[0].name` isn't listed: it tracks `name` rather than being typed.

   `kyc: true` marks the four enrichment fields. The BODY always carries them
   (one cus_*** has to be AFT-ready across all three verticals), but only a
   vertical where a real site would ask SHOWS them: a crypto onramp or a
   forex broker asks your nationality and occupation, a furniture shop does
   not. */
const ACCOUNT_FIELDS = [
  { id: 'f-cus-name',    path: 'name',            label: 'Full name',        autocomplete: 'name' },
  { id: 'f-cus-email',   path: 'email',           label: 'Email',            autocomplete: 'email', type: 'email' },
  { id: 'f-cus-dob',     path: 'date_of_birth',   label: 'Date of birth',    autocomplete: 'bday', kyc: true },
  { id: 'f-cus-birth',   path: 'birth_country',   label: 'Country of birth', autocomplete: 'off', kyc: true },
  { id: 'f-cus-nat',     path: 'nationality',     label: 'Nationality',      autocomplete: 'off', kyc: true },
  { id: 'f-cus-occ',     path: 'occupation',      label: 'Occupation',       autocomplete: 'organization-title', kyc: true },
  { id: 'f-cus-line1',   path: 'address.line_1',  label: 'Address',          autocomplete: 'address-line1' },
  { id: 'f-cus-city',    path: 'address.city',    label: 'City',             autocomplete: 'address-level2' },
  { id: 'f-cus-country', path: 'address.country', label: 'Country',          autocomplete: 'country-name' },
  { id: 'f-cus-zip',     path: 'address.zip',     label: 'Postcode',         autocomplete: 'postal-code' },
];
/** KYC fields show when the active industry pack's real-world merchants run
    KYC at signup (packs.js kycAtSignup — crypto and forex today). */
const visibleAccountFields = () =>
  ACCOUNT_FIELDS.filter((f) => !f.kyc || VERTICALS[state.vertical]?.kycAtSignup);

/** The field a given id writes — used by the input handler. */
export const accountFieldPath = (id) => ACCOUNT_FIELDS.find((f) => f.id === id)?.path || null;

/* ── The field at fault (3.1.4, P02X) ────────────────────── */
/* Rapyd's status block carries no separate field attribute, so the field is
   read off its error_code and message (the backend passes both through as
   data.raw — {error, message, raw:{error_code, status:'ERROR', …}}, HTTP 400).
   Both are folded to UPPER_SNAKE tokens and matched in order, most specific
   first: COUNTRY_OF_BIRTH must not land on the address country, and
   addresses[0].name or EMAIL_ADDRESS must not land on the street line. */
const FIELD_RULES = [
  { path: 'date_of_birth',   re: /_(DATE_OF_BIRTH|BIRTH_?DATE|DOB)_/,             hint: 'Enter your date of birth.' },
  { path: 'birth_country',   re: /_(BIRTH_COUNTRY|COUNTRY_OF_BIRTH)_/,           hint: 'Enter the country you were born in.' },
  { path: 'nationality',     re: /_NATIONALITY_/,                                 hint: 'Enter your nationality.' },
  { path: 'occupation',      re: /_OCCUPATION_/,                                  hint: 'Enter your occupation.' },
  { path: 'address.zip',     re: /_(ZIP|ZIP_CODE|POSTCODE|POSTAL(_CODE)?)_/,       hint: 'Enter a valid postcode.' },
  { path: 'address.city',    re: /_CITY_/,                                        hint: 'Enter your town or city.' },
  { path: 'address.country', re: /_COUNTRY_/,                                     hint: 'Enter a valid country.' },
  { path: 'email',           re: /_EMAIL_/,                                       hint: 'Enter a valid email address.' },
  { path: 'address.line_1',  re: /_(LINE_?1|STREET|ADDRESS(ES)?(?!(_0)?_NAME_))_/, hint: 'Enter your street address.' },
  { path: 'name',            re: /_(NAME|FIRST_NAME|LAST_NAME|FULL_NAME)_/,       hint: 'Enter your first and last name.' },
];

/** Pure: a rejected POST /v1/customers → { path, hint } of the ACCOUNT_FIELDS
    entry at fault, or null when Rapyd didn't name one (the general line stays).
    Only a 4xx carrying Rapyd's status block (raw.error_code) is Rapyd rejecting
    the body: a backend gate refusal (LIVE_FIELD_NOT_ALLOWED lists field names)
    never reached Rapyd, and a transport failure or a 5xx is not the shopper's
    input. The error_code has first say; the message is read only when the code
    names no field. */
export function customerErrorField(httpStatus, data) {
  if (!(httpStatus >= 400 && httpStatus < 500) || !data) return null;
  const raw = data.raw || {};
  if (!raw.error_code || isGateError(data)) return null;
  const fold = (parts) => `_${parts.filter(Boolean).join('_')}_`.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const match = (text) => FIELD_RULES.find((r) => r.re.test(text));
  const rule = match(fold([raw.error_code, data.error])) || match(fold([raw.message, data.message]));
  return rule ? { path: rule.path, hint: rule.hint } : null;
}

function accountFormHTML() {
  const st = beatState();
  const sending = st === 'sending';
  const r = record();
  const fields = visibleAccountFields();
  const fault = st === 'error' ? customerErrorField(r.httpStatus, r.data) : null;
  // A KYC field the current vertical hides can't be marked — keep the general line.
  const bad = fault && fields.some((f) => f.path === fault.path) ? fault : null;
  const field = (f) => {
    const isBad = bad?.path === f.path;
    return `
    <label class="acct-field${isBad ? ' invalid' : ''}">
      <span>${f.label}</span>
      <div class="co-input${isBad ? ' is-invalid' : ''}"><input id="${f.id}" ${f.type ? `type="${f.type}"` : ''} autocomplete="${f.autocomplete}" value="${esc(customers.getIdentityField(f.path))}" ${sending ? 'disabled' : ''}${isBad ? ` aria-invalid="true" aria-describedby="${f.id}-err"` : ''} /></div>
      ${isBad ? `<div class="acct-field-err" id="${f.id}-err">${esc(bad.hint)}</div>` : ''}
    </label>`;
  };
  const errLine = bad
    ? 'We couldn’t create your account. Check the field marked above.'
    : "We couldn't save your details. Please try again.";
  return `
    <div class="acct-block${sending ? ' locked' : ''}" id="acct-block">
      <div class="acct-fields">${fields.map(field).join('')}</div>
      ${st === 'error' ? `<div class="acct-err" role="alert">${errLine}</div>` : ''}
    </div>`;
}

/** The primary action's label/state. steps.js renders the button — it owns the
    frame's layout, and this owns the beat — so the two choices can sit on one
    plane. The real reason for a failure is in the Response tab, not here. */
export function accountCtaState() {
  const st = beatState();
  return {
    sending: st === 'sending',
    label: st === 'sending' ? 'Creating…' : st === 'error' ? 'Try again' : 'Create account',
  };
}

/** The signed-in account, as a row. Three homes, one template: the account
    page after the beat fires, the sign-in page's signed-in view, and the checkout
    frame's profile strip.

    A storefront shows you WHO you're signed in as — a name, an email, and what
    you have saved. Not the customer id it holds for you, not the currency of an
    order you haven't placed, and not a door into the merchant's own admin. The
    cus_*** lives in the response, the request bodies and the webhook, one pane
    to the right. */
export function customerRowHTML() {
  const id = customers.getIdentity();
  const n = customers.credentials().length;
  return `
    <div class="acct-block created" id="acct-block">
      <div class="acct-row">
        <span class="acct-tick">✓</span>
        <div class="acct-row-main">
          <div class="acct-row-name">${esc(id.name)}<span class="acct-row-mail">${esc(id.email)}</span></div>
          <div class="acct-row-id">${n ? `${n} saved card${n > 1 ? 's' : ''}` : 'No saved cards yet'}</div>
        </div>
      </div>
    </div>`;
}

/* The checkout frame's profile strip — who is paying, stated as fact. A guest
   says so; an account chosen but never created says the beat still has to run
   (the lazy fallback), so the strip never implies a cus_*** that doesn't exist. */
function stripHTML() {
  const cus = customers.getCustomerId();
  // Guest first: a shopper who signed out (or chose "check out as guest
  // instead") pays as a guest even though this tab still holds a cus_***.
  if (identityMode() !== 'guest' && cus) return customerRowHTML();
  if (identityMode() === 'guest') {
    return `
      <div class="acct-block strip" id="acct-block">
        <div class="acct-row">
          <span class="acct-tick guest">–</span>
          <div class="acct-row-main">
            <div class="acct-row-name">Guest checkout</div>
            <div class="acct-row-id">Nothing will be saved for next time.</div>
          </div>
        </div>
      </div>`;
  }
  // Chose an account but skipped the frame. Same row as the created one — the
  // details the shopper entered ARE what gets saved — with a sub that promises
  // rather than reports, so it never implies a cus_*** that doesn't exist yet.
  // ("Account not created yet" was system voice on a shopper's surface.)
  const id = customers.getIdentity();
  return `
    <div class="acct-block strip" id="acct-block">
      <div class="acct-row">
        <span class="acct-tick pending">+</span>
        <div class="acct-row-main">
          <div class="acct-row-name">${esc(id.name)}<span class="acct-row-mail">${esc(id.email)}</span></div>
          <div class="acct-row-id">We'll save these details when you place your order.</div>
        </div>
      </div>
    </div>`;
}

/** Step-aware: the FORM on the account frame, a read-only STRIP on the checkout
    frame. Both shells render this one call, so neither has to know the step —
    and refreshAccountPanel() keeps working on either, since every variant
    carries #acct-block. */
export function accountPanelHTML() {
  if (state.step === 'checkout') return stripHTML();
  if (state.step !== 'account') return '';
  if (customers.getCustomerId()) return customerRowHTML();
  // Returning against a merchant-vaulted card only: there's no customer object
  // to show. This used to return '' — which left the frame rendering the heading
  // "Create your account" and a Create button with NOTHING between them. The
  // form is what belongs here: this shopper has a saved card but no account yet,
  // so offering them one is exactly right.
  return accountFormHTML();
}

/** Repaint in place. Never called from the panel's own keystrokes — that would
    take the cursor with it. */
export function refreshAccountPanel() {
  syncAccountCta();
  const block = $('#acct-block');
  // The sign-in page's signed-in view shows the account row itself (steps.js);
  // a notify there (cards re-synced, a harvest) refreshes it — never removes it.
  if (state.step === 'account-q') {
    if (block && customers.getCustomerId()) block.outerHTML = customerRowHTML();
    return;
  }
  const html = accountPanelHTML();
  if (block) {
    if (html) block.outerHTML = html;
    else block.remove();
    return;
  }
  // The block can appear where there was none (mode switch, forget-profile) —
  // slot it after the chooser, which both shells render.
  if (html) $('.id-block')?.insertAdjacentHTML('afterend', html);
}

/* The primary action sits OUTSIDE the block — on one plane with "Skip for now",
   since they're two answers to the same question — so a beat transition
   (draft → sending → error) has to reach it separately from the block swap. */
function syncAccountCta() {
  const btn = $('#acct-create');
  if (!btn) return;
  const cta = accountCtaState();
  btn.disabled = cta.sending;
  btn.textContent = cta.label;
}

/* ── Wiring — document-delegated, once at module load (the blocks' innerHTML
   is rebuilt far more often than any mount() runs). ───────── */
document.addEventListener('input', (e) => {
  const path = accountFieldPath(e.target.id);
  if (!path) return;
  if (customers.getCustomerId()) return; // frozen — no update-customer call exists
  customers.setIdentityField(path, e.target.value);
  setStatus('Drafting request', 'drafting');
  refreshCustomerBeatCard();
});

/* The customer card's field↔JSON highlight lives HERE, not in a flow: the card
   is this module's (#req-json-cus), and the account frame renders under both
   models — the toolkit has no applyHighlight() of its own, so routing it
   through the flow left the toolkit's account frame dead. own-fields keeps
   owning the payment body's highlight. */
let cusFocusedId = null;
function applyCustomerHighlight() {
  highlightPaths($('#req-json-cus'), cusFocusedId ? (FIELD_MAP[cusFocusedId] || []) : []);
}
document.addEventListener('focusin', (e) => {
  if (!accountFieldPath(e.target.id)) return;
  cusFocusedId = e.target.id;
  applyCustomerHighlight();
});
document.addEventListener('focusout', (e) => {
  if (!accountFieldPath(e.target.id)) return;
  cusFocusedId = null;
  applyCustomerHighlight();
});

document.addEventListener('click', (e) => {
  if (e.target.closest('#acct-create')) { fireCreateCustomer(); return; }
  // leftView isn't a RESET_KEY, so the in-flight checkout survives the trip.
});

/* Credentials/customer changing (a save harvest, a profile re-key, forget) —
   repaint the step, but never over a field being typed into. */
customers.subscribeCustomers(() => {
  if (state.leftView !== 'client') return;
  // The card first: safe even mid-typing (it never touches the left panel), and
  // a customer arriving from a backfill has to reach the badge too.
  refreshCustomerBeatCard();
  syncWebhooks();
  if ($('#acct-block')?.contains(document.activeElement)) return;
  refreshAccountPanel();
});


/** Called by app.js on every flow render: keep the webhook panel's customer
    section in step with the mode (guest ⇄ account) and the active MID. */
export function syncCustomerBeat() { syncWebhooks(); }
