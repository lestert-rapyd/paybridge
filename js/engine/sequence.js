/* ─────────────────────────────────────────────────────────────
   Engine room · the Sequence view.

   One expandable card per EVENT (a Rapyd call, a simulated step, or an
   async step that follows one), each broken into its backend parts:

     Headers → API request → API response → Webhooks (sync)

   Its head reads in four layers: what the call does · method + endpoint
   (Prepared, or the HTTP answer) · the criteria pill · the webhooks pill —
   each pill opening to one pill per item. The pills follow the design
   audit's standard (css/main.css "Pill standard").

   followed by the async events (the webhooks a later shopper/Rapyd step
   produces) and, last, "Other events": webhooks about this run that no
   expectation claimed.

   The flows' contract is unchanged: they still build one beat card per call
   side (customer-beat.js beatCardHTML — `beat-<step>` for the request,
   `beat-<step>-res` for the response) and hand the panel's markup over with
   setPanel('request' | 'response', html). This module parses those cards,
   groups the two sides of a call into one event (registry STEPS), moves the
   signed headers into their own layer, and paints the whole sequence. The
   event keeps the request card's id, so the flows' own signature fills
   ($('#beat-pay') …) and JSON highlights keep finding their nodes.

   What a call is EXPECTED to produce — response criteria, sync and async
   webhooks — is data in tags/registry.js (EXPECT / ASYNC), the same file
   the Tag Studio reads. Values are read back out of the rendered JSON
   (every value carries its data-path), so no flow has to pass its response
   twice.

   Webhooks arrive through ingestWebhooks() from every poller (webhooks.js,
   add-card, wallet, back office) and are attributed by attribute() — pure,
   unit-tested — to the first expected slot whose type matches and whose
   linked ids agree.

   Two sources: the client site's and the back office's. The panel shows
   whichever the left tab is on; the other keeps its markup for when the SE
   switches back.
   ───────────────────────────────────────────────────────────── */

import { state } from '../state.js';
import { esc } from '../ui.js';
import { CALLS, STEPS, ASYNC, noteFor, expectFor } from '../tags/registry.js';
import { fieldPills, verifyChip, SHOW_WEBHOOK_TRUST } from './wh-card.js';
import { renderJSONView } from '../json-view.js';
import { classify, isTrusted } from '../classify.js';

const SKEW_MS = 30000; // server vs browser clock

/* ── Pure helpers (exported for the unit tests) ───────────── */

