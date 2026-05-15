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

let timerInterval     = null;
let timerSecondsLeft  = 0;
let timerInitialSecs  = 0;    // what the timer was started with (for tree growth)
let timerPaused       = false;
let timerEl           = null;
let timerDoneTimeout  = null; // handle for the 5-s auto-remove after expiry

function fmt(s) {
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function timerTick() {
  if (!isContextAlive()) { clearInterval(timerInterval); timerInterval = null; return; }
  timerSecondsLeft--;
  refreshTimerDisplay();
  updateTreeGrowth(currentGrowth());
  if (timerSecondsLeft <= 0) {
    clearInterval(timerInterval);
    timerInterval = null;
    onTimerDone();
  }
}

function startTimer(seconds) {
  stopTimer();
  timerInitialSecs = seconds;
  timerSecondsLeft = seconds;
  timerPaused      = false;
  buildTimerEl();
  buildTreeEl();
  treeState = TREE_STATE.GROWING;
  attachVisibilityListener();
  // If the tab is already hidden when the timer starts, the user is gone — start grace.
  if (document.visibilityState === 'hidden') enterAtRisk();
  timerInterval = setInterval(timerTick, 1000);
}

function pauseTimer() {
  if (!timerInterval || timerPaused) return;
  clearInterval(timerInterval);
  timerInterval = null;
  timerPaused   = true;
  // Pausing means intentional step-away — clear any grace timer and exit AT_RISK.
  if (treeState === TREE_STATE.AT_RISK) cancelAtRisk();
  updatePauseBtn();
  safeSendMessage({ action: 'timerPaused' });
}

function resumeTimer() {
  if (!timerPaused) return;
  timerPaused   = false;
  timerInterval = setInterval(timerTick, 1000);
  // Re-arm grace if the tab is currently hidden.
  if (document.visibilityState === 'hidden' && treeState === TREE_STATE.GROWING) {
    enterAtRisk();
  }
  updatePauseBtn();
  safeSendMessage({ action: 'timerResumed' });
}

function stopTimer() {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
  timerPaused = false;

  // If the tree wilted but the timer was never finished, record the wilt now.
  // Manual stop of a healthy tree, by contrast, does NOT count as wilted —
  // it's an intentional cancel, no entry written.
  if (treeState === TREE_STATE.WILTED) {
    appendForestEntry({
      outcome:     'wilted',
      growth:      currentGrowth(),
      durationMin: Math.max(1, Math.round(timerInitialSecs / 60)),
    }).catch(() => {});
  }

  if (graceTimeout) { clearTimeout(graceTimeout); graceTimeout = null; }
  detachVisibilityListener();
  removeTimerEl();
  removeTreeEl();
  treeState        = TREE_STATE.IDLE;
  timerSecondsLeft = 0;
  timerInitialSecs = 0;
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
  // If grace was running at the moment of expiry, the user almost made it —
  // cancel grace and award the win.  WILTED state is sticky and overrides this.
  if (graceTimeout && treeState !== TREE_STATE.WILTED) {
    clearTimeout(graceTimeout);
    graceTimeout = null;
    treeState    = TREE_STATE.GROWING;
    treeEl?.classList.remove('df-tree-at-risk');
  }

  const wilted = (treeState === TREE_STATE.WILTED);
  appendForestEntry({
    outcome:     wilted ? 'wilted' : 'grown',
    growth:      wilted ? currentGrowth() : 1.0,
    durationMin: Math.max(1, Math.round(timerInitialSecs / 60)),
  }).catch(() => {});

  if (timerEl) {
    timerEl.classList.add('df-timer-done');
    timerEl.querySelector('.df-timer-time').textContent = 'Done!';
  }
  if (treeEl && !wilted) {
    treeEl.classList.add('df-tree-grown');
    updateTreeGrowth(1.0);
  }

  // Transition to COMPLETE regardless of wilt — the entry has been written,
  // and stopTimer must not re-record if the user clicks Stop during the
  // 5 s cleanup window.  The wilted CSS class on treeEl preserves the visual.
  treeState        = TREE_STATE.COMPLETE;
  timerDoneTimeout = setTimeout(() => {
    removeTimerEl();
    removeTreeEl();
    detachVisibilityListener();
    treeState        = TREE_STATE.IDLE;
    timerInitialSecs = 0;
  }, 5000);

  safeSendMessage({ action: 'timerExpired' });
}

// ── Forest (tree visual + grace period + history) ────────────────────────────
// A tree grows alongside the timer.  Leaving the tab kicks off a grace period;
// fail to return and the tree wilts.  Completed sessions accumulate as an
// honest grove (grown + wilted) in chrome.storage.local under df_forest.

const TREE_STATE = {
  IDLE:     'idle',
  GROWING:  'growing',
  AT_RISK:  'at_risk',
  WILTED:   'wilted',
  COMPLETE: 'complete',
};

const GRACE_MS    = 4_000;
const FOREST_KEY  = 'df_forest';
const FOREST_CAP  = 200;

let treeState    = TREE_STATE.IDLE;
let treeEl       = null;
let graceTimeout = null;

function currentGrowth() {
  if (timerInitialSecs <= 0) return 0;
  const raw = (timerInitialSecs - timerSecondsLeft) / timerInitialSecs;
  return Math.max(0, Math.min(1, raw));
}

function buildTreeEl() {
  removeTreeEl();
  document.getElementById('df-tree-widget')?.remove();
  treeEl           = document.createElement('div');
  treeEl.id        = 'df-tree-widget';
  treeEl.className = 'df-tree-widget';
  treeEl.innerHTML = treeSvg();
  document.body.appendChild(treeEl);
  updateTreeGrowth(0);
}

function removeTreeEl() {
  treeEl?.remove();
  treeEl = null;
}

// Recursive fractal tree: each branch spawns two smaller branches at fixed
// asymmetric angles (slightly different left/right for natural-looking lean).
// Returns a flat list of { x1, y1, x2, y2, depth, length } branches.
const TREE_MAX_DEPTH    = 5;                  // 1 + 2 + 4 + 8 + 16 + 32 = 63 branches
const TREE_SPREAD_LEFT  = (Math.PI / 180) * 22;
const TREE_SPREAD_RIGHT = (Math.PI / 180) * 30;
const TREE_SHRINK       = 0.72;
const TREE_INITIAL_LEN  = 26;

function generateFractalBranches() {
  const branches = [];
  function recurse(x, y, angle, length, depth) {
    const x2 = x + Math.cos(angle) * length;
    const y2 = y + Math.sin(angle) * length;
    branches.push({ x1: x, y1: y, x2, y2, depth, length });
    if (depth >= TREE_MAX_DEPTH) return;
    recurse(x2, y2, angle - TREE_SPREAD_LEFT,  length * TREE_SHRINK, depth + 1);
    recurse(x2, y2, angle + TREE_SPREAD_RIGHT, length * TREE_SHRINK, depth + 1);
  }
  // Start at the base, pointing up (-π/2 in SVG y-flipped space).
  recurse(50, 122, -Math.PI / 2, TREE_INITIAL_LEN, 0);
  return branches;
}

// Inline SVG: ground + soil + all fractal branches + leaves at terminal tips.
// Each branch carries data-depth and data-len so updateTreeGrowth can animate
// stroke-dashoffset to reveal branches depth-by-depth.
function treeSvg() {
  const branches = generateFractalBranches();

  // Shallower depths drawn first → thicker trunk forms a node where thinner
  // branches sprout, instead of thin branches sitting awkwardly behind trunk.
  branches.sort((a, b) => a.depth - b.depth);

  const lines = branches.map(b => {
    const sw  = Math.max(0.4, 3.6 * Math.pow(0.72, b.depth)).toFixed(2);
    const len = b.length.toFixed(2);
    return `<line class="df-tree-branch" data-depth="${b.depth}" data-len="${len}" `
         + `x1="${b.x1.toFixed(1)}" y1="${b.y1.toFixed(1)}" `
         + `x2="${b.x2.toFixed(1)}" y2="${b.y2.toFixed(1)}" `
         + `stroke="#6b4a2b" stroke-width="${sw}" stroke-linecap="round" `
         + `stroke-dasharray="${len}" stroke-dashoffset="${len}"/>`;
  }).join('');

  const leaves = branches
    .filter(b => b.depth === TREE_MAX_DEPTH)
    .map(b => `<circle class="df-tree-leaf" cx="${b.x2.toFixed(1)}" cy="${b.y2.toFixed(1)}" r="3.2" fill="#5fa463"/>`)
    .join('');

  return `
    <svg class="df-tree-svg" viewBox="0 0 100 130" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <ellipse cx="50" cy="123" rx="38" ry="3" fill="#000" opacity="0.18"/>
      <path d="M 18 123 Q 50 114 82 123 Z" fill="#7a5a3d"/>
      <path d="M 24 122 L 27 117 L 30 122 Z" fill="#4a8a4f" opacity="0.85"/>
      <path d="M 70 122 L 73 117 L 76 122 Z" fill="#4a8a4f" opacity="0.85"/>
      ${lines}
      ${leaves}
    </svg>
  `;
}

function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }

