/* ─────────────────────────────────────────────────────────────
   Engine room · the Sequence view.

   One expandable card per EVENT (a Rapyd call, a simulated step, or an
   async step that follows one), each broken into its backend parts:

     Headers → API request → API response → Webhooks (sync)

   Its head is the design audit's A2 tile: one title row (what the call
   does, then method + endpoint on the right) and one table — Criteria
   (HTTP status · met/total) and Webhooks (received/expected), each a
   header row that folds its item rows. States follow board A3 (E1 drafted
   … E6 simulated, W1–W6 webhook rows). Codes live here; the status pill
   in the tab bar speaks plainly.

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
import { CALLS, STEPS, ASYNC, expectFor } from '../tags/registry.js';
import { SHOW_WEBHOOK_TRUST } from './wh-card.js';
import { renderJSONView } from '../json-view.js';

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
/** The pollers still report their watch; the R3 watch strip ("Listening
    for…", poll fallback) was dropped (board A3), so nothing is painted —
    a pending webhook shows as an amber row in its event instead. */
export function setWatch() {}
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
    skip: el.classList.contains('skip'),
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
/** The HTTP answer a response card's pill row carries ({ text, code }), or
    null. The text is the Tag Studio's label ('HTTP 200', 'No response'). */
function httpIn(nodes) {
  for (const n of nodes) {
    if (n.nodeType !== 1) continue;
    const pill = n.matches('.eng-pillrow') ? n.querySelector('.wh-pill') : n.querySelector('.eng-pillrow .wh-pill');
    if (!pill) continue;
    const text = pill.textContent.trim();
    const m = text.match(/\b([1-5]\d\d)\b/);
    return { text, code: m ? Number(m[1]) : pill.classList.contains('failure') ? 0 : null };
  }
  return null;
}
const inFlight = (nodes) => nodes.some((n) => n.nodeType === 1 && (n.matches('.eng-sending') || n.querySelector('.eng-sending')));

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
    const resNodes = e.res && e.res !== e.req && !e.req?.sim ? [...e.res.body, ...e.res.extra] : [];
    const http = hasResponse ? httpIn(resNodes) : null;
    const path = (e.req || e.res).path.replace(/&amp;/g, '&');
    // Loose markup (the back office) names no step — match its method + path
    // against the registry so it gets the call's title and expectations.
    const known = call === 'loose' ? callFor((e.req || e.res).method, path) : call;
    const variant = expectFor(known, path);
    const scenario = hasResponse ? scenarioOf(look, http?.code ?? null) : null;
    const exp = variant && scenario ? variant[scenario] || null : null;
    // A failure with no criteria of its own is judged against what success
    // needed — every one of them fails (board A3 E4: "HTTP 400 · 0/2").
    const critDefs = exp?.criteria?.length ? exp.criteria
      : scenario === 'failure' ? (variant?.success || variant?.action)?.criteria || [] : exp?.criteria || [];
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
      criteria: critDefs.map((c) => ({ ...c, pass: checkCriterion(c, look), actual: look(c.path) })),
      sim: !!(e.req?.sim || e.res?.sim),
      skip: !!(e.req?.skip || e.res?.skip),
      http, sending: !hasResponse && inFlight(resNodes),
    };
    events.push(event);
    if (!event.sim && !event.skip) groups.push({ id: event.id, ids, since, slots: exp?.sync || [] });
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
    ends stay. Not used on screen — ids show in full, on one line (board A4
    rule 4); kept for anything that needs a short form in plain text. */
export function midId(id, keep = 4) {
  const s = String(id ?? '');
  const us = s.indexOf('_');
  const head = us > 0 && us < 16 ? us + 1 : 0;
  if (s.length <= head + keep * 2 + 3) return s;
  return `${s.slice(0, head + keep)}…${s.slice(-keep)}`;
}
const ID_LIKE = /^[a-z][a-z0-9]{1,14}_[A-Za-z0-9_]{8,}$/;

/** A value cell's text: an id in full (a click copies it), else plain. */
function valText(v) {
  const s = fmt(v);
  return ID_LIKE.test(s) ? `<span class="seq-id" title="Click to copy" data-copy="${esc(s)}">${esc(s)}</span>` : esc(s);
}

