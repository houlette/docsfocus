'use strict';

// Guard against duplicate injection (manifest auto-inject + popup ensureContentScript
// can both fire, and extension reloads leave orphaned scripts alive in existing tabs).
// The throw stops execution immediately; the flag prevents re-entry.
if (window.__dfLoaded) throw new Error('[DocsFocus] duplicate injection — skipping');
window.__dfLoaded = true;

console.log('[DocsFocus] content script loaded', new Date().toISOString());

// ── Extension-context guard ───────────────────────────────────────────────────

// chrome.runtime.id becomes undefined (or throws) when the extension is
// reloaded while this content script is still alive.
function isContextAlive() {
  try { return !!chrome.runtime?.id; } catch { return false; }
}

// Wrapper so callers never have to worry about a dead context.
function safeSendMessage(msg) {
  try { chrome.runtime.sendMessage(msg).catch(() => {}); } catch {}
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Google Docs menus respond to mousedown+mouseup, not click.
async function gdocsClick(el) {
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  await sleep(5);
  el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
}

// The true scroll container in Google Docs (confirmed via debugging).
// Its parent wrappers all have scrollHeight === clientHeight and don't scroll.
// Used by both focus-mode scroll-restore and typewriter scrolling.
function getEditorScrollEl() {
  return document.querySelector('.kix-appview-editor');
}

function isFullScreen() {
  const h = document.getElementById('docs-header');
  return h ? h.style.display === 'none' : false;
}

// Returns true when the document is in paginated (print-layout) mode.
function isPrintLayout() {
  const span = document.querySelector('[aria-label*="Show print layout"]');
  if (!span) return true; // assume paginated when element not found
  const item = span.closest('[role="menuitemcheckbox"]')
    || span.parentElement?.parentElement;
  return item?.getAttribute('aria-checked') === 'true';
}

async function setFullScreen(on) {
  if (isFullScreen() === on) return;
  const el = document.querySelector('[aria-label*="Full screen"]');
  if (!el) return;
  await gdocsClick(el);
  await sleep(300);
}

async function setPrintLayout(on) {
  if (isPrintLayout() === on) return;
  const span = document.querySelector('[aria-label*="Show print layout"]');
  if (!span) return;
  const item = span.closest('[role="menuitemcheckbox"]')
    || span.parentElement?.parentElement;
  if (!item) return;
  await gdocsClick(item);
  await sleep(600); // pageless switch is a heavier layout reflow
}

// Suppress the "Controls hidden. Press ESC to show controls." toast that
// Google Docs shows when entering full-screen.  MutationObserver fires
// immediately when the element appears — no polling needed.
function suppressControlsHiddenToast() {
  const obs = new MutationObserver(() => {
    const bar = document.querySelector('.jfk-butterBar');
    if (bar?.innerText?.startsWith('Controls hidden')) {
      bar.style.display = 'none';
      obs.disconnect();
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => obs.disconnect(), 3000); // safety timeout
}

// ── Focus Mode ────────────────────────────────────────────────────────────────

let focusActive      = false;
let savedFullScreen  = false;
let savedPrintLayout = true;

async function enableFocus() {
  const scrollEl  = getEditorScrollEl();
  const scrollTop = scrollEl?.scrollTop ?? 0;

  savedFullScreen  = isFullScreen();
  savedPrintLayout = isPrintLayout();

  await setFullScreen(true);
  suppressControlsHiddenToast();
  await setPrintLayout(false); // switch to pageless → no page breaks

  document.body.classList.add('df-focus');
  focusActive = true;

  await sleep(150);
  if (scrollEl) scrollEl.scrollTop = scrollTop;
}

async function disableFocus() {
  const scrollEl  = getEditorScrollEl();
  const scrollTop = scrollEl?.scrollTop ?? 0;

  document.body.classList.remove('df-focus');
  stopTimer();
  focusActive = false;

  await setFullScreen(savedFullScreen);
  await setPrintLayout(savedPrintLayout);

  await sleep(150);
  if (scrollEl) scrollEl.scrollTop = scrollTop;
}

async function toggleFocus() {
  if (focusActive) await disableFocus(); else await enableFocus();
  return focusActive;
}

// ── Timer ─────────────────────────────────────────────────────────────────────

let timerInterval    = null;
let timerSecondsLeft = 0;
let timerPaused      = false;
let timerEl          = null;
let timerDoneTimeout = null; // handle for the 5-s auto-remove after expiry

function fmt(s) {
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function timerTick() {
  if (!isContextAlive()) { clearInterval(timerInterval); timerInterval = null; return; }
  timerSecondsLeft--;
  refreshTimerDisplay();
  if (timerSecondsLeft <= 0) {
    clearInterval(timerInterval);
    timerInterval = null;
    onTimerDone();
  }
}

function startTimer(seconds) {
  stopTimer();
  timerSecondsLeft = seconds;
  timerPaused      = false;
  buildTimerEl();
  timerInterval = setInterval(timerTick, 1000);
}

function pauseTimer() {
  if (!timerInterval || timerPaused) return;
  clearInterval(timerInterval);
  timerInterval = null;
  timerPaused   = true;
  updatePauseBtn();
  safeSendMessage({ action: 'timerPaused' });
}

function resumeTimer() {
  if (!timerPaused) return;
  timerPaused   = false;
  timerInterval = setInterval(timerTick, 1000);
  updatePauseBtn();
  safeSendMessage({ action: 'timerResumed' });
}

function stopTimer() {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
  timerPaused = false;
  removeTimerEl();
  timerSecondsLeft = 0;
}

function buildTimerEl() {
  removeTimerEl();
  // Remove any element left over from a previous injection (same id).
  document.getElementById('df-timer-widget')?.remove();
  timerEl           = document.createElement('div');
  timerEl.id        = 'df-timer-widget';
  timerEl.className = 'df-timer';
  timerEl.innerHTML = `
    <span class="df-timer-time">${fmt(timerSecondsLeft)}</span>
    <button class="df-timer-pause" title="Pause timer">⏸</button>
    <button class="df-timer-stop"  title="Stop timer">✕</button>
  `;
  timerEl.querySelector('.df-timer-pause').addEventListener('click', () => {
    if (timerPaused) resumeTimer(); else pauseTimer();
  });
  timerEl.querySelector('.df-timer-stop').addEventListener('click', () => {
    stopTimer();
    safeSendMessage({ action: 'timerStopped' });
  });
  document.body.appendChild(timerEl);
}

function removeTimerEl() {
  // Always clear the auto-remove timeout so it can't fire on an already-removed element.
  if (timerDoneTimeout) { clearTimeout(timerDoneTimeout); timerDoneTimeout = null; }
  timerEl?.remove();
  timerEl = null;
}

function updatePauseBtn() {
  const btn = timerEl?.querySelector('.df-timer-pause');
  if (!btn) return;
  btn.textContent = timerPaused ? '▶' : '⏸';
  btn.title       = timerPaused ? 'Resume timer' : 'Pause timer';
  timerEl.classList.toggle('df-timer-paused', timerPaused);
}

function refreshTimerDisplay() {
  const el = timerEl?.querySelector('.df-timer-time');
  if (el) el.textContent = fmt(timerSecondsLeft);
}

function onTimerDone() {
  if (timerEl) {
    timerEl.classList.add('df-timer-done');
    timerEl.querySelector('.df-timer-time').textContent = 'Done!';
    timerDoneTimeout = setTimeout(removeTimerEl, 5000);
  }
  safeSendMessage({ action: 'timerExpired' });
}

// ── Power-up bar & daily stars ───────────────────────────────────────────────
// While the doc tab is visible the bar fills at 1 unit/second.  When the tab
// is hidden it drains symmetrically.  Each full bar (600 s = 10 min) earns
// the next tier of today's star: Silver → Gold → Platinum → Ruby → Sapphire
// → Diamond.  Tier never decreases during the day; resets at local midnight.
// Per-doc: each DOC_ID has its own bar and its own daily star.

const BAR_FULL_SECONDS    = 600;
const MAX_TIER            = 6;
const STAR_PREFIX         = 'df_star_';
const STAR_SAVE_MS        = 30_000;   // periodic save during steady-state
const STAR_MAX_DT         = 2;        // clamp per-tick delta (system sleep guard)
const STAR_RETENTION      = 60;       // days of history kept
const ACTIVITY_WINDOW_MS  = 60_000;   // user counts as active for 60 s after their last input

const TIERS = [
  { name: '—',        cls: 'df-star-tier-0' },
  { name: 'Silver',   cls: 'df-star-tier-1' },
  { name: 'Gold',     cls: 'df-star-tier-2' },
  { name: 'Platinum', cls: 'df-star-tier-3' },
  { name: 'Ruby',     cls: 'df-star-tier-4' },
  { name: 'Sapphire', cls: 'df-star-tier-5' },
  { name: 'Diamond',  cls: 'df-star-tier-6' },
];

let starState           = { tier: 0, barSeconds: 0, lastDate: '' };
let barEl               = null;
let barInterval         = null;
let lastTickAt          = 0;
let lastSavedAt         = 0;
let lastActivityAt      = 0;     // ms timestamp of most recent in-doc input
let lastCursorTransform = '';    // detect cursor movement / typing via polling

function starKey(date = localDateStr()) {
  return `${STAR_PREFIX}${DOC_ID}_${date}`;
}

async function loadStarState() {
  const today = localDateStr();
  try {
    const key    = starKey(today);
    const stored = await chrome.storage.local.get([key]);
    const rec    = stored[key];
    if (rec && typeof rec.tier === 'number') {
      starState = {
        tier:       Math.max(0, Math.min(MAX_TIER, rec.tier | 0)),
        barSeconds: Math.max(0, Math.min(BAR_FULL_SECONDS, +rec.barSeconds || 0)),
        lastDate:   today,
      };
    } else {
      starState = { tier: 0, barSeconds: 0, lastDate: today };
    }
  } catch {
    starState = { tier: 0, barSeconds: 0, lastDate: today };
  }
}

async function saveStarState(force = false) {
  if (!isContextAlive()) return;
  const now = Date.now();
  if (!force && now - lastSavedAt < STAR_SAVE_MS) return;
  lastSavedAt = now;
  try {
    await chrome.storage.local.set({
      [starKey(starState.lastDate)]: {
        tier:       starState.tier,
        barSeconds: Math.round(starState.barSeconds),
      },
    });
  } catch {}
}

// Prune star records older than STAR_RETENTION days.  Enumerates only the
// candidate keys for this doc to avoid scanning all of local storage.
async function cleanupStarStorage() {
  try {
    const candidates = [];
    for (let daysAgo = STAR_RETENTION + 1; daysAgo <= STAR_RETENTION + 90; daysAgo++) {
      const d = new Date();
      d.setDate(d.getDate() - daysAgo);
      candidates.push(starKey(d.toLocaleDateString('en-CA')));
    }
    const found    = await chrome.storage.local.get(candidates);
    const toRemove = Object.keys(found);
    if (toRemove.length) await chrome.storage.local.remove(toRemove);
  } catch {}
}

function buildBarEl() {
  removeBarEl();
  document.getElementById('df-power-bar')?.remove();
  barEl           = document.createElement('div');
  barEl.id        = 'df-power-bar';
  barEl.className = 'df-power-bar';
  barEl.setAttribute('aria-label', 'Focus progress');
  barEl.innerHTML = `
    <span class="df-power-bar-star">★</span>
    <span class="df-power-bar-label"></span>
    <div class="df-power-bar-track"><div class="df-power-bar-fill"></div></div>
    <span class="df-power-bar-time"></span>
  `;
  document.body.appendChild(barEl);
  updateBarUi();
}

function removeBarEl() {
  barEl?.remove();
  barEl = null;
}

function updateBarUi() {
  if (!barEl) return;
  const tier = starState.tier;
  // Apply the current tier's class (used both for star color and tier-6 hide).
  for (let i = 0; i <= MAX_TIER; i++) barEl.classList.remove(`df-star-tier-${i}`);
  barEl.classList.add(`df-star-tier-${tier}`);

  // Idle class dims the fill so the user understands why the bar is draining.
  const isActive = (Date.now() - lastActivityAt) < ACTIVITY_WINDOW_MS;
  barEl.classList.toggle('df-power-bar-idle', !isActive);

  const labelEl = barEl.querySelector('.df-power-bar-label');
  const fillEl  = barEl.querySelector('.df-power-bar-fill');
  const timeEl  = barEl.querySelector('.df-power-bar-time');
  const starEl  = barEl.querySelector('.df-power-bar-star');

  if (labelEl) labelEl.textContent = tier === 0 ? 'No star yet' : TIERS[tier].name;
  if (starEl) {
    starEl.textContent = tier === 0 ? '☆' : '★';
    starEl.title       = tier === 0 ? 'Earn a star' : TIERS[tier].name;
  }
  if (fillEl)  fillEl.style.width  = `${Math.round((starState.barSeconds / BAR_FULL_SECONDS) * 100)}%`;
  if (timeEl) {
    const left = Math.max(0, BAR_FULL_SECONDS - Math.round(starState.barSeconds));
    timeEl.textContent = tier >= MAX_TIER ? '' : fmt(left);
  }
}

function celebrateTierUp(newTier) {
  if (barEl) {
    barEl.classList.add('df-power-bar-celebrate');
    setTimeout(() => barEl?.classList.remove('df-power-bar-celebrate'), 900);
  }
  safeSendMessage({ action: 'starTierUp', tier: newTier, tierName: TIERS[newTier].name });
}

// ── Activity detection ────────────────────────────────────────────────────────
// We can't bind keydown directly to Docs's canvas editor (input is routed
// through a hidden iframe), but the kix-cursor's style.transform updates on
// every keystroke, cursor move, and selection change.  Polling it cheaply
// gives us a typing/navigation signal.  We also listen for scroll on the
// editor (reading) and mousedown on the editor (engagement).  Any of these
// stamps lastActivityAt; the bar fills only while the stamp is recent.

function markActivity() { lastActivityAt = Date.now(); }

function pollCursorForActivity() {
  const cursor = document.querySelector('.kix-cursor');
  if (!cursor) return;
  const pos = cursor.style.transform || cursor.style.top || '';
  if (pos && pos !== lastCursorTransform) {
    lastCursorTransform = pos;
    markActivity();
  }
}

function attachActivityListeners() {
  const scrollEl = getEditorScrollEl();
  scrollEl?.addEventListener('scroll',    markActivity, { passive: true });
  scrollEl?.addEventListener('mousedown', markActivity, { passive: true });
  // Keyboard input that bubbles to the top-level document (rare for Docs but
  // costs nothing to catch — handles forms, find bar, comment input, etc.).
  document.addEventListener('keydown',   markActivity, { passive: true });
}

function detachActivityListeners() {
  const scrollEl = getEditorScrollEl();
  scrollEl?.removeEventListener('scroll',    markActivity);
  scrollEl?.removeEventListener('mousedown', markActivity);
  document.removeEventListener('keydown',    markActivity);
}

function barTick() {
  if (!isContextAlive()) { clearInterval(barInterval); barInterval = null; return; }
  const now = Date.now();
  let dt    = (now - lastTickAt) / 1000;
  lastTickAt = now;
  if (!Number.isFinite(dt) || dt < 0) dt = 1;
  if (dt > STAR_MAX_DT) dt = STAR_MAX_DT; // system sleep guard

  // Day rollover: reset tier + bar when the local date changes.
  const today = localDateStr();
  if (today !== starState.lastDate) {
    starState = { tier: 0, barSeconds: 0, lastDate: today };
    saveStarState(true).catch(() => {});
  }

  // Pick up cursor-driven activity since the last tick.
  pollCursorForActivity();
  const isActive = (now - lastActivityAt) < ACTIVITY_WINDOW_MS;

  if (isActive && starState.tier < MAX_TIER) {
    starState.barSeconds = Math.min(BAR_FULL_SECONDS, starState.barSeconds + dt);
    if (starState.barSeconds >= BAR_FULL_SECONDS) {
      starState.tier++;
      starState.barSeconds = 0;
      celebrateTierUp(starState.tier);
      saveStarState(true).catch(() => {});
    }
  } else if (!isActive) {
    starState.barSeconds = Math.max(0, starState.barSeconds - dt);
  }

  updateBarUi();
  saveStarState(false).catch(() => {});
}

function startStarBar() {
  if (barInterval) return;
  lastTickAt          = Date.now();
  lastSavedAt         = Date.now();
  lastActivityAt      = Date.now(); // assume active on start; first 60 s grace
  lastCursorTransform = '';
  buildBarEl();
  attachActivityListeners();
  barInterval = setInterval(barTick, 1000);
}

function stopStarBar() {
  if (barInterval) { clearInterval(barInterval); barInterval = null; }
  detachActivityListeners();
  saveStarState(true).catch(() => {});
  removeBarEl();
}

// ── Per-doc enable state ──────────────────────────────────────────────────────
// DocsFocus is opt-in per document.  Until the user enables it for a given doc,
// the content script is inert: no intervals, no widget poking, no DOM changes.
// Settings (typewriter, fade) are stored per-doc, so each doc remembers its own
// configuration once enabled.

const DOC_ID  = (location.pathname.match(/\/d\/([^/]+)/) || [])[1] || 'doc';
const DOC_KEY = `df_doc_${DOC_ID}`;

let docEnabled = false;
let docPrefs   = { enabled: false, typewriterMode: false, fadeMode: false };

async function loadDocPrefs() {
  try {
    const { [DOC_KEY]: rec } = await chrome.storage.local.get([DOC_KEY]);
    if (rec) docPrefs = { enabled: false, typewriterMode: false, fadeMode: false, ...rec };
  } catch {}
  return docPrefs;
}

async function saveDocPrefs() {
  try { await chrome.storage.local.set({ [DOC_KEY]: docPrefs }); } catch {}
}

// ── Word Count Tracking ───────────────────────────────────────────────────────

function localDateStr() {
  // YYYY-MM-DD in the user's local timezone (avoids UTC midnight shifts).
  return new Date().toLocaleDateString('en-CA');
}

const wcState = { today: 0, available: false };
let wcTicking        = false;
let wcLastReading    = -1; // last widget value; -1 = no reading yet this session
let wcStabilityTicks = 0;  // ticks since entering no-baseline state
let wcCeiling        = 0;  // highest trusted reading this session — used to
                           // reject selection-state readings (see readWordCount)

function readWordCount() {
  // The widget element is always in the DOM but hidden (display:none) when
  // "Display while typing" is disabled.  Only read it when it's visible.
  const widget = document.querySelector('.kix-documentmetrics-widget');
  if (!widget || widget.style.display === 'none') return null;

  // Parse all "<n> words" fragments and take the maximum.  Some Docs builds
  // show "<selected> words selected, <total> words" (max wins); others show
  // ONLY the selected count when text is selected (max can't help).
  const text    = widget.textContent || '';
  const numbers = [...text.matchAll(/([\d,]+)\s+words?/gi)]
    .map(m => parseInt(m[1].replace(/,/g, ''), 10))
    .filter(n => Number.isFinite(n));
  if (!numbers.length) return null;
  const raw = Math.max(...numbers);

  // Reject readings dramatically lower than the session ceiling — almost
  // certainly a selection-state widget.  Threshold: 50 % of ceiling, only
  // applied once we've seen a reading > 1 000 words this session (so small
  // / new docs aren't affected).
  //
  // Trade-off: a legitimate large mid-session deletion (>50 % of doc) will
  // be rejected until the page is reloaded.  That's preferable to anchoring
  // a corrupt baseline at a selection count.
  if (wcCeiling > 1_000 && raw < wcCeiling * 0.5) return null;

  if (raw > wcCeiling) wcCeiling = raw;
  return raw;
}

async function tickWordCount() {
  if (wcTicking) return;
  if (!isContextAlive()) return;
  wcTicking = true;
  try {
    const current = readWordCount();
    if (current === null) {
      wcState.available = false;
      wcLastReading     = -1;
      wcStabilityTicks  = 0;
      return;
    }
    wcState.available = true;

    // Widget briefly reports 0 while loading — skip so we never anchor 0 as baseline.
    if (current === 0) { wcState.today = 0; wcLastReading = 0; return; }

    const key    = `wc_${DOC_ID}_${localDateStr()}`;
    const stored = await chrome.storage.local.get([key]);
    let rec      = stored[key];

    // Sanity-check the stored baseline against yesterday's record.
    // A legitimate baseline moves by at most a few thousand words day-to-day
    // (normal writing pace).  A drop of > 2 000 words from yesterday means the
    // widget reported a transient value (e.g. selected-word count) that got
    // anchored.  Discard and re-anchor from the current stable reading.
    if (rec) {
      const prevKey = `wc_${DOC_ID}_${yesterdayStr()}`;
      const prevStored = await chrome.storage.local.get([prevKey]);
      const prevRec    = prevStored[prevKey];
      const corrupted  =
        // Cross-day check: today's baseline is implausibly far below yesterday's.
        (prevRec && rec.baseline < prevRec.baseline - 2_000) ||
        // Absolute check (no prev record): baseline is less than 10 % of current
        // on a document large enough that a transient reading is the likely cause.
        (!prevRec && current > 10_000 && rec.baseline < current * 0.10);

      if (corrupted) {
        console.warn('[DocsFocus] discarding corrupted baseline', rec,
          prevRec ? `(yesterday: ${prevRec.baseline})` : '(no prev record)');
        await chrome.storage.local.remove(key);
        rec = null;
        wcLastReading    = current; // skip first-reading wait; anchor next tick
        wcStabilityTicks = 0;
      }
    }

    if (!rec) {
      // No baseline yet for today.
      //
      // Guard against partial DOM loads or transient widget states (e.g. a
      // brief "1 word selected" overlay): wait until two consecutive readings
      // agree within 150 words before anchoring.  No safety valve — a bad
      // anchor corrupts the day's count permanently, so it's better to wait
      // indefinitely for a stable read than to commit to garbage.

      if (wcLastReading < 0) {
        // First reading this session — record it and check next tick.
        wcLastReading    = current;
        wcStabilityTicks = 1;
        wcState.today    = 0;
        return;
      }

      wcStabilityTicks++;
      const jump = Math.abs(current - wcLastReading);
      wcLastReading = current;

      if (jump > 150) {
        // Reading is still moving — wait for it to settle.
        wcState.today = 0;
        return;
      }

      // Two consecutive stable reads — anchor today's baseline.  Stored once
      // and never mutated; wordsToday = max(0, current - baseline).
      rec = { baseline: current };
      wcStabilityTicks = 0;
      console.log('[DocsFocus] anchoring baseline', { current, key });
    }

    wcLastReading = current;
    await chrome.storage.local.set({ [key]: rec });
    // Use rec.baseline; ignore any stale lowWaterMark left in old records.
    wcState.today = Math.max(0, current - rec.baseline);
    checkDailyStreak().catch(() => {});
  } catch {
    wcState.available = false;
  } finally {
    wcTicking = false;
  }
}

// ── Auto-enable word count widget ─────────────────────────────────────────────
// Navigates Tools → Word count, checks "Display while typing", clicks OK.
// Google persists this preference per-user, so after the first run it's a no-op.
// This is a best-effort enhancement — readWordCount() falls back to DOM counting
// so word tracking works even if this never runs or fails silently.

function isWidgetVisible() {
  const w = document.querySelector('.kix-documentmetrics-widget');
  return !!(w && w.style.display !== 'none');
}

// Resolves once document.visibilityState === 'visible'.  Returns immediately
// if already visible.  Used to gate auto-enable attempts: keyboard events
// dispatched to a hidden tab are typically ignored by Docs (its
// texteventtarget iframe doesn't process input until the editor has focus).
function waitForVisible() {
  if (document.visibilityState === 'visible') return Promise.resolve();
  return new Promise(resolve => {
    const onChange = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', onChange);
      resolve();
    };
    document.addEventListener('visibilitychange', onChange);
  });
}

// Retry autoEnable with backoff until the widget is visible or we give up.
// Each attempt waits for the tab to be visible — background tabs throttle
// setTimeout AND swallow programmatic keyboard input, so a hidden tab burns
// retries on attempts that have no chance of working.
async function attemptAutoEnableWidget() {
  const delays = [3_000, 6_000, 12_000, 24_000];
  for (const delay of delays) {
    await sleep(delay);
    await waitForVisible();
    if (!docEnabled || !isContextAlive()) return;
    if (isWidgetVisible())                return; // already on, done

    try {
      await autoEnableWordCountWidget();
    } catch (e) {
      console.warn('[DocsFocus] autoEnable attempt failed:', e);
    }

    // Give Docs a beat to render the widget before checking, then bail if it worked.
    await sleep(500);
    if (isWidgetVisible()) return;
  }
  console.warn('[DocsFocus] gave up auto-enabling word-count widget after 4 attempts');
}

async function autoEnableWordCountWidget() {
  // The widget element is always in the DOM; check visibility to know if
  // "Display while typing" is actually enabled.
  const widget = document.querySelector('.kix-documentmetrics-widget');
  if (widget && widget.style.display !== 'none') return;

  // Open the word count dialog via keyboard shortcut (⌘+Shift+C / Ctrl+Shift+C).
  // Menu navigation via gdocsClick is unreliable for sub-items; the shortcut
  // dispatched to the texteventtarget iframe is the only approach confirmed to work.
  const iframe = document.querySelector('.docs-texteventtarget-iframe');
  const target = iframe?.contentDocument ?? document;
  const isMac  = navigator.platform.includes('Mac');
  const kbOpts = { key: 'c', code: 'KeyC', shiftKey: true, metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true, composed: true };
  target.dispatchEvent(new KeyboardEvent('keydown', kbOpts));
  target.dispatchEvent(new KeyboardEvent('keyup',   kbOpts));
  await sleep(800);

  // The word count dialog uses Material Design Wiz classes.
  // [role="dialog"] is avoided because the Find bar also carries that role.
  const dialog = document.querySelector('.javascriptMaterialdesignGm3WizDialog-dialog__surface');
  if (!dialog) return;

  // cb.click() on the native input toggles it; clicking the wrapper div does not.
  const cb = dialog.querySelector('input[type="checkbox"]');
  if (cb) {
    if (!cb.checked) { cb.click(); await sleep(150); }

    // okBtn.click() alone doesn't close the dialog — a full pointer event
    // sequence with real coordinates is required.
    const okBtn = dialog.querySelector('[data-mdc-dialog-action="ok"]');
    if (okBtn) {
      const r = okBtn.getBoundingClientRect();
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const evOpts = { bubbles: true, composed: true, clientX: cx, clientY: cy };
      okBtn.dispatchEvent(new MouseEvent('mousedown', evOpts));
      okBtn.dispatchEvent(new MouseEvent('mouseup',   evOpts));
      okBtn.dispatchEvent(new MouseEvent('click',     evOpts));
      await sleep(200);
    }
  } else {
    const cancelBtn = dialog.querySelector('[data-mdc-dialog-action="cancel"]');
    if (cancelBtn) cancelBtn.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }
}

async function cleanupWcStorage() {
  try {
    // Target specific keys for this doc rather than reading all of local storage.
    // Enumerate days 8–60 ago; fetch only those; remove the ones that exist.
    const candidates = [];
    for (let daysAgo = 8; daysAgo <= 60; daysAgo++) {
      const d = new Date();
      d.setDate(d.getDate() - daysAgo);
      candidates.push(`wc_${DOC_ID}_${d.toLocaleDateString('en-CA')}`);
    }
    const found    = await chrome.storage.local.get(candidates);
    const toRemove = Object.keys(found);
    if (toRemove.length) await chrome.storage.local.remove(toRemove);
  } catch {}
}

let _wcInterval = null;

// ── Typewriter Scrolling ──────────────────────────────────────────────────────

let typewriterEnabled    = false;
let typewriterIntervalId = null;
let typewriterLastTop    = -9999;

function getCursorDocumentY() {
  const cursor = document.querySelector('.kix-cursor');
  if (!cursor) return null;
  // Docs positions the cursor via transform: translate(Xpx, Ypx).
  const m = (cursor.style.transform || '').match(/translate\([^,]+,\s*([-\d.]+)px\)/);
  if (m) return parseFloat(m[1]);
  const y = parseFloat(cursor.style.top); // fallback for older Docs versions
  return isNaN(y) ? null : y;
}

function scrollToCursor() {
  const scrollEl = getEditorScrollEl();
  if (!scrollEl) return;

  const cursor = document.querySelector('.kix-cursor');
  if (!cursor) return;

  // getBoundingClientRect() gives true viewport position, but returns all-zeros
  // when the document doesn't have focus (e.g. user clicked DevTools).  Skip.
  const rect = cursor.getBoundingClientRect();
  if (rect.top === 0 && rect.left === 0 && rect.width === 0 && rect.height === 0) return;

  const containerTop = scrollEl.getBoundingClientRect().top;
  const target       = containerTop + scrollEl.clientHeight * 0.40;
  const delta        = rect.top - target;
  if (Math.abs(delta) < 5) return; // dead-zone to avoid micro-jitter

  scrollEl.scrollTop += delta;
}

function typewriterTick() {
  if (!typewriterEnabled || !isContextAlive()) {
    clearInterval(typewriterIntervalId);
    typewriterIntervalId = null;
    return;
  }
  const docY = getCursorDocumentY();
  if (docY === null) return;
  if (Math.abs(docY - typewriterLastTop) > 2) {
    typewriterLastTop = docY;
    scrollToCursor();
  }
}

function enableTypewriter() {
  typewriterEnabled = true;
  typewriterLastTop = -9999;
  if (!typewriterIntervalId) typewriterIntervalId = setInterval(typewriterTick, 100);
}

function disableTypewriter() {
  typewriterEnabled = false;
  if (typewriterIntervalId) { clearInterval(typewriterIntervalId); typewriterIntervalId = null; }
}

// ── Fade to Gray ──────────────────────────────────────────────────────────────

let fadeEnabled      = false;
let fadeTimer        = null;
let fadePollInterval = null;
let fadePollLastPos  = null; // last cursor transform string; detects typing Docs swallows

const FADE_DELAY_MS = 30_000;

function applyFade() {
  const el = document.querySelector('.kix-appview-editor');
  if (el) el.style.transition = 'opacity 3s ease';
  document.body.classList.add('df-faded');
}

function resetFadeTimer() {
  if (!fadeEnabled) return;
  if (document.body.classList.contains('df-faded')) {
    const el = document.querySelector('.kix-appview-editor');
    if (el) el.style.transition = 'opacity 0.4s ease';
    document.body.classList.remove('df-faded');
  }
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(applyFade, FADE_DELAY_MS);
}

// Throttled mousemove handler — at most once per 2 s.
let _fadeMoveStamp = 0;
function onFadeMouseMove() {
  const now = Date.now();
  if (now - _fadeMoveStamp < 2000) return;
  _fadeMoveStamp = now;
  resetFadeTimer();
}

function enableFade() {
  if (fadeEnabled) return; // guard against double-initialisation
  fadeEnabled = true;
  const cursor = document.querySelector('.kix-cursor');
  fadePollLastPos = cursor ? (cursor.style.transform || cursor.style.top || null) : null;

  document.addEventListener('keydown',   resetFadeTimer);
  document.addEventListener('mousedown', resetFadeTimer);
  document.addEventListener('mousemove', onFadeMouseMove);

  // Poll the cursor transform every second to catch keystrokes that Docs swallows.
  // Compare the full string so same-line typing (X-only changes) is detected.
  fadePollInterval = setInterval(() => {
    if (!fadeEnabled || !isContextAlive()) return;
    const cursor = document.querySelector('.kix-cursor');
    if (!cursor) return;
    const pos = cursor.style.transform || cursor.style.top || '';
    if (pos && pos !== fadePollLastPos) {
      fadePollLastPos = pos;
      resetFadeTimer();
    }
  }, 1000);
  resetFadeTimer();
}

function disableFade() {
  fadeEnabled = false;
  clearTimeout(fadeTimer);         fadeTimer        = null;
  clearInterval(fadePollInterval); fadePollInterval = null;
  document.removeEventListener('keydown',   resetFadeTimer);
  document.removeEventListener('mousedown', resetFadeTimer);
  document.removeEventListener('mousemove', onFadeMouseMove);
  const el = document.querySelector('.kix-appview-editor');
  if (el) el.style.transition = '';
  document.body.classList.remove('df-faded');
}

// ── Flow Streak (within-session) ──────────────────────────────────────────────
// Ticks once per minute.  Grows while the user is writing; resets after two
// consecutive idle minutes.

let flowStreakMinutes   = 0;
let flowStreakLastWords = -1; // -1 = not yet initialised (mirrors wcLastReading sentinel)
let flowStreakIdleTicks = 0;
let flowStreakInterval  = null;
let flowStreakEl        = null;

const FLOW_MILESTONES = new Set([5, 10, 20, 30]);

function buildFlowStreakEl() {
  // Reuse any element left over from a previous injection.
  const existing = document.getElementById('df-flow-streak-widget');
  if (existing) { flowStreakEl = existing; return; }
  flowStreakEl           = document.createElement('div');
  flowStreakEl.id        = 'df-flow-streak-widget';
  flowStreakEl.className = 'df-flow-streak';
  flowStreakEl.style.display = 'none';
  document.body.appendChild(flowStreakEl);
}

function updateFlowStreakEl() {
  if (!flowStreakEl) buildFlowStreakEl();
  flowStreakEl.textContent   = `🔥 ${flowStreakMinutes}m`;
  flowStreakEl.style.display = '';
}

function hideFlowStreakEl() {
  if (flowStreakEl) flowStreakEl.style.display = 'none';
}

function pulseFlowStreakEl() {
  if (!flowStreakEl) return;
  flowStreakEl.classList.remove('df-flow-streak-pulse');
  void flowStreakEl.offsetWidth; // force reflow to restart animation
  flowStreakEl.classList.add('df-flow-streak-pulse');
}

function flowStreakTick() {
  if (!isContextAlive()) { clearInterval(flowStreakInterval); flowStreakInterval = null; return; }
  if (!wcState.available) return;

  const current = wcState.today;

  if (flowStreakLastWords < 0) { // first tick — anchor baseline, don't count yet
    flowStreakLastWords = current;
    return;
  }

  if (current > flowStreakLastWords) {
    flowStreakIdleTicks = 0;
    flowStreakMinutes++;
    flowStreakLastWords = current;
    updateFlowStreakEl();
    if (FLOW_MILESTONES.has(flowStreakMinutes)) pulseFlowStreakEl();
  } else {
    flowStreakLastWords = current;
    flowStreakIdleTicks++;
    if (flowStreakIdleTicks >= 2) {
      flowStreakMinutes   = 0;
      flowStreakIdleTicks = 0;
      hideFlowStreakEl();
    }
  }
}

// ── Daily Streak (cross-session) ──────────────────────────────────────────────
// Counts consecutive calendar days on which the user hit their word goal.
// Stored in chrome.storage.local under 'df_streak'.

const STREAK_KEY    = 'df_streak';
let dailyStreakCount = 0;
let dailyStreakGoal  = 500; // kept in sync with chrome.storage.sync wordGoal

function yesterdayStr() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return d.toLocaleDateString('en-CA');
}

async function loadDailyStreak() {
  try {
    const { [STREAK_KEY]: data } = await chrome.storage.local.get([STREAK_KEY]);
    if (!data) { dailyStreakCount = 0; return; }
    const today     = localDateStr();
    const yesterday = yesterdayStr();
    // Streak is alive only if last completed today or yesterday.
    dailyStreakCount = (data.lastCompletedDate === today || data.lastCompletedDate === yesterday)
      ? (data.streak ?? 0)
      : 0;
  } catch {
    dailyStreakCount = 0;
  }
}

async function checkDailyStreak() {
  if (!wcState.available || wcState.today < dailyStreakGoal) return;
  if (!isContextAlive()) return;
  try {
    const today = localDateStr();
    const { [STREAK_KEY]: data } = await chrome.storage.local.get([STREAK_KEY]);

    if (data?.lastCompletedDate === today) return; // already counted today

    const newStreak = data?.lastCompletedDate === yesterdayStr()
      ? (data.streak ?? 0) + 1 // extending an existing streak
      : 1;                      // fresh start (or broken chain)

    await chrome.storage.local.set({
      [STREAK_KEY]: { streak: newStreak, lastCompletedDate: today },
    });
    dailyStreakCount = newStreak;
    safeSendMessage({ action: 'streakUpdated', dailyStreak: dailyStreakCount });
  } catch {}
}

// ── Restore persisted preferences ─────────────────────────────────────────────
// wordGoal is a personal goal, not a doc property — kept in sync storage globally.
// Typewriter and fade preferences are per-doc, restored in startDocFeatures().

chrome.storage.sync.get(['wordGoal']).then(({ wordGoal = 500 }) => {
  dailyStreakGoal = wordGoal;
}).catch(() => {});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.wordGoal != null) {
    dailyStreakGoal = changes.wordGoal.newValue ?? 500;
  }
});

