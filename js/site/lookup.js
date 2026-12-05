/* ─────────────────────────────────────────────────────────────
   "Sign in with a customer ID" — the SE's way back to a customer
   that already exists at Rapyd (one made in an earlier session, on
   another machine, or in the Rapyd dashboard).

   The sign-in page takes a cus_***; this fires the real
   GET /v1/customers/{id} (api.js retrieveCustomer) under the active
   env + MID and shows it in the engine room like any other beat. On
   success the customer becomes the session customer for that bucket
   (customers.adoptCustomer — its name/email greet the shopper) and its
   saved cards load through the list call (site/account.js
   fireMethodsSync). On failure the page says so in shopper words and
   the Response tab carries Rapyd's real error.

   Welcome back (the signed-in page, every vertical) and a customer
   remembered from storage fire the same call through refreshCustomer:
   it refreshes the name, email and default_payment_method and never
   signs the shopper out.

   Markup-free apart from the two engine-room cards; js/steps.js owns
   the sign-in page and wires the button.
   ───────────────────────────────────────────────────────────── */

import { beatBadge, httpPillHTML } from '../tags/resolve.js';
import { state } from '../state.js';
import * as customers from '../customers.js';
import { retrieveCustomer } from '../api.js';
import { beatCardHTML } from '../customer-beat.js';
import { renderJSONView } from '../json-view.js';
import { headersHTML, fillSignature, newSaltTimestamp } from '../signing.js';
import { setActiveTab, setStatus, esc } from '../ui.js';
import { isSignedIn } from './session.js';

/** A Rapyd customer id, as typed. Checked before any call goes out. */
export const CUS_ID = /^cus_[A-Za-z0-9]{6,64}$/;

let rec = { status: 'idle', why: null, key: null, cus: null, httpStatus: null, data: null, salt: null };
let seq = 0;

const path = (cus) => `/v1/customers/${cus}`;

/* The GET itself — swappable so tests/unit.js can run the flow with no network. */
let readCustomer = retrieveCustomer;
export function setCustomerReader(fn) { readCustomer = typeof fn === 'function' ? fn : retrieveCustomer; }

/** The customer-ID form's state for the sign-in page: 'idle' | 'sending' |
    'done'. A Welcome back re-read is not the form's — it reads 'idle'. */
export const lookupStatus = () => (rec.key === customers.bucketKey() && rec.why === 'signin' ? rec.status : 'idle');
/** Which call the cards show: 'signin' | 'refresh' | null. */
export const lookupKind = () => rec.why;

/* One GET /v1/customers/{id}, recorded for the engine-room cards. `why` is
   'signin' (the customer-ID form) or 'refresh' (Welcome back). Resolves to
   { stale } when a newer call superseded it, else { ok, cus, key }. A refresh
   leaves the Request/Response tabs alone — it fires as a page is entered, and
   yanking the SE's tab mid-sentence is what the old prepared-only card avoided. */
async function retrieve(id, why, onUpdate) {
  const mySeq = ++seq;
  // Captured at send time: the customer must land under the MID that found it.
  const key = customers.bucketKey();
  const env = state.env, profile = state.profile;
  rec = { status: 'sending', why, key, cus: id, httpStatus: null, data: null, salt: newSaltTimestamp() };
  // A background re-read (a remembered customer resynced on another page,
  // e.g. mid-checkout after a MID switch) stays silent like the list call:
  // the status belongs to that page. Only the form and Welcome back own it.
  const ownsStatus = () => why === 'signin' || state.step === 'account-q';
  if (ownsStatus()) setStatus('Retrieving customer…', 'processing');
  if (why === 'signin') setActiveTab('request');
  onUpdate();

  let httpStatus = 0, data = null;
  try {
    ({ httpStatus, data } = await readCustomer(id, env, profile));
  } catch (err) {
    data = { error: 'NETWORK_ERROR', message: err?.message || 'request failed' };
  }
  if (mySeq !== seq) return { stale: true }; // superseded by a newer call
  rec = { ...rec, status: 'done', httpStatus, data };
  const cus = data?.data;
  const ok = isFound(httpStatus, data, id);
  if (ownsStatus()) setStatus(ok ? 'Customer retrieved' : 'Error', ok ? 'ok' : 'error');
  if (why === 'signin') setActiveTab('response');
  return { ok, cus, key };
}