function chip(text, tone, title = '') { return `<span class="seq-chip ${tone}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`; }

/* ── The tile's head (board A2): a title row, then one table ──
   R5.1 what the call does · R5.2 method + endpoint (coloured text) on the
   right; R5.3 Criteria and R5.4 Webhooks as header rows ("HTTP 200 · 2/2")
   that fold their item rows. Before the call is sent the rows show what
   success expects, in grey. Colour alone says the state. */

/** What a call expects before Rapyd answers — its success outcome. */
function expectedVariant(ev) {
  const v = ev.variant || {};
  return v.success || v.action || v.failure || null;
}
const wantText = (c) => (c.op === 'exists' ? 'exists'
  : c.op === 'in' ? c.value.join(' | ')
    : c.op === 'neq' ? `≠ ${fmt(c.value)}` : fmt(c.value));

/** HTTP status tone: green 2xx/3xx, red 4xx/5xx or none, grey before sending. */
export function httpTone(code) {
  if (code === undefined || code === null) return 'mute';
  return code >= 200 && code < 400 ? 'ok' : 'bad';
}

/** A group's count tone: grey before sending, red if any row failed, green
    when all are met, amber while any waits, else grey (nothing to wait on). */
export function countTone(rows, answered) {
  if (!answered || !rows.length) return 'mute';
  if (rows.some((r) => r.tone === 'bad')) return 'bad';
  if (rows.every((r) => r.tone === 'ok')) return 'ok';
  return rows.some((r) => r.tone === 'wait') ? 'wait' : 'mute';
}

/** R5.3a rows: { path, value, tone }. Answered: the value Rapyd returned,
    coloured met/failed. Before: what it must be, grey. */
export function criteriaRows(ev) {
  if (ev.scenario) {
    return (ev.criteria || []).map((c) => ({
      path: c.path, tone: c.pass ? 'ok' : 'bad', want: wantText(c),
      value: c.actual === undefined ? 'missing' : c.actual && typeof c.actual === 'object' ? 'present' : c.actual,
    }));
  }
  return (expectedVariant(ev)?.criteria || []).map((c) => ({ path: c.path, value: wantText(c), tone: 'mute' }));
}

/** The webhook slots an event shows, and whether it has been answered. */
function slotsOf(ev) {
  if (ev.asyncOf) return { slots: ev.def.sync || [], ids: ev.asyncOf.ids, rid: ev.asyncOf.rid, scenario: ev.asyncOf.scenario, answered: true };
  if (ev.scenario) return { slots: ev.exp?.sync || [], ids: ev.ids, rid: ev.rid, scenario: ev.scenario, answered: true };
  return { slots: expectedVariant(ev)?.sync || [], ids: ev.ids, rid: ev.rid, scenario: null, answered: false };
}
const slotTypes = (slot) => (slot.anyOf || [slot.type]).join(' | ');

/** R5.8b: a received webhook's link checks — { path, value, tone } each,
    the value being what the payload carried. */
export function linkRows(slot, w, ids) {
  return Object.entries(slot.links || {}).map(([path, kind]) => {
    const want = ids[kind];
    const got = getPath(w?.raw, path);
    if (!present(got)) return { path, value: 'not in this event', tone: 'mute' };
    return { path, value: got, tone: present(want) && want !== got ? 'bad' : 'ok' };
  });
}

/** R5.4a / R5.8a rows (W1–W5): { sid, slot, w, type, value, tone }.
    Received: its wh_ id, green (red if a link check failed). Not yet:
    'Pending' amber while the call waits on it, 'Expected' grey before
    sending — and after a failure, which waits on nothing. */
export function webhookRows(ev, claimed) {
  const { slots, ids, answered, scenario } = slotsOf(ev);
  return slots.map((slot, i) => {
    const sid = `${ev.id}#${i}`;
    const w = answered ? claimed.get(sid) || null : null;
    const bad = !!w && linkRows(slot, w, ids).some((r) => r.tone === 'bad');
    const tone = w ? (bad ? 'bad' : 'ok') : answered && scenario !== 'failure' ? 'wait' : 'mute';
    return { sid, slot, w, type: w?.type || slotTypes(slot), value: w ? w.event_id || 'Received' : tone === 'wait' ? 'Pending' : 'Expected', tone };
  });
}