// Each depth has its own reveal window within the 0..1 growth range.  At
// growth=0 nothing is drawn; at growth=1 the deepest branches and leaves are
// fully visible.  Per branch we animate stroke-dashoffset; per leaf we scale.
function updateTreeGrowth(growth) {
  if (!treeEl) return;
  const window = 1 / (TREE_MAX_DEPTH + 1);

  treeEl.querySelectorAll('.df-tree-branch').forEach(branch => {
    const depth  = +branch.dataset.depth;
    const length = parseFloat(branch.dataset.len);
    const local  = easeOutCubic(Math.max(0, Math.min(1, (growth - depth * window) / window)));
    branch.style.strokeDashoffset = (length * (1 - local)).toFixed(2);
  });

  // Leaves appear once their terminal branch is fully drawn.
  const leafStart = TREE_MAX_DEPTH * window;
  const leafLocal = Math.max(0, Math.min(1, (growth - leafStart) / window));
  treeEl.querySelectorAll('.df-tree-leaf').forEach(leaf => {
    leaf.style.transform = `scale(${leafLocal.toFixed(3)})`;
  });
}

// Visibility listener — uses document.visibilityState only.  Window blur/focus
// would fire when the popup or DevTools opens, which would falsely wilt trees.
function onVisibilityChange() {
  if (timerPaused) return;
  if (treeState !== TREE_STATE.GROWING && treeState !== TREE_STATE.AT_RISK) return;
  if (document.visibilityState === 'hidden') {
    if (treeState === TREE_STATE.GROWING) enterAtRisk();
  } else {
    if (treeState === TREE_STATE.AT_RISK) cancelAtRisk();
  }
}

