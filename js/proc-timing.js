/* ─────────────────────────────────────────────────────────────
   Processing-screen timing (Agreed 3 Dec, obsProc / U04-Summary).

   · A processing screen stays up for at least MIN_PROC_MS: a terminal
     screen (success, decline, card saved) that is ready sooner waits for
     the rest of the 800 ms, so a fast answer doesn't flash past.
   · After SLOW_PROC_MS on the same processing screen, its subtitle says
     "taking a little longer than usual" (onSlow).
   · The 3DS frame is never held: it paints at once (left() just stops the
     slow timer). Every timer is cleared on a flow reset (steps.js
     resetSteps, which app.js's reset runs through).

   No DOM and no imports: the clock is injectable, so tests/unit.js runs
   it on a fake clock. screens.js and site/add-card.js share the one
   `proc` instance below — only one processing screen is ever on screen.
   ───────────────────────────────────────────────────────────── */

export const MIN_PROC_MS = 800;
export const SLOW_PROC_MS = 20000;

export function procTimers({
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let shownAt = null; // when the current processing screen painted (null = none up)
  let slowTimer = null;
  let holdTimer = null;
  let holdUntil = 0;
  let slow = false;   // the slow line is showing — a repaint keeps it
  const stopSlow = () => { if (slowTimer !== null) clearTimer(slowTimer); slowTimer = null; };
  const stopHold = () => { if (holdTimer !== null) clearTimer(holdTimer); holdTimer = null; holdUntil = 0; };

  return {
    /** A processing screen just painted: restart its clock and its 20 s timer.
        A terminal paint already queued is left alone — it still wins. */
    shown(onSlow) {
      stopSlow();
      slow = false;
      shownAt = now();
      if (onSlow) {
        slowTimer = setTimer(() => {
          slowTimer = null;
          slow = true;
          onSlow();
        }, SLOW_PROC_MS);
      }
    },
    /** The processing screen gave way to a non-terminal page (the 3DS frame):
        nothing to hold, no slow line. */
    left() { stopSlow(); slow = false; shownAt = null; },
    /** Paint a terminal screen no earlier than MIN_PROC_MS after the processing
        screen appeared. Returns the delay used (0 = painted now). A second
        paint while one is queued replaces it and keeps the same moment. */
    paint(fn) {
      const until = holdTimer !== null ? holdUntil : (shownAt !== null ? shownAt + MIN_PROC_MS : -Infinity);
      stopHold();
      stopSlow();
      slow = false;
      shownAt = null;
      const wait = until - now();
      if (wait <= 0) { fn(); return 0; }
      holdUntil = until;
      holdTimer = setTimer(() => { holdTimer = null; holdUntil = 0; fn(); }, wait);
      return wait;
    },
    /** Flow reset: drop every timer, so a stale one can't rewrite a new page. */
    clear() { stopHold(); stopSlow(); slow = false; shownAt = null; },
    get slow() { return slow; },
    get pending() { return holdTimer !== null || slowTimer !== null; },
  };
}

/** The app's one instance (real clock). */
export const proc = procTimers();