/** One header row + its item rows, as a <tbody> that folds. */
function groupHTML(pid, label, right, rows, { open = true } = {}) {
  return `
    <tbody class="seq-grp" data-grp="${esc(pid)}" data-open="${open}">
      <tr class="seq-cth" data-fold="${esc(pid)}" role="button" tabindex="0" aria-expanded="${open}"><td><span class="seq-chev">▸</span>${esc(label)}</td><td class="n">${right}</td></tr>
      ${rows}
    </tbody>`;
}
const tone = (t, text) => `<span class="t-${t}">${esc(text)}</span>`;
const SEP = '<span class="sep">·</span>';
const countText = (rows) => (rows.length ? `${rows.filter((r) => r.tone === 'ok').length}/${rows.length}` : 'None');

function critRight(ev, rows) {
  const answered = !!ev.scenario;
  const http = answered ? tone(httpTone(ev.http?.code ?? (ev.scenario === 'failure' ? 0 : 200)), ev.http?.text || (ev.scenario === 'failure' ? 'Failed' : 'Answered'))
    : ev.sending ? tone('wait', 'Sending') : tone('mute', 'Not sent');
  return `${http}${SEP}${tone(countTone(rows, answered), countText(rows))}`;
}

/** The head table (R5.3 + R5.4); also repainted alone as webhooks land. */
function headTableHTML(ev, att) {
  if (ev.sim || ev.skip) return '';
  let html = '';
  let bad = false;
  if (!ev.asyncOf) {
    const rows = criteriaRows(ev);
    bad = rows.some((r) => r.tone === 'bad');
    const items = rows.map((r) => `<tr class="it"><td class="k">${esc(r.path)}</td><td class="t-${r.tone}"${r.want && r.tone === 'bad' ? ` title="Expected ${esc(r.want)}"` : ''}>${valText(r.value)}</td></tr>`).join('');
    html += groupHTML(`${ev.id}:crit`, 'Criteria', critRight(ev, rows), items, { open: isOpen(`${ev.id}:crit`, true) || bad });
  }
  const { answered } = slotsOf(ev);
  const whs = webhookRows(ev, att.claimed);
  const items = whs.map((r) => `<tr class="it go" data-goto="${esc(r.sid)}" role="button" tabindex="0"><td class="t-${r.tone}">${esc(r.type)}</td><td class="${r.w ? 'k' : `t-${r.tone}`}">${esc(r.value)}</td></tr>`).join('');
  html += groupHTML(`${ev.id}:whs`, 'Webhooks', tone(countTone(whs, answered), countText(whs)), items, { open: isOpen(`${ev.id}:whs`, true) });
  return html;
}
/* Whether a tile opens by itself: a criterion or a link check failed (E4, W5). */
function tileBad(ev, att) {
  if (ev.sim || ev.skip) return false;
  return (!ev.asyncOf && criteriaRows(ev).some((r) => r.tone === 'bad'))
    || webhookRows(ev, att.claimed).some((r) => r.tone === 'bad');
}

/* The trust chip for a webhook's signature (hidden while SHOW_WEBHOOK_TRUST is off). */
function trustChip(w) {
  if (!SHOW_WEBHOOK_TRUST) return '';
  if (w.source === 'retrieve') return chip('Retrieved', 'ok', 'Confirmed via Retrieve Payment');
  if (w.verified === 'verified') return chip('Verified', 'ok', `Rapyd signature verified${w.verified_env ? ` · ${w.verified_env}` : ''}`);
  if (w.verified === 'unverified' || w.verified === 'skipped') {
    return chip('Unverified', 'wait', `${w.verified === 'skipped' ? 'No Rapyd signature headers' : 'Rapyd signature did not match'} — shown, but confirmed via Retrieve Payment before it counts`);
  }
  return '';
}

/** R5.8a: one webhook row — type | wh_ id, coloured by state. A received
    one opens to R5.8b its criteria (Field path · Operator · Value) and
    R5.8c its payload; a failed link check opens it by itself. Pending and
    expected rows nest nothing (R5.8d). */
