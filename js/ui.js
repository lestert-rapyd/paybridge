/* ─────────────────────────────────────────────────────────────
   Shared UI helpers: backend tab switching + header status pill,
   plus the ONE HTML-escaping helper every renderer imports.
   Kept separate so flow modules and the bootstrap can both use them
   without a circular import. No DOM access at module top level — the
   browser test harness imports this file directly.
   ───────────────────────────────────────────────────────────── */

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape a value for interpolation into HTML text AND quoted attribute
    values. Quotes are escaped too, so `data-x="${esc(v)}"` can't be broken
    out of — webhook payloads, customer names and Rapyd response fields all
    reach innerHTML through this. null/undefined render as ''. */
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);
}

/* The engine room has two tabs: Sequence (every call as one event —
   headers, request, response, webhooks) and Console. The flows still name
   the part they want in view ('request' | 'response' | 'webhooks'): that
   switches to Sequence and asks it to bring the part into view. */
export function setActiveTab(name) {
  const tab = name === 'console' ? 'console' : 'sequence';
  document.querySelectorAll('.rtab').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.rpanel').forEach(p =>
    p.classList.toggle('active', p.dataset.panel === tab));
  if (tab === 'sequence' && name !== 'sequence') {
    window.dispatchEvent(new CustomEvent('paybridge:reveal', { detail: name }));
  }
}

/** kind: idle | drafting | processing | ok | action | error.
    `text` is plain text (escaped) — every caller passes a literal label. */
export function setStatus(text, kind = 'idle') {
  const el = document.getElementById('status-ind');
  if (!el) return;
  el.className = `status-ind ${esc(kind)}`;
  el.innerHTML = `<span class="si-dot"></span><span class="si-text">${esc(text)}</span>`;
}

/* ── DS-F2 component helpers (css/main.css "DS-F2") ──────────────────────
   Markup builders escape every string; the DOM helpers touch only the
   element they're given. Tones outside the DS-F2 set fall back to neutral. */
const NTC_TONES = new Set(['bad', 'ok', 'info']);
const PILL_TONES = new Set(['ok', 'wait', 'bad', 'acc']);

/** A DS-F2 notice: <b>title</b> then one line. tone: bad | ok | info. */
export function noticeHTML(tone, title, body = '') {
  const t = NTC_TONES.has(tone) ? ` ${tone}` : '';
  const role = tone === 'bad' ? 'alert' : 'status';
  return `<div class="ntc${t}" role="${role}">${title ? `<b>${esc(title)}</b>` : ''}${esc(body)}</div>`;
}

/** A light PL1 pill. tone: ok | wait | bad | acc, anything else neutral. */
export function uiPillHTML(tone, text) {
  const t = PILL_TONES.has(tone) ? ` ${tone}` : '';
  return `<span class="ui-pill${t}">${esc(text)}</span>`;
}

/* Loading button: the label is swapped for spinner + label while the width
   stays fixed, so the layout never jumps. Calling it twice is harmless; off
   restores the original content, width and disabled state. */
const LOADING = new WeakMap();
export function setButtonLoading(btn, on, label = 'Processing…') {
  if (!btn) return;
  if (on) {
    if (LOADING.has(btn)) return;
    LOADING.set(btn, { html: btn.innerHTML, width: btn.style.width, disabled: btn.disabled });
    const w = btn.getBoundingClientRect().width;
    if (w > 0) btn.style.width = `${w}px`;
    btn.classList.add('is-loading');
    btn.setAttribute('aria-busy', 'true');
    btn.disabled = true;
    btn.innerHTML = `<span class="ui-spin" aria-hidden="true"></span>${esc(label)}`;
    return;
  }
  const prev = LOADING.get(btn);
  if (!prev) return;
  LOADING.delete(btn);
  btn.innerHTML = prev.html;
  btn.style.width = prev.width;
  btn.disabled = prev.disabled;
  btn.classList.remove('is-loading');
  btn.removeAttribute('aria-busy');
}

/** Field state on a .ui-field: '' (empty / rest) | 'valid' | 'error'.
    An error writes `message` (plain text) into a .ui-field-err line under
    the .ui-input, marks the control aria-invalid and links the line to it
    with aria-describedby (other describedby ids are kept); any other state
    removes the line and the link. */
let fieldErrSeq = 0;
function describedBy(control, id, on) {
  const ids = (control.getAttribute('aria-describedby') || '').split(/\s+/).filter(t => t && t !== id);
  if (on) ids.push(id);
  if (ids.length) control.setAttribute('aria-describedby', ids.join(' '));
  else control.removeAttribute('aria-describedby');
}
export function setFieldState(field, state, message = '') {
  const box = field?.querySelector('.ui-input');
  if (!box) return;
  const control = box.matches('input, select, textarea') ? box : box.querySelector('input, select, textarea');
  box.classList.toggle('is-valid', state === 'valid');
  box.classList.toggle('is-invalid', state === 'error');
  let err = field.querySelector('.ui-field-err');
  if (state === 'error') {
    if (!err) {
      err = document.createElement('div');
      err.className = 'ui-field-err';
      box.after(err);
    }
    if (!err.id) err.id = control?.id ? `${control.id}-err` : `ui-field-err-${++fieldErrSeq}`;
    err.textContent = message;
    if (control) {
      control.setAttribute('aria-invalid', 'true');
      describedBy(control, err.id, true);
    }
  } else {
    if (control && err?.id) describedBy(control, err.id, false);
    err?.remove();
    control?.removeAttribute('aria-invalid');
  }
}