/** Whether a retrieve answered with the customer that was asked for. Pure —
    exported for tests/unit.js. */
export function isFound(httpStatus, data, id) {
  return httpStatus >= 200 && httpStatus < 400 && !data?.error && data?.data?.id === id;
}

/** Look `id` up and, when Rapyd knows it, adopt it. Resolves to null on
    success or the shopper-facing reason it didn't work. Never rejects.
    `onUpdate` repaints (the router's job). */
export async function signInWithCustomerId(raw, onUpdate = () => {}) {
  const id = String(raw || '').trim();
  if (!CUS_ID.test(id)) return 'That doesn’t look like a customer ID — it starts with cus_.';
  const r = await retrieve(id, 'signin', onUpdate);
  if (r.stale) return null;
  if (!r.ok) { onUpdate(); return 'We couldn’t find that customer. Check the ID and try again.'; }
  customers.adoptCustomer(id, { name: r.cus.name, email: r.cus.email }, { key: r.key });
  onUpdate();
  return null;
}

/** Welcome back: re-read the signed-in customer `id` from Rapyd — it may have
    changed elsewhere (dashboard, another tab) — and take its name, email and
    default_payment_method. A failure is shown in the engine room and changes
    nothing else: the shopper stays signed in with the tab's details.
    Resolves to 'ok' | 'failed' | 'stale' (a newer call took over). Never rejects. */
export async function refreshCustomer(id, onUpdate = () => {}) {
  if (!CUS_ID.test(String(id || ''))) return 'failed';
  const r = await retrieve(id, 'refresh', onUpdate);
  if (r.stale) return 'stale';
  // Signed out while the GET was out: the shopper is a guest now, and the
  // checkout's details are theirs to type — don't write Rapyd's over them.
  if (r.ok && isSignedIn()) {
    customers.refreshCustomerDetails(id, {
      name: r.cus.name, email: r.cus.email, default_payment_method: r.cus.default_payment_method,
    }, { key: r.key });
  }
  onUpdate();
  return r.ok ? 'ok' : 'failed';
}

/** The request card, or '' when no lookup ran for the active bucket. */
export function lookupRequestCardHTML() {
  if (rec.status === 'idle' || rec.key !== customers.bucketKey()) return '';
  const ok = rec.status === 'done' && rec.httpStatus >= 200 && rec.httpStatus < 400 && !rec.data?.error;
  return beatCardHTML({
    id: 'beat-cus-lookup', method: 'GET', path: path(rec.cus), // text — beatCardHTML escapes
    ...beatBadge(rec.status === 'sending' ? 'request.sending' : ok ? 'request.sent' : 'request.failed'),
    inner: `
      ${headersHTML(rec.salt)}
      <div class="req-bodylabel"><p class="eng-label">Request body</p><span class="hint">a GET carries none · ${rec.why === 'refresh' ? 'Welcome back re-reads the customer' : 'sign in with a customer ID'}</span></div>`,
  });
}

/** Sign the painted card (same salt it was drawn with). */
export function fillLookupSignature() {
  const card = document.getElementById('beat-cus-lookup');
  if (card && rec.salt) fillSignature(card, 'get', path(rec.cus), rec.salt, null, 'beat-cus-lookup');
}

/** The response card, or '' until the lookup has answered. */
export function lookupResponseCardHTML() {
  if (rec.key !== customers.bucketKey()) return '';
  if (rec.status === 'sending') {
    return beatCardHTML({
      id: 'beat-cus-lookup-res', method: 'GET', path: path(rec.cus), ...beatBadge('request.sending'),
      inner: `<div class="eng-sending"><span class="spin"></span>Awaiting Rapyd response…</div>`,
    });
  }
  if (rec.status !== 'done') return '';
  const ok = rec.httpStatus >= 200 && rec.httpStatus < 400 && !rec.data?.error;
  return beatCardHTML({
    id: 'beat-cus-lookup-res', method: 'GET', path: path(rec.cus),
    ...(ok ? beatBadge('customer.found') : beatBadge('response.error', { error: String(rec.data?.error || 'failed') })),
    inner: `
      <div class="eng-pillrow">${httpPillHTML(rec.httpStatus, rec.data?.error, 'cus-lookup-res')}</div>
      ${renderJSONView(rec.data ?? { error: 'no response body' })}`,
  });
}