// ── Activation / deactivation ─────────────────────────────────────────────────
// All side-effects on the doc live behind these two functions.  Until enabled
// for this doc, the content script does nothing visible.

async function startDocFeatures() {
  if (docEnabled) return;
  docEnabled        = true;
  docPrefs.enabled  = true;
  await saveDocPrefs();

  // Restore per-doc preferences
  if (docPrefs.typewriterMode) enableTypewriter();
  if (docPrefs.fadeMode)       enableFade();

  // Best-effort: enable the Docs word count widget so we can read it.
  // Retry with backoff because the editor may not be ready at 3 s on slow
  // loads, and the keyboard-shortcut dispatch sometimes fails before Docs has
  // wired up the texteventtarget iframe.  Stop as soon as the widget is visible.
  attemptAutoEnableWidget().catch(() => {});

  // Word count tracking
  cleanupWcStorage().catch(() => {});
  tickWordCount().catch(() => {});
  if (!_wcInterval) {
    _wcInterval = setInterval(() => {
      if (!isContextAlive()) { clearInterval(_wcInterval); _wcInterval = null; return; }
      tickWordCount().catch(() => {});
    }, 5000);
  }

  // Flow streak (within-session)
  buildFlowStreakEl();
  if (!flowStreakInterval) flowStreakInterval = setInterval(flowStreakTick, 60_000);

  // Daily streak (cross-session) — load count for popup display
  loadDailyStreak().catch(() => {});

  // Power-up bar & daily stars
  cleanupStarStorage().catch(() => {});
  await loadStarState();
  startStarBar();
}