/** `a.b.0.c` over an object. */
export function getPath(obj, path) {
  return String(path).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

const present = (v) => v !== undefined && v !== null && v !== '';

/** One criterion over a value lookup: { pass: true | false | null (no data) }. */
export function checkCriterion(c, lookup) {
  const v = lookup(c.path);
  switch (c.op) {
    case 'exists': return present(v);
    case 'eq': return v === undefined ? false : v === c.value;
    case 'neq': return v !== c.value;
    case 'in': return Array.isArray(c.value) && c.value.includes(v);
    default: return false;
  }
}

/** Which scenario a response is: 'failure' | 'action' | 'success'. */
export function scenarioOf(lookup, httpStatus = null) {
  const st = lookup('status.status');
  if (present(lookup('error')) || st === 'ERROR' || (httpStatus != null && (httpStatus === 0 || httpStatus >= 400))) return 'failure';
  if (lookup('data.status') === 'ACT' || lookup('data.next_action') === '3d_verification') return 'action';
  return 'success';
}

const ID_KINDS = [['payment_', 'payment'], ['cus_', 'customer'], ['card_', 'card'], ['payout_', 'payout'], ['checkout_', 'checkout'], ['hp_', 'hosted']];
/** The ids a call's JSON names: { payment, customer, card, payout, checkout, hosted, ref }.
    Only shallow paths count (data.id, data.customer_token, customer …) —
    deep ones (payment_method_data.id …) describe something else. */
export function idsFrom(entries) {
  const ids = {};
  for (const [path, v] of entries) {
    if (typeof v !== 'string' || !v) continue;
    const depth = path.split('.').length;
    if (/(^|\.)merchant_reference_id$/.test(path) && depth <= 2) { ids.ref ??= v; continue; }
    if (depth > 2) continue;
    if (!/(^|\.)(id|customer|customer_token|payment_method|payment|payout|checkout)$/.test(path)) continue;
    const hit = ID_KINDS.find(([p]) => v.startsWith(p));
    if (hit) ids[hit[1]] ??= v;
  }
  return ids;
}

const keyOf = (w) => w.event_id || `${w.type}|${w.received_at}`;
const typeMatches = (slot, w) => (slot.anyOf ? slot.anyOf.includes(w.type) : slot.type === w.type);

/** Every link whose id is known AND whose path the webhook carries must agree,
    and at least one must be comparable. */
export function linksMatch(links = {}, w, ids) {
  let compared = 0;
  for (const [path, kind] of Object.entries(links)) {
    const want = ids[kind];
    const got = getPath(w.raw, path);
    if (!present(want) || !present(got)) continue;
    if (want !== got) return false;
    compared++;
  }
  return compared > 0;
}

/** Ids a claimed webhook reveals (a payment's card, a card's payment). */
function learn(ids, w) {
  const d = w.raw?.data || {};
  const put = (kind, v) => { if (typeof v === 'string' && v && !ids[kind]) ids[kind] = v; };
  for (const v of [d.id, d.payment_method, d.customer_token, d.customer]) {
    const hit = typeof v === 'string' && ID_KINDS.find(([p]) => v.startsWith(p));
    if (hit) put(hit[1], v);
  }
}

const RELATE_PATHS = ['data.id', 'data.customer_token', 'data.customer', 'data.payment_method', 'data.merchant_reference_id', 'data.payment', 'data.original_payment'];
function relates(w, known) {
  if (known.has(w.merchant_reference_id) || known.has(w.payment_id)) return true;
  return RELATE_PATHS.some((p) => known.has(getPath(w.raw, p)));
}

/** Attribute webhooks to expected slots.
    groups: [{ id, ids, since, slots: [{ type | anyOf, links }] }] in display
    order — an async group shares its call's `ids` object, so what one
    claimed webhook reveals (a card id) is visible to the next pass.
    Returns { claimed: Map(`${groupId}#${i}` → webhook), other: [webhooks] }. */
export function attribute(groups, webhooks, skew = SKEW_MS) {
  const sorted = [...webhooks].sort((a, b) => (a.received_at || 0) - (b.received_at || 0));
  const claimed = new Map();
  const used = new Set();
  for (let pass = 0; pass < 4; pass++) {
    let progress = false;
    for (const g of groups) {
      if (!g.since) continue; // nothing sent yet — nothing can be its webhook
      g.slots.forEach((slot, i) => {
        const sk = `${g.id}#${i}`;
        if (claimed.has(sk)) return;
        const w = sorted.find((x) => !used.has(keyOf(x)) && typeMatches(slot, x)
          && (x.received_at || 0) >= g.since - skew && linksMatch(slot.links, x, g.ids));
        if (!w) return;
        claimed.set(sk, w);
        used.add(keyOf(w));
        learn(g.ids, w);
        progress = true;
      });
    }
    if (!progress) break;
  }
  const sinces = groups.map((g) => g.since).filter(Boolean);
  const from = sinces.length ? Math.min(...sinces) - skew : null;
  const known = new Set(groups.flatMap((g) => Object.values(g.ids)).filter(present));
  const other = from == null ? [] : sorted.filter((w) => !used.has(keyOf(w)) && (w.received_at || 0) >= from && relates(w, known));
  return { claimed, other };
}

/* ── State ─────────────────────────────────────────────────── */
const sides = { client: { request: '', response: '', webhooks: '' }, backoffice: { request: '', response: '', webhooks: '' } };
const activeSource = () => (state.leftView === 'backoffice' ? 'backoffice' : 'client');
const store = new Map();       // webhook key → event
const watches = new Map();     // watch key → { live, text, id, configured, note, fallback }
const firstSeen = new Map();   // `${call}|${response id}` → ms (a response's arrival)
const openState = new Map();   // event / part id → bool
const whOpen = new Set();      // webhook keys the SE expanded
let model = null;              // last painted { events, groups }

const $panel = () => document.getElementById('panel-sequence');

/** Hand a side of the panel over. `side`: 'request' | 'response' | 'webhooks'
    (the last only for loose back-office markup). Paints synchronously — the
    flows sign and highlight the nodes right after. */
export function setPanel(side, html, { source = 'client' } = {}) {
  sides[source][side] = html || '';
  if (source === activeSource()) paint();
}
/** Forget a source's markup (a flow reset). */
export function clearPanels(source = 'client', which = ['request', 'response', 'webhooks']) {
  for (const s of which) sides[source][s] = '';
  if (source === activeSource()) paint();
}

/** Every poller pushes what it read; duplicates are ignored. */
export function ingestWebhooks(list) {
  let changed = false;
  for (const w of list || []) {
    if (!w || !w.type) continue;
    const k = keyOf(w);
    const had = store.get(k);
    if (!had || had.verified !== w.verified) { store.set(k, w); changed = true; }
  }
  if (store.size > 400) [...store.keys()].slice(0, store.size - 400).forEach((k) => store.delete(k));
  if (changed) paintWebhooks();
}
/** One status line per watch (null removes it). */
export function setWatch(key, info) {
  const before = JSON.stringify(watches.get(key) || null);
  if (info) watches.set(key, info); else watches.delete(key);
  if (JSON.stringify(info || null) !== before) paintWebhooks();
}
/** Fold or unfold an event (customer-beat folds its card once it's done). */
export function setEventOpen(id, open) { openState.set(id, !!open); }

/** Repaint from what's held (a left-tab switch, published tags). */
export function repaintSequence() { paint(); }

/* ── Parsing the flows' beat cards ────────────────────────── */
function parseSide(html, sideName) {
  const out = { pre: [], cards: [] };
  if (!html) return out;
  const t = document.createElement('template');
  t.innerHTML = html;
  let last = null;
  for (const node of [...t.content.childNodes]) {
    if (node.nodeType === 3 && !node.textContent.trim()) continue;
    if (node.nodeType === 8) continue;
    if (node.nodeType === 1 && node.matches('details.beat-card')) {
      last = cardOf(node);
      out.cards.push(last);
    } else if (node.nodeType === 1 && node.matches('.eng-empty')) {
      continue;
    } else if (last) last.extra.push(node);
    else out.pre.push(node);
  }
  // Loose markup (the back office): one anonymous call, its head read off
  // the .req-headline it carries.
  if (!out.cards.length && out.pre.some((n) => n.nodeType === 1 || n.textContent.trim())) {
    const wrap = document.createElement('div');
    out.pre.forEach((n) => wrap.appendChild(n));
    const headline = wrap.querySelector('.req-headline');
    const card = {
      id: `seq-loose-${sideName}`, step: 'loose', looseSide: sideName, n: null, sim: false, badge: '',
      method: headline?.querySelector('.method-pill')?.textContent || '',
      path: headline?.querySelector('.req-path')?.innerHTML || '',
      body: [], extra: [],
    };
    headline?.remove();
    card.body = [...wrap.childNodes];
    out.pre = [];
    out.cards.push(card);
  }
  return out;
}

function cardOf(el) {
  const head = el.querySelector(':scope > summary');
  const body = el.querySelector(':scope > .beat-body');
  return {
    id: el.id,
    step: String(el.id || '').replace(/^beat-/, ''),
    n: head?.querySelector('.beat-n')?.textContent || null,
    method: head?.querySelector('.method-pill')?.textContent || '',
    path: head?.querySelector('.req-path')?.innerHTML || '',
    badge: head?.querySelector('.beat-state')?.outerHTML || '',
    sim: el.classList.contains('sim'),
    body: body ? [...body.childNodes] : [],
    extra: [],
  };
}

/** step → { call, side } — registry STEPS, else the `-res` suffix. */
function sideOf(step) {
  const s = STEPS[step];
  if (s) return { call: s.call, side: s.side };
  if (step === 'loose') return { call: 'loose', side: null };
  return step.endsWith('-res') ? { call: step.slice(0, -4), side: 'res' } : { call: step, side: 'req' };
}

/** The JSON a part rendered, as path → value (from the viewer's data-path). */
function valuesIn(nodes) {
  const map = new Map();
  for (const n of nodes) {
    if (n.nodeType !== 1) continue;
    const list = n.matches?.('[data-path]') ? [n, ...n.querySelectorAll('[data-path]')] : n.querySelectorAll('[data-path]');
    for (const el of list) {
      if (map.has(el.dataset.path)) continue;
      const tok = el.firstElementChild;
      const text = el.textContent;
      let v = text;
      if (tok?.classList.contains('jv-empty')) v = '';
      else if (tok?.classList.contains('tok-bool')) v = text === 'true' ? true : text === 'false' ? false : null;
      else if (tok?.classList.contains('tok-num')) v = Number(text);
      else if (text.startsWith('"') && text.endsWith('"')) v = text.slice(1, -1);
      map.set(el.dataset.path, v);
    }
  }
  return map;
}
const lookupIn = (map) => (path) => {
  if (map.has(path)) return map.get(path);
  for (const k of map.keys()) if (k.startsWith(`${path}.`)) return {}; // an object/array that has children
  return undefined;
};

const LOOSE_CALLS = ['cus-lookup', 'pm-list', 'pay'];
/* Back-office calls with no journey card of their own. */
const LOOSE_TITLES = [
  ['GET', /^\/v1\/payments\/[^/]+$/, 'Retrieve the payment'],
  ['POST', /^\/v1\/refunds$/, 'Refund the payment'],
  ['GET', /^\/v1\/payouts\/[^/]+$/, 'Retrieve the payout'],
];
const looseTitle = (method, path) => LOOSE_TITLES.find(([m, re]) => m === String(method).trim().toUpperCase() && re.test(String(path).split('?')[0]))?.[2] || 'Back office call';

/** The registry call a method + concrete path is ('GET /v1/customers/cus_1' → cus-lookup). */
function callFor(method, path) {
  const m = String(method || '').trim().toUpperCase();
  const p = String(path || '').split('?')[0];
  // Only calls whose title reads right outside their journey (GET
  // /v1/payments/{id} is add-card's "Confirm the card was saved").
  const hit = Object.entries(CALLS).filter(([id]) => LOOSE_CALLS.includes(id)).find(([, c]) => c.method === m
    && new RegExp(`^${c.path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\\{[^}]+\\\}|\{[^}]+\}/g, '[^/]+')}$`).test(p));
  return hit ? hit[0] : null;
}

/* ── Model ─────────────────────────────────────────────────── */
function buildModel() {
  const src = sides[activeSource()];
  const req = parseSide(src.request, 'request');
  const res = parseSide(src.response, 'response');
  const byCall = new Map();
  const order = [];
  const ev = (call) => {
    if (!byCall.has(call)) { byCall.set(call, { call, req: null, res: null }); order.push(call); }
    return byCall.get(call);
  };
  for (const c of [...req.cards, ...res.cards]) {
    const { call, side } = sideOf(c.step);
    const e = ev(call);
    // A single-card call (the FX quote) is its response; a sim step is its request.
    const isRes = side === 'res' || c.looseSide === 'response' || (CALLS[call]?.res?.single && !CALLS[call]?.req);
    if (isRes) e.res = e.res || c; else if (!e.req) e.req = c;
  }
  const events = [];
  const groups = [];
  order.forEach((call) => {
    const e = byCall.get(call);
    const reqVals = e.req ? valuesIn(e.req.body) : new Map();
    const resVals = e.res && !e.req?.sim ? valuesIn(e.res.body) : new Map();
    const look = lookupIn(resVals);
    const hasResponse = resVals.size > 0;
    const path = (e.req || e.res).path.replace(/&amp;/g, '&');
    // Loose markup (the back office) names no step — match its method + path
    // against the registry so it gets the call's title and expectations.
    const known = call === 'loose' ? callFor((e.req || e.res).method, path) : call;
    const variant = expectFor(known, path);
    const scenario = hasResponse ? scenarioOf(look) : null;
    const exp = variant && scenario ? variant[scenario] || null : null;
    const ids = { ...idsFrom(reqVals), ...idsFrom(resVals) };
    if (call === 'cus' && hasResponse && look('data.id')) ids.customer = look('data.id');
    let since = null;
    if (hasResponse) {
      const fk = `${call}|${look('data.id') || path}`;
      if (!firstSeen.has(fk)) firstSeen.set(fk, Date.now());
      since = firstSeen.get(fk);
    }
    const event = {
      id: e.req?.id || `seq-${call}`, call, known, req: e.req, res: e.res, path, variant, scenario, exp, ids, since,
      rid: hasResponse && present(look('data.id')) ? String(look('data.id')) : null,
      criteria: (exp?.criteria || []).map((c) => ({ ...c, pass: checkCriterion(c, look), actual: look(c.path) })),
      sim: !!(e.req?.sim || e.res?.sim),
    };
    events.push(event);
    if (!event.sim) groups.push({ id: event.id, ids, since, slots: exp?.sync || [] });
    if (exp?.async && ASYNC[exp.async]) {
      const a = ASYNC[exp.async];
      const aev = { id: `seq-async-${event.id}`, asyncOf: event, def: a, key: exp.async };
      events.push(aev);
      groups.push({ id: aev.id, ids, since, slots: a.sync });
    }
  });
  return { pre: [...req.pre, ...res.pre], events, groups, loose: src.webhooks };
}

/* ── Markup ────────────────────────────────────────────────── */
const isOpen = (id, dflt = true) => (openState.has(id) ? openState.get(id) : dflt);
const fmt = (v) => (v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v));