function attachVisibilityListener() {
  document.addEventListener('visibilitychange', onVisibilityChange);
}
function detachVisibilityListener() {
  document.removeEventListener('visibilitychange', onVisibilityChange);
}

function enterAtRisk() {
  if (graceTimeout) clearTimeout(graceTimeout);
  treeState = TREE_STATE.AT_RISK;
  treeEl?.classList.add('df-tree-at-risk');
  graceTimeout = setTimeout(() => {
    graceTimeout = null;
    if (!isContextAlive()) return;
    if (treeState === TREE_STATE.AT_RISK) wiltTree();
  }, GRACE_MS);
}

function cancelAtRisk() {
  if (graceTimeout) { clearTimeout(graceTimeout); graceTimeout = null; }
  treeState = TREE_STATE.GROWING;
  treeEl?.classList.remove('df-tree-at-risk');
}

function wiltTree() {
  treeState = TREE_STATE.WILTED;
  treeEl?.classList.remove('df-tree-at-risk');
  treeEl?.classList.add('df-tree-wilted');
}

function getDocTitle() {
  return (document.title || 'Untitled').replace(/\s*-\s*Google Docs\s*$/, '').trim() || 'Untitled';
}

async function appendForestEntry({ outcome, growth, durationMin }) {
  if (!isContextAlive()) return;
  try {
    const stored = await chrome.storage.local.get([FOREST_KEY]);
    const arr    = Array.isArray(stored[FOREST_KEY]) ? stored[FOREST_KEY] : [];
    arr.push({
      ts:          Date.now(),
      date:        localDateStr(),
      durationMin,
      outcome,
      growth:      Math.round(growth * 100) / 100,
      docId:       DOC_ID,
      docTitle:    getDocTitle(),
    });
    while (arr.length > FOREST_CAP) arr.shift();
    await chrome.storage.local.set({ [FOREST_KEY]: arr });
    safeSendMessage({ action: 'forestUpdated' });
  } catch {}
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
          treeState,
          growth:            currentGrowth(),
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