async function stopDocFeatures() {
  if (!docEnabled) return;
  docEnabled       = false;
  docPrefs.enabled = false;
  await saveDocPrefs();

  // Tear down all visible features and DOM additions
  if (focusActive) await disableFocus();
  stopTimer();
  disableTypewriter();
  disableFade();

  if (_wcInterval)        { clearInterval(_wcInterval);        _wcInterval        = null; }
  if (flowStreakInterval) { clearInterval(flowStreakInterval); flowStreakInterval = null; }

  flowStreakMinutes   = 0;
  flowStreakLastWords = -1;
  flowStreakIdleTicks = 0;
  hideFlowStreakEl();
  flowStreakEl?.remove();
  flowStreakEl = null;

  wcState.available = false;
  wcState.today     = 0;
  wcLastReading     = -1;
  wcStabilityTicks  = 0;
  wcCeiling         = 0;

  stopStarBar();
  starState = { tier: 0, barSeconds: 0, lastDate: '' };
}

// Activate on load if this doc has been enabled previously.
loadDocPrefs().then(prefs => {
  if (prefs.enabled) startDocFeatures().catch(() => {});
}).catch(() => {});

// ── Message listener ──────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (!isContextAlive()) return;
    switch (msg.action) {
      case 'getState':
        sendResponse({
          enabledForDoc:     docEnabled,
          active:            focusActive,
          timerRunning:      !!timerInterval || timerPaused,
          timerSecondsLeft,
          timerPaused,
          wordsToday:        wcState.today,
          wcAvailable:       wcState.available,
          typewriterEnabled,
          fadeEnabled,
          flowStreakMinutes,
          dailyStreak:       dailyStreakCount,
          docId:             DOC_ID,
          starTier:          starState.tier,
          starBarSeconds:    Math.round(starState.barSeconds),
        });
        break;
      case 'enableForDoc':
        await startDocFeatures();
        sendResponse({ ok: true, enabledForDoc: true });
        break;
      case 'disableForDoc':
        await stopDocFeatures();
        sendResponse({ ok: true, enabledForDoc: false });
        break;
      case 'toggle':
        if (!docEnabled) { sendResponse({ active: false, notEnabled: true }); break; }
        await toggleFocus();
        sendResponse({ active: focusActive });
        break;
      case 'startTimer':
        if (!docEnabled) { sendResponse({ ok: false }); break; }
        startTimer(msg.seconds);
        sendResponse({ ok: true });
        break;
      case 'stopTimer':
        stopTimer();
        sendResponse({ ok: true });
        break;
      case 'pauseTimer':
        pauseTimer();
        sendResponse({ ok: true });
        break;
      case 'resumeTimer':
        resumeTimer();
        sendResponse({ ok: true });
        break;
      case 'setTypewriter':
        if (!docEnabled) { sendResponse({ ok: false }); break; }
        if (msg.enabled) enableTypewriter(); else disableTypewriter();
        docPrefs.typewriterMode = !!msg.enabled;
        await saveDocPrefs();
        sendResponse({ ok: true });
        break;
      case 'setFade':
        if (!docEnabled) { sendResponse({ ok: false }); break; }
        if (msg.enabled) enableFade(); else disableFade();
        docPrefs.fadeMode = !!msg.enabled;
        await saveDocPrefs();
        sendResponse({ ok: true });
        break;
      case 'refreshWordCount':
        if (docEnabled) await tickWordCount();
        sendResponse({
          enabledForDoc:    docEnabled,
          wordsToday:       wcState.today,
          wcAvailable:      wcState.available,
          flowStreakMinutes,
          dailyStreak:      dailyStreakCount,
        });
        break;
      default:
        sendResponse({});
    }
  })().catch(() => {});
  return true; // keep message channel open for async response
});