/** payment_7053488d4cb3b2620a1f… → payment_7053…262c. The prefix and BOTH
    ends stay. No longer used on screen (values show in full); kept for
    anything that needs a short form in plain text. */
export function midId(id, keep = 4) {
  const s = String(id ?? '');
  const us = s.indexOf('_');
  const head = us > 0 && us < 16 ? us + 1 : 0;
  if (s.length <= head + keep * 2 + 3) return s;
  return `${s.slice(0, head + keep)}…${s.slice(-keep)}`;
}
const ID_LIKE = /^[a-z][a-z0-9]{1,14}_[A-Za-z0-9_]{8,}$/;

/** An id as a value pill (PL3): in full, on one line; a click copies it. */
function idTile(id) {
  const s = String(id);
  return `<code class="seq-id" title="Click to copy" data-copy="${esc(s)}">${esc(s)}</code>`;
}
function valHTML(v) {
  const s = fmt(v);
  if (ID_LIKE.test(s)) return idTile(s);
  return `<code class="seq-val">${esc(s)}</code>`;
}

function chip(text, tone, title = '') { return `<span class="seq-chip ${tone}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`; }

function checkRow(path, valueHTML, tone, hint = '', arrow = '→') {
  return `<div class="seq-check ${tone}"><span class="seq-dot"></span><code>${esc(path)}</code><span class="seq-arrow">${arrow}</span>${valueHTML}${hint ? `<span class="seq-hint">${esc(hint)}</span>` : ''}</div>`;
}