function whRowHTML({ sid, w, type, value, tone: t, links = [] }) {
  const k = w ? keyOf(w) : '';
  const open = !!w && isOpen(`slot:${sid}`, t === 'bad');
  const head = `<tr class="whr${w ? ' has' : ''}"${w ? ' role="button" tabindex="0"' : ''} aria-expanded="${open}"><td class="t-${t}"><span class="seq-chev">▸</span>${esc(type)}</td><td class="${w ? 'k' : `t-${t}`}">${esc(value)}${w ? trustChip(w) : ''}</td></tr>`;
  if (!w) return `<tbody class="seq-wh" data-slot="${esc(sid)}">${head}</tbody>`;
  const met = links.filter((r) => r.tone === 'ok').length;
  const crit = links.length ? `
    <table class="seq-ct seq-nest">
      <tr class="seq-cth"><td>Criteria</td><td colspan="2" class="n">${tone(countTone(links, true), `${met}/${links.length}`)}</td></tr>
      <tr class="hd"><td>Field path</td><td>Operator</td><td>Value</td></tr>
      ${links.map((r) => `<tr><td class="k">${esc(r.path)}</td><td class="o">equals</td><td class="t-${r.tone}">${valText(r.value)}</td></tr>`).join('')}
    </table>` : '';
  return `
    <tbody class="seq-wh${open ? ' open' : ''}" data-slot="${esc(sid)}">
      ${head}
      <tr class="whx"><td colspan="2"><div class="seq-nestwrap">${crit}
        <details class="seq-part seq-payload" data-pl="${esc(k)}" ${whOpen.has(k) ? 'open' : ''}><summary class="seq-part-head"><span class="seq-chev">▸</span><span class="seq-part-label">Payload</span></summary><div class="seq-part-body">${renderJSONView(w.raw || w)}</div></details>
      </div></td></tr>
    </tbody>`;
}

/** The webhooks section of a call or an async event (also repainted alone).
    Before the call is sent, the same rows name what it expects. */
function webhooksInner(ev, att) {
  const rows = webhookRows(ev, att.claimed);
  if (!rows.length) return `<div class="seq-hint">This call fires no webhook of its own${ev.exp?.async ? ' — see the async event below' : ''}.</div>`;
  const { ids } = slotsOf(ev);
  return `<table class="seq-ct seq-whs">${rows.map((r) => whRowHTML({ ...r, links: r.w ? linkRows(r.slot, r.w, ids) : [] })).join('')}</table>`;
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
  const open = isOpen(ev.id, isLast || model.events.length <= 2 || tileBad(ev, att));
  if (ev.asyncOf) {
    return `
      <details class="seq-event async" id="${esc(ev.id)}" data-ev="${esc(ev.id)}" ${open ? 'open' : ''}>
        <summary class="seq-head">
          <div class="seq-l1"><span class="seq-chev">▸</span><span class="seq-n">${n}</span><span class="seq-title" title="${esc(ev.def.trigger)}">${esc(ev.def.title)}</span><span class="seq-call">${chip('Async', 'info')}</span></div>
          <table class="seq-ct" data-chips="${esc(ev.id)}">${headTableHTML(ev, att)}</table>
        </summary>
        <div class="seq-body"><div class="seq-col">${partHTML(ev.id, 'webhooks', 'Webhooks', `<div class="seq-whlist" data-whfor="${esc(ev.id)}">${webhooksInner(ev, att)}</div>`)}</div></div>
      </details>`;
  }
  const c = ev.req || ev.res;
  const title = CALLS[ev.known]?.title || (ev.call === 'loose' ? looseTitle(c.method, ev.path) : '');
  const verb = String(c.method).trim();
  // R5.2 — E6 simulated: its route and "Simulated", no verb. Not called
  // (the merchant's 3DS failed, so Rapyd never was): faded, no verb.
  const call = ev.sim ? `<span class="seq-route">${c.path}</span>${chip('Simulated', 'wait')}`
    : ev.skip ? chip('Not called', 'mute', 'The merchant stopped before calling Rapyd')
      : `<span class="method-pill ${esc(verb.toLowerCase())}">${esc(verb.toUpperCase())}</span><span class="req-path">${c.path}</span>`;
  const table = headTableHTML(ev, att);
  return `
    <details class="seq-event${ev.sim ? ' sim' : ''}${ev.skip ? ' skip' : ''}" id="${esc(ev.id)}" data-ev="${esc(ev.id)}" ${open ? 'open' : ''}>
      <summary class="seq-head">
        <div class="seq-l1"><span class="seq-chev">▸</span><span class="seq-n">${n}</span><span class="seq-title">${esc(title.replace(/\s*\(.*\)$/, '') || ev.path)}</span><span class="seq-call">${call}</span></div>
        ${table ? `<table class="seq-ct" data-chips="${esc(ev.id)}">${table}</table>` : ''}
      </summary>
      <div class="seq-body" data-body="${esc(ev.id)}"></div>
    </details>`;
}

