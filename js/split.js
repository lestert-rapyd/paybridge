/* ─────────────────────────────────────────────────────────────
   The adjustable split between the client (left) and the engine room.

   --split-left on .split is the client's share of the width. Drag the
   handle, use the arrow keys on it, or the engine room's "Widen" button
   (two thirds to the engine room ↔ even). Double-click resets. The choice
   is remembered per browser — a convenience only, so storage may fail.
   ───────────────────────────────────────────────────────────── */

const KEY = 'pb.split';
const MIN = 30;
const MAX = 70;
const EVEN = 50;
const FOCUS = 34;

const split = document.querySelector('.split');
const handle = document.getElementById('split-handle');
const btn = document.getElementById('split-focus');

const clamp = (n) => Math.min(MAX, Math.max(MIN, n));
let current = EVEN;

function load() {
  try {
    const v = Number(localStorage.getItem(KEY));
    return v >= MIN && v <= MAX ? v : EVEN;
  } catch { return EVEN; }
}

function apply(pct, save = true) {
  current = clamp(pct);
  split.style.setProperty('--split-left', `${current}%`);
  handle.setAttribute('aria-valuenow', String(Math.round(current)));
  const widened = current < 42;
  if (btn) {
    btn.textContent = widened ? 'Even split' : 'Widen';
    btn.setAttribute('aria-pressed', String(widened));
  }
  if (save) { try { localStorage.setItem(KEY, String(Math.round(current * 10) / 10)); } catch { /* private mode */ } }
}

if (split && handle) {
  apply(load(), false);

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('is-resizing');
    const rect = split.getBoundingClientRect();
    const move = (ev) => apply(((ev.clientX - rect.left) / rect.width) * 100, false);
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      document.body.classList.remove('is-resizing');
      apply(current);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });

  handle.addEventListener('dblclick', () => apply(EVEN));

  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 10 : 2;
    const next = { ArrowLeft: current - step, ArrowRight: current + step, Home: MIN, End: MAX }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    apply(next);
  });

  btn?.addEventListener('click', () => apply(current < 42 ? EVEN : FOCUS));
}