/* ── The tile's head: four layers ──────────────────────────────
   1 what the call does · 2 method + endpoint, then Prepared or the HTTP
   answer · 3 the criteria pill, opening to one pill per criterion ·
   4 the webhooks pill, opening to one pill per expected webhook.
   Before the call is sent, 3 and 4 show what the success outcome expects,
   in grey. */

/** What a call expects before Rapyd answers — its success outcome. */
function expectedVariant(ev) {
  const v = ev.variant || {};
  return v.success || v.action || v.failure || null;
}
const wantText = (c) => (c.op === 'exists' ? 'exists'
  : c.op === 'in' ? `in ${c.value.join(' | ')}`
    : `${c.op === 'neq' ? '≠' : '='} ${fmt(c.value)}`);

function criteriaItems(ev) {
  if (ev.scenario) {
    return ev.criteria.map((c) => {
      const got = c.actual === undefined ? 'missing' : c.actual && typeof c.actual === 'object' ? 'present' : fmt(c.actual);
      return { tone: c.pass ? 'ok' : 'bad', html: `<i>${esc(c.path)}</i>${esc(got)}`, title: c.pass ? '' : `Expected ${wantText(c)}` };
    });
  }
  return (expectedVariant(ev)?.criteria || []).map((c) => ({ tone: 'mute', html: `<i>${esc(c.path)}</i>${esc(wantText(c))}` }));
}

/** The webhook slots an event shows, and whether it has been answered. */
function slotsOf(ev) {
  if (ev.asyncOf) return { slots: ev.def.sync || [], ids: ev.asyncOf.ids, rid: ev.asyncOf.rid, scenario: ev.asyncOf.scenario, answered: true };
  if (ev.scenario) return { slots: ev.exp?.sync || [], ids: ev.ids, rid: ev.rid, scenario: ev.scenario, answered: true };
  return { slots: expectedVariant(ev)?.sync || [], ids: ev.ids, rid: ev.rid, scenario: null, answered: false };
}
const slotTypes = (slot) => (slot.anyOf || [slot.type]).join(' | ');