/* Build an event's body with DOM nodes (the flows' parsed card content):
   R5.5 Headers → R5.6 API request → R5.7 API response → R5.8 Webhooks,
   one under the other. The parts are there before the call is sent too. */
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
    // R5.6: the body in the JSON viewer, no label or hint above it.
    if (!ev.sim) {
      holder.querySelectorAll(':scope > .req-bodylabel').forEach((l) => {
        if (/^request body$/i.test(l.querySelector('.eng-label')?.textContent.trim() || '')) l.remove();
      });
    }
    // Once Rapyd answered, the request folds by default — the response and its
    // webhooks lead; the SE can still open it (the choice then sticks).
    addPart('request', ev.sim ? 'Simulated exchange' : 'API request', [...holder.childNodes], { open: ev.sim || !ev.scenario });
  }
  if (ev.res && ev.res !== ev.req) {
    const part = addPart('response', 'API response', [...ev.res.body, ...ev.res.extra], {
      id: ev.res.id && ev.res.id !== ev.id ? ev.res.id : '',
    });
    // R5.7: the HTTP status sits in the Criteria header now, the codes in
    // the criteria rows — no pill row and no foot note over the JSON.
    if (ev.scenario) part.querySelectorAll('.seq-part-body > .eng-pillrow, .seq-part-body > .beat-foot').forEach((x) => x.remove());
  } else if (ev.req && !ev.sim) {
    const t = document.createElement('template');
    t.innerHTML = '<div class="seq-hint">Not sent yet.</div>';
    addPart('response', 'API response', [t.content.firstElementChild], { open: false });
  }
  if (!ev.sim && !ev.skip) {
    const loose = ev.call === 'loose' && model.loose && !ev.variant;
    const el = addPart('webhooks', 'Webhooks', [], {});
    el.querySelector('.seq-part-body').innerHTML = `<div class="seq-whlist" data-whfor="${esc(ev.id)}">${loose ? '' : webhooksInner(ev, att)}</div>`;
    if (ev.call === 'loose' && model.loose) el.querySelector('.seq-whlist').insertAdjacentHTML('beforeend', model.loose);
  }
  host.appendChild(col);
}

/* W6: webhooks about this run that no expectation claimed. */
function otherHTML(att) {
  if (!att.other.length) return '';
  return `
    <details class="seq-event other" id="seq-other" ${isOpen('seq-other', true) ? 'open' : ''}>
      <summary class="seq-head">
        <div class="seq-l1"><span class="seq-chev">▸</span><span class="seq-title" title="About this run, but no expectation claimed them">Other events</span><span class="seq-call">${chip(`${att.other.length} Webhooks`, 'mute')}</span></div>
      </summary>
      <div class="seq-body"><div class="seq-whlist"><table class="seq-ct seq-whs other">${att.other.map((w) => whRowHTML({
        sid: `other:${keyOf(w)}`, w, type: w.type, value: w.event_id || 'Received', tone: 'unc',
      })).join('')}</table></div></div>
    </details>`;
}

/* R7 — the empty state. */
const EMPTY = `<div class="eng-empty"><div class="ee-ico">◇</div><div class="ee-text">Each call appears here as one event — its headers, the request, Rapyd’s response and the webhooks it fires.</div></div>`;

function attributeNow() {
  return attribute(model.groups, [...store.values()]);
}

/* Tiles start right under the tab bar — the R3 watch strip and R4 route
   line are gone (board A3). */