/** Link checks for one slot: each linked id path, its tone and value. */
function linkChecks(slot, w, ids, rid, answered) {
  return Object.entries(slot.links || {}).map(([path, kind]) => {
    const want = ids[kind];
    if (!w) return { path, tone: answered ? 'wait' : 'mute', html: present(want) ? valHTML(want) : `<span class="seq-hint">${esc(kind)} id</span>` };
    const got = getPath(w.raw, path);
    if (!present(got)) return { path, tone: 'mute', html: '<span class="seq-hint">not in this event</span>' };
    if (present(want) && want !== got) return { path, tone: 'bad', html: valHTML(got), hint: `expected ${want}` };
    return { path, tone: 'ok', html: rid && got === rid ? '<span class="seq-same">the response’s id</span>' : valHTML(got) };
  });
}

function webhookItems(ev, att) {
  const { slots, ids, rid, answered } = slotsOf(ev);
  return slots.map((slot, i) => {
    const sid = `${ev.id}#${i}`;
    const w = answered ? att.claimed.get(sid) : null;
    const bad = w && linkChecks(slot, w, ids, rid, answered).some((c) => c.tone === 'bad');
    return { tone: !answered ? 'mute' : !w ? 'wait' : bad ? 'bad' : 'ok', sid, html: esc(w?.type || slotTypes(slot)) };
  });
}

/** A count pill ("2/2 Criteria") that opens to its item pills. */
function foldHTML(ev, key, noun, items, answered) {
  if (!items.length) return `<div class="seq-line">${chip(key === 'crit' ? 'No criteria set' : 'No webhooks', 'mute')}</div>`;
  const met = items.filter((x) => x.tone === 'ok').length;
  const tone = !answered ? 'mute' : items.some((x) => x.tone === 'bad') ? 'bad' : met === items.length ? 'ok' : 'wait';
  const pid = `${ev.id}:${key}`;
  const open = isOpen(pid, tone === 'bad');
  const pills = items.map((x) => `<span class="seq-item ${x.tone}${x.sid ? ' go' : ''}"${x.sid ? ` data-goto="${esc(x.sid)}" role="button" tabindex="0"` : ''}${x.title ? ` title="${esc(x.title)}"` : ''}>${x.html}</span>`).join('');
  return `
    <div class="seq-line">
      <button type="button" class="seq-count ${tone}" data-fold="${esc(pid)}" aria-expanded="${open}"><span class="seq-chev">▸</span>${met}/${items.length} ${noun}</button>
      <div class="seq-items"${open ? '' : ' hidden'}>${pills}</div>
    </div>`;
}

function linesHTML(ev, att) {
  if (ev.sim) return '';
  return (ev.asyncOf ? '' : foldHTML(ev, 'crit', 'Criteria', criteriaItems(ev), !!ev.scenario))
    + foldHTML(ev, 'whs', 'Webhooks', webhookItems(ev, att), slotsOf(ev).answered);
}

/* The head chip for a webhook's signature (the full chip sits in its body). */
function trustChip(w) {
  if (!SHOW_WEBHOOK_TRUST) return '';
  if (w.source === 'retrieve') return chip('Retrieved', 'ok', 'Confirmed via Retrieve Payment');
  if (w.verified === 'verified') return chip('Verified', 'ok', `Rapyd signature verified${w.verified_env ? ` · ${w.verified_env}` : ''}`);
  if (w.verified === 'unverified' || w.verified === 'skipped') {
    return chip('Unverified', 'wait', `${w.verified === 'skipped' ? 'No Rapyd signature headers' : 'Rapyd signature did not match'} — shown, but confirmed via Retrieve Payment before it counts`);
  }
  return '';
}

/** One webhook as a single row — type, id, links at a glance; the link
    checks, fields, note and payload open on click. A failed link check
    opens by default. `expected`: not sent yet — the row only names it. */
function whRowHTML({ sid, w, type, links = '', linkChip = '', confirm = false, note = '', bad = false, expected = false }) {
  const k = w ? keyOf(w) : '';
  const open = isOpen(`slot:${sid}`, bad);
  const kind = w ? classify(w) : '';
  const untrusted = SHOW_WEBHOOK_TRUST && w && kind !== 'pending' && !isTrusted(w) && w.verified !== undefined;
  return `
    <div class="seq-slot ${w ? 'got' : expected ? 'exp' : 'wait'}${bad ? ' bad' : ''}${open ? ' open' : ''}" data-slot="${esc(sid)}">
      <div class="seq-slot-head" role="button" tabindex="0" aria-expanded="${open}">
        <span class="seq-chev">▸</span><span class="seq-dot"></span><span class="seq-type">${esc(type)}</span>
        ${w ? (w.event_id ? idTile(w.event_id) : '') : expected ? '' : '<span class="seq-pending">Pending webhook…</span>'}
        ${confirm ? '<span class="seq-confirm" title="Not yet seen end to end — propose a change in the Tag Studio’s Sequence view">To confirm</span>' : ''}
        <span class="seq-slot-end">${linkChip}${w ? trustChip(w) : ''}</span>
      </div>
      <div class="seq-slot-body">
        ${links ? `<div class="seq-checks">${links}</div>` : ''}
        ${w ? `<div class="seq-fields${untrusted ? ' untrusted' : ''}">${fieldPills(w)}${verifyChip(w)}</div>` : ''}
        ${note ? `<div class="seq-note"><span class="seq-info" aria-hidden="true">ⓘ</span>${esc(note)}</div>` : ''}
        ${w ? `<details class="seq-payload" data-pl="${esc(k)}" ${whOpen.has(k) ? 'open' : ''}><summary><span class="seq-chev">▸</span>Payload</summary>${renderJSONView(w.raw || w)}</details>` : ''}
      </div>
    </div>`;
}

function slotHTML(ev, slot, i, att) {
  const { ids, rid, scenario, answered } = slotsOf(ev);
  const sid = `${ev.id}#${i}`;
  const w = answered ? att.claimed.get(sid) : null;
  const checks = linkChecks(slot, w, ids, rid, answered);
  const ok = checks.filter((c) => c.tone === 'ok').length;
  const bad = checks.filter((c) => c.tone === 'bad').length;
  const links = checks.map((c) => checkRow(c.path, c.html, c.tone, c.hint || '', '=')).join('');
  const linkChip = w && checks.length ? chip(`${ok}/${checks.length} Links`, bad ? 'bad' : ok === checks.length ? 'ok' : 'mute') : '';
  return whRowHTML({
    sid, w, type: w?.type || slotTypes(slot), links, linkChip, confirm: slot.confirm, bad: bad > 0, expected: !answered,
    note: noteFor(w?.type || (slot.anyOf || [slot.type])[0], scenario),
  });
}

/* One line per watch: what's listening, on which id, and the poll fallback. */
function refHTML(id) {
  return String(id || '').split(' · ').filter(Boolean).map((part) => {
    const m = part.match(/^(ref)\s+(.+)$/);
    return m ? `<span class="seq-ref">${m[1]} ${idTile(m[2])}</span>` : idTile(part);
  }).join('');
}
function watchHTML() {
  if (!watches.size) return '';
  return [...watches.values()].map((w) => {
    const fb = w.fallback;
    const fbOk = fb && (fb.status === 'CLO' || fb.paid === true || fb.paid === 'true');
    return `
    <div class="wh-status seq-watchline ${w.live ? 'live' : ''}"><span class="wh-status-dot"></span><span>${esc(w.text)}</span><span class="seq-watch-ids">${refHTML(w.id)}</span>${fb ? chip(`Poll fallback · ${fb.status ?? '—'}`, fbOk ? 'ok' : 'mute', `Retrieve Payment → status: ${fb.status}, paid: ${fb.paid}. Pull-based — verified webhooks remain the canonical signal.`) : ''}</div>
    ${w.configured === false ? '<div class="wh-note">Webhook receiver not configured — add Vercel KV + register <code>/api/webhook</code>.</div>' : ''}
    ${w.note ? `<div class="wh-note">${esc(w.note)}</div>` : ''}`;
  }).join('');
}

/** The webhooks part of a call or an async event (also repainted alone).
    Before the call is sent, the same rows name what it expects. */
function webhooksInner(ev, att) {
  const { slots } = slotsOf(ev);
  if (!slots.length) return `<div class="seq-hint">This call fires no webhook of its own${ev.exp?.async ? ' — see the async event below' : ''}.</div>`;
  return slots.map((s, i) => slotHTML(ev, s, i, att)).join('');
}

function partHTML(evId, part, label, inner, { open = true, id = '' } = {}) {
  const pid = `${evId}:${part}`;
  return `
    <details class="seq-part seq-part-${part}" data-part="${part}" data-pid="${esc(pid)}"${id ? ` id="${esc(id)}"` : ''} ${isOpen(pid, open) ? 'open' : ''}>
      <summary class="seq-part-head"><span class="seq-chev">▸</span><span class="seq-part-label">${esc(label)}</span></summary>
      <div class="seq-part-body">${inner}</div>
    </details>`;
}

function eventShellHTML(ev, n, att) {
  const isLast = ev === model.events[model.events.length - 1];
  if (ev.asyncOf) {
    return `
      <details class="seq-event async" id="${esc(ev.id)}" data-ev="${esc(ev.id)}" ${isOpen(ev.id, false) ? 'open' : ''}>
        <summary class="seq-head">
          <div class="seq-l1"><span class="seq-chev">▸</span><span class="seq-n">${n}</span><span class="seq-title">${esc(ev.def.title)}</span>${chip('Async', 'info')}</div>
          <div class="seq-l2"><span class="seq-route">${esc(ev.def.trigger)}</span></div>
          <div class="seq-lines" data-chips="${esc(ev.id)}">${linesHTML(ev, att)}</div>
        </summary>
        <div class="seq-body"><div class="seq-col">${partHTML(ev.id, 'webhooks', 'Webhooks', `<div class="seq-whlist" data-whfor="${esc(ev.id)}">${webhooksInner(ev, att)}</div>`)}</div></div>
      </details>`;
  }
  const c = ev.req || ev.res;
  const title = CALLS[ev.known]?.title || (ev.call === 'loose' ? looseTitle(c.method, ev.path) : '');
  const verb = String(c.method).trim();
  const answered = ev.res && ev.res !== ev.req;
  const l2 = ev.sim
    ? `<span class="req-path">${c.path}</span><span class="seq-l2-end">${chip('Simulated', 'wait')}</span>`
    : `<span class="method-pill ${esc(verb.toLowerCase())}">${esc(verb.toUpperCase())}</span><span class="req-path">${c.path}</span><span class="seq-l2-end" data-http>${answered ? '' : chip('Prepared', 'mute')}</span>`;
  return `
    <details class="seq-event${ev.sim ? ' sim' : ''}" id="${esc(ev.id)}" data-ev="${esc(ev.id)}" ${isOpen(ev.id, isLast || model.events.length <= 2) ? 'open' : ''}>
      <summary class="seq-head">
        <div class="seq-l1"><span class="seq-chev">▸</span><span class="seq-n">${n}</span><span class="seq-title">${esc(title.replace(/\s*\(.*\)$/, '') || ev.path)}</span></div>
        <div class="seq-l2">${l2}</div>
        <div class="seq-lines" data-chips="${esc(ev.id)}">${linesHTML(ev, att)}</div>
      </summary>
      <div class="seq-body" data-body="${esc(ev.id)}"></div>
    </details>`;
}