function paint() {
  const el = $panel();
  if (!el) return;
  model = buildModel();
  if (!model.events.length && !model.pre.length) {
    el.innerHTML = EMPTY;
    return;
  }
  const att = attributeNow();
  let n = 0;
  el.innerHTML = `
    <div class="seq-pre"></div>
    ${model.events.map((ev) => eventShellHTML(ev, ++n, att)).join('')}
    <div data-other>${otherHTML(att)}</div>`;
  const pre = el.querySelector('.seq-pre');
  model.pre.forEach((x) => pre.appendChild(x));
  if (!model.pre.length) pre.remove();
  for (const ev of model.events) fillEventBody(el.querySelector(`[data-body="${CSS.escape(ev.id)}"]`), ev, att);
}

/** Webhooks only — the parsed request and response stay as they are (a
    JSON highlight, an open sub-card, the SE's scroll). */
function paintWebhooks() {
  const el = $panel();
  if (!el || !model) { paint(); return; }
  const att = attributeNow();
  for (const ev of model.events) {
    const list = el.querySelector(`[data-whfor="${CSS.escape(ev.id)}"]`);
    if (list && !(ev.call === 'loose' && !ev.variant)) list.innerHTML = webhooksInner(ev, att);
    const table = el.querySelector(`[data-chips="${CSS.escape(ev.id)}"]`);
    if (table) table.innerHTML = headTableHTML(ev, att);
  }
  const other = el.querySelector('[data-other]');
  if (other) other.innerHTML = otherHTML(att);
}

/* ── Interaction ───────────────────────────────────────────── */
/* <details> state is owned here (repaints rebuild them). */
function toggleSlot(head) {
  const slot = head.closest('.seq-wh');
  if (!slot || !head.classList.contains('has')) return;
  const next = !slot.classList.contains('open');
  openState.set(`slot:${slot.dataset.slot}`, next);
  slot.classList.toggle('open', next);
  head.setAttribute('aria-expanded', String(next));
}

/* A webhook row in the head → open the event's Webhooks part at that row. */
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
  const slot = evEl.querySelector(`.seq-wh[data-slot="${CSS.escape(sid)}"]`);
  const head = slot?.querySelector('.whr');
  if (head && !slot.classList.contains('open')) toggleSlot(head);
  (slot || part || evEl).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* A header row folds its item rows (it sits inside the event's <summary>,
   so the event itself must not toggle). */
function toggleFold(row) {
  const grp = row.closest('.seq-grp');
  const next = grp.dataset.open !== 'true';
  openState.set(row.dataset.fold, next);
  grp.dataset.open = String(next);
  row.setAttribute('aria-expanded', String(next));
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
  const fold = e.target.closest('#panel-sequence .seq-cth[data-fold]');
  if (fold) {
    e.preventDefault();
    // A folded tile shows its groups closed — the first click opens it.
    const ev = fold.closest('.seq-event');
    if (ev && !ev.open) { openState.set(ev.dataset.ev, true); ev.open = true; return; }
    toggleFold(fold);
    return;
  }
  const go = e.target.closest('#panel-sequence .seq-grp tr[data-goto]');
  if (go) { e.preventDefault(); gotoSlot(go.dataset.goto); return; }
  // Elsewhere in the head table: no accidental fold of the whole event.
  if (e.target.closest('#panel-sequence .seq-head .seq-ct')) { e.preventDefault(); return; }
  const whr = e.target.closest('#panel-sequence .seq-wh > tr.whr');
  if (whr) { toggleSlot(whr); return; }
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
  const t = e.target;
  if (t.matches?.('#panel-sequence .seq-cth[data-fold]')) { e.preventDefault(); toggleFold(t); return; }
  if (t.matches?.('#panel-sequence .seq-grp tr[data-goto]')) { e.preventDefault(); gotoSlot(t.dataset.goto); return; }
  if (t.matches?.('#panel-sequence .seq-wh > tr.whr')) { e.preventDefault(); toggleSlot(t); }
});

/** Bring a part into view: 'request' | 'response' | 'webhooks' — on the
    newest event that has it. Replaces the old tab switches. */
export function reveal(part) {
  requestAnimationFrame(() => {
    const el = $panel();
    if (!el || !model) return;
    const has = (ev) => (part === 'request' ? ev.req : part === 'response' ? ev.res && ev.res !== ev.req : !ev.sim && !ev.skip && (ev.variant || ev.asyncOf));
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