/* Build an event's body with DOM nodes (the flows' parsed card content):
   Headers → API request → API response → Webhooks, one under the other.
   The parts are there before the call is sent too. */
function fillEventBody(host, ev, att) {
  if (ev.asyncOf || !host) return;
  const col = document.createElement('div');
  col.className = 'seq-col';

  const addPart = (part, label, nodes, opts = {}) => {
    const t = document.createElement('template');
    t.innerHTML = partHTML(ev.id, part, label, '', opts).trim();
    const el = t.content.firstElementChild;
    const body = el.querySelector('.seq-part-body');
    nodes.forEach((x) => body.appendChild(x));
    col.appendChild(el);
    return el;
  };

  if (ev.req) {
    const holder = document.createElement('div');
    [...ev.req.body, ...ev.req.extra].forEach((x) => holder.appendChild(x));
    const headers = holder.querySelector('.req-headers');
    if (headers && !ev.sim) {
      // headersHTML's own "Headers" label goes too — the part is labelled.
      const label = headers.previousElementSibling;
      if (label?.matches('p.eng-label') && /^headers$/i.test(label.textContent.trim())) label.remove();
      headers.remove();
      addPart('headers', 'Headers', [headers], { open: false });
    }
    // Once Rapyd answered, the request folds by default — the response and its
    // webhooks lead; the SE can still open it (the choice then sticks).
    addPart('request', ev.sim ? 'Simulated exchange' : 'API request', [...holder.childNodes], { open: ev.sim || !ev.scenario });
  }
  if (ev.res && ev.res !== ev.req) {
    const part = addPart('response', 'API response', [...ev.res.body, ...ev.res.extra], {
      id: ev.res.id && ev.res.id !== ev.id ? ev.res.id : '',
    });
    // The HTTP pill moves up to layer 2 of the head.
    const pills = part.querySelector('.seq-part-body > .eng-pillrow');
    const http = pills?.querySelector('.wh-pill');
    const slot = host.closest('.seq-event')?.querySelector('[data-http]');
    if (http && slot) slot.replaceChildren(http);
    if (pills && !pills.querySelector('.wh-pill')) pills.remove();
  } else if (ev.req && !ev.sim) {
    const t = document.createElement('template');
    t.innerHTML = '<div class="seq-hint">Not sent yet.</div>';
    addPart('response', 'API response', [t.content.firstElementChild], { open: false });
  }
  if (!ev.sim) {
    const loose = ev.call === 'loose' && model.loose && !ev.variant;
    const el = addPart('webhooks', 'Webhooks', [], {});
    el.querySelector('.seq-part-body').innerHTML = `<div class="seq-whlist" data-whfor="${esc(ev.id)}">${loose ? '' : webhooksInner(ev, att)}</div>`;
    if (ev.call === 'loose' && model.loose) el.querySelector('.seq-whlist').insertAdjacentHTML('beforeend', model.loose);
  }
  host.appendChild(col);
}

function otherHTML(att) {
  if (!att.other.length) return '';
  return `
    <details class="seq-event other" id="seq-other" ${isOpen('seq-other', true) ? 'open' : ''}>
      <summary class="seq-head">
        <div class="seq-l1"><span class="seq-chev">▸</span><span class="seq-title">Other events</span>${chip(`${att.other.length} Webhooks`, 'mute')}</div>
        <div class="seq-l2">About this run, but no expectation claimed them — candidates to propose.</div>
      </summary>
      <div class="seq-body"><div class="seq-whlist">${att.other.map((w) => whRowHTML({ sid: `other:${keyOf(w)}`, w, type: w.type, note: noteFor(w.type) })).join('')}</div></div>
    </details>`;
}

const EMPTY = `<div class="eng-empty"><div class="ee-ico">◇</div><div class="ee-text">Each call appears here as one event — its headers, the request, Rapyd’s response and the webhooks it fires.</div></div>`;

function attributeNow() {
  return attribute(model.groups, [...store.values()]);
}

function paint() {
  const el = $panel();
  if (!el) return;
  model = buildModel();
  if (!model.events.length && !model.pre.length) {
    el.innerHTML = `<div class="seq-watch" data-watch>${watchHTML()}</div>${EMPTY}`;
    return;
  }
  const att = attributeNow();
  let n = 0;
  el.innerHTML = `
    <div class="seq-watch" data-watch>${watchHTML()}</div>
    <div class="seq-pre"></div>
    ${model.events.map((ev) => eventShellHTML(ev, ++n, att)).join('')}
    <div data-other>${otherHTML(att)}</div>`;
  const pre = el.querySelector('.seq-pre');
  model.pre.forEach((x) => pre.appendChild(x));
  if (!model.pre.length) pre.remove();
  for (const ev of model.events) fillEventBody(el.querySelector(`[data-body="${CSS.escape(ev.id)}"]`), ev, att);
}

/** Webhooks / watch status only — the parsed request and response stay as
    they are (a JSON highlight, an open sub-card, the SE's scroll). */
function paintWebhooks() {
  const el = $panel();
  if (!el || !model) { paint(); return; }
  const att = attributeNow();
  const watch = el.querySelector('[data-watch]');
  if (watch) watch.innerHTML = watchHTML();
  for (const ev of model.events) {
    const list = el.querySelector(`[data-whfor="${CSS.escape(ev.id)}"]`);
    if (list && !(ev.call === 'loose' && !ev.variant)) list.innerHTML = webhooksInner(ev, att);
    const lines = el.querySelector(`[data-chips="${CSS.escape(ev.id)}"]`);
    if (lines) lines.innerHTML = linesHTML(ev, att);
  }
  const other = el.querySelector('[data-other]');
  if (other) other.innerHTML = otherHTML(att);
}

/* ── Interaction ───────────────────────────────────────────── */
/* <details> state is owned here (repaints rebuild them). */
function toggleSlot(head) {
  const slot = head.closest('.seq-slot');
  const next = !slot.classList.contains('open');
  openState.set(`slot:${slot.dataset.slot}`, next);
  slot.classList.toggle('open', next);
  head.setAttribute('aria-expanded', String(next));
}

/* A webhook pill in the head → open the event's Webhooks part at that row. */
function gotoSlot(sid) {
  const el = $panel();
  if (!el) return;
  const evId = sid.slice(0, sid.lastIndexOf('#'));
  const evEl = el.querySelector(`[data-ev="${CSS.escape(evId)}"]`);
  if (!evEl) return;
  openState.set(evId, true);
  evEl.open = true;
  const part = evEl.querySelector('.seq-part[data-part="webhooks"]');
  if (part) { openState.set(part.dataset.pid, true); part.open = true; }
  const slot = evEl.querySelector(`.seq-slot[data-slot="${CSS.escape(sid)}"]`);
  if (slot && !slot.classList.contains('open')) toggleSlot(slot.querySelector('.seq-slot-head'));
  (slot || part || evEl).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* A count pill folds its item pills (it sits inside the event's <summary>,
   so the event itself must not toggle). */
function toggleFold(btn) {
  const next = btn.getAttribute('aria-expanded') !== 'true';
  openState.set(btn.dataset.fold, next);
  btn.setAttribute('aria-expanded', String(next));
  const items = btn.nextElementSibling;
  if (items) items.hidden = !next;
}

document.addEventListener('click', (e) => {
  const copy = e.target.closest('#panel-sequence .seq-id[data-copy]');
  if (copy) {
    e.preventDefault();
    e.stopPropagation();
    navigator.clipboard?.writeText(copy.dataset.copy).then(() => {
      copy.classList.add('copied');
      setTimeout(() => copy.classList.remove('copied'), 1200);
    }, () => {});
    return;
  }
  const fold = e.target.closest('#panel-sequence .seq-count[data-fold]');
  if (fold) { e.preventDefault(); toggleFold(fold); return; }
  const go = e.target.closest('#panel-sequence .seq-item[data-goto]');
  if (go) { e.preventDefault(); gotoSlot(go.dataset.goto); return; }
  // Between the item pills: no accidental fold of the whole event.
  if (e.target.closest('#panel-sequence .seq-items')) { e.preventDefault(); return; }
  const slotHead = e.target.closest('#panel-sequence .seq-slot-head');
  if (slotHead) { toggleSlot(slotHead); return; }
  const pl = e.target.closest('#panel-sequence .seq-payload > summary');
  if (pl) {
    const d = pl.parentElement;
    // The native toggle runs after this handler — record its next state.
    if (d.open) whOpen.delete(d.dataset.pl); else whOpen.add(d.dataset.pl);
    return;
  }
  const head = e.target.closest('#panel-sequence .seq-head, #panel-sequence .seq-part-head');
  if (head) {
    e.preventDefault();
    const d = head.parentElement;
    const id = d.dataset.pid || d.id;
    const next = !d.open;
    openState.set(id, next);
    d.open = next;
    return;
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const slotHead = e.target.closest?.('#panel-sequence .seq-slot-head');
  if (slotHead && e.target === slotHead) { e.preventDefault(); toggleSlot(slotHead); return; }
  const go = e.target.closest?.('#panel-sequence .seq-item[data-goto]');
  if (go && e.target === go) { e.preventDefault(); gotoSlot(go.dataset.goto); }
});

/** Bring a part into view: 'request' | 'response' | 'webhooks' — on the
    newest event that has it. Replaces the old tab switches. */
export function reveal(part) {
  requestAnimationFrame(() => {
    const el = $panel();
    if (!el || !model) return;
    const has = (ev) => (part === 'request' ? ev.req : part === 'response' ? ev.res && ev.res !== ev.req : !ev.sim && (ev.variant || ev.asyncOf));
    const target = [...model.events].reverse().find(has);
    if (!target) return;
    const evEl = el.querySelector(`[data-ev="${CSS.escape(target.id)}"]`);
    if (!evEl) return;
    openState.set(target.id, true);
    evEl.open = true;
    const p = evEl.querySelector(`.seq-part[data-part="${part}"]`);
    if (p) { openState.set(p.dataset.pid, true); p.open = true; }
    (p || evEl).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}
window.addEventListener('paybridge:reveal', (e) => reveal(e.detail));
