'use strict';

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmt(s) {
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ?? null;
}

function isDocsUrl(url) {
  return typeof url === 'string' && url.includes('docs.google.com/document');
}

/**
 * Try to talk to the content script.
 * The manifest auto-injects content.js on all Docs pages, so it should always
 * be present. If the first attempt fails (rare race at document_idle), we wait
 * briefly and retry once. If that also fails the tab needs a reload (e.g. the
 * extension was just installed on a pre-existing tab).
 */
async function ensureContentScript(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { action: 'getState' });
  } catch {
    // Brief race between manifest injection and popup open — wait and retry.
    await new Promise(r => setTimeout(r, 200));
    return await chrome.tabs.sendMessage(tabId, { action: 'getState' });
  }
}

// ── UI refs ───────────────────────────────────────────────────────────────────

const notDocsEl       = document.getElementById('not-docs');
const needsReload     = document.getElementById('needs-reload');
const notEnabledEl    = document.getElementById('not-enabled');
const enableBtn       = document.getElementById('enableBtn');
const disableLink     = document.getElementById('disableForDoc');
const mainEl          = document.getElementById('main');
const focusToggle     = document.getElementById('focusToggle');
const focusSub        = document.getElementById('focusSublabel');
const typewriterToggle = document.getElementById('typewriterToggle');
const typewriterSub   = document.getElementById('typewriterSublabel');
const fadeToggle      = document.getElementById('fadeToggle');
const fadeSub         = document.getElementById('fadeSublabel');
const timerSection    = document.getElementById('timerSection');
const timerDisplay    = document.getElementById('timerDisplay');
const timerPauseBtn   = document.getElementById('timerPauseBtn');
const timerBtn        = document.getElementById('timerBtn');
const openOptions     = document.getElementById('openOptions');
const footerEl        = document.querySelector('.footer');

// Word count refs
const wcCountEl  = document.getElementById('wcCount');
const wcGoalEl   = document.getElementById('wcGoal');
const wcBarFill  = document.getElementById('wcBarFill');
const wcStatusEl = document.getElementById('wcStatus');

// Streak refs
const flowStreakBadge  = document.getElementById('flowStreakBadge');
const dailyStreakBadge = document.getElementById('dailyStreakBadge');

// Forest refs
const forestToggleBtn = document.getElementById('forestToggleBtn');
const forestSummaryEl = document.getElementById('forestSummary');
const forestGroveEl   = document.getElementById('forestGrove');

function showOnly(el) {
  [notDocsEl, needsReload, notEnabledEl, mainEl].forEach(e => e.classList.add('hidden'));
  if (footerEl) footerEl.style.display = 'none';
  el.classList.remove('hidden');
  if (el === mainEl && footerEl) footerEl.style.display = '';
  // The "Disable for this doc" link only makes sense in the main view.
  if (disableLink) disableLink.classList.toggle('hidden', el !== mainEl);
}

// ── Word count state & render ─────────────────────────────────────────────────

let wordGoal               = 500;
let latestWordsToday       = 0;
let latestWcAvailable      = false;
let latestFlowStreak       = 0;
let latestDailyStreak      = 0;

function renderStreaks(flowMins, dailyCount) {
  latestFlowStreak  = flowMins;
  latestDailyStreak = dailyCount;

  if (flowMins > 0) {
    flowStreakBadge.textContent = `🔥 ${flowMins}m flow`;
    flowStreakBadge.classList.remove('hidden');
  } else {
    flowStreakBadge.classList.add('hidden');
  }

  if (dailyCount > 0) {
    dailyStreakBadge.textContent = `🗓 ${dailyCount}-day streak`;
    dailyStreakBadge.classList.remove('hidden');
  } else {
    dailyStreakBadge.classList.add('hidden');
  }
}

function renderWordCount(wordsToday, wcAvailable, flowMins = 0, dailyCount = 0) {
  latestWordsToday  = wordsToday;
  latestWcAvailable = wcAvailable;

  if (!wcAvailable) {
    wcCountEl.textContent   = '—';
    wcBarFill.style.width   = '0%';
    wcBarFill.classList.remove('reached');
    wcStatusEl.textContent  = 'Tools → Word count → Display while typing';
    wcStatusEl.className    = 'wc-status';
    renderStreaks(flowMins, dailyCount);
    return;
  }

  wcCountEl.textContent = wordsToday.toLocaleString();
  const pct = Math.min(100, Math.round((wordsToday / wordGoal) * 100));
  wcBarFill.style.width = `${pct}%`;

  if (wordsToday >= wordGoal) {
    wcBarFill.classList.add('reached');
    wcStatusEl.textContent = '✓ Goal reached!';
    wcStatusEl.className   = 'wc-status reached';
  } else {
    wcBarFill.classList.remove('reached');
    const remaining = wordGoal - wordsToday;
    wcStatusEl.textContent = `${remaining.toLocaleString()} to go`;
    wcStatusEl.className   = 'wc-status';
  }

  renderStreaks(flowMins, dailyCount);
}

// ── Local countdown mirror ────────────────────────────────────────────────────

let localInterval  = null;
let localSeconds   = 0;
let isTimerActive  = false;  // true while timer is running OR paused
let isTimerPaused  = false;

function startLocalCountdown(seconds) {
  stopLocalCountdown();
  localSeconds  = seconds;
  isTimerActive = true;
  isTimerPaused = false;
  updateTimerEl();
  localInterval = setInterval(() => {
    localSeconds = Math.max(0, localSeconds - 1);
    updateTimerEl();
    if (localSeconds === 0) stopLocalCountdown();
  }, 1000);
}

function pauseLocalCountdown() {
  if (localInterval) { clearInterval(localInterval); localInterval = null; }
  isTimerPaused = true;
}

function resumeLocalCountdown() {
  if (localInterval || !isTimerActive) return;
  isTimerPaused = false;
  localInterval = setInterval(() => {
    localSeconds = Math.max(0, localSeconds - 1);
    updateTimerEl();
    if (localSeconds === 0) stopLocalCountdown();
  }, 1000);
}

function stopLocalCountdown() {
  if (localInterval) { clearInterval(localInterval); localInterval = null; }
  isTimerActive = false;
  isTimerPaused = false;
}

function updateTimerEl() {
  timerDisplay.textContent = fmt(localSeconds);
}

// ── Render ────────────────────────────────────────────────────────────────────

function renderFocusState(active) {
  focusToggle.setAttribute('aria-pressed', String(active));
  focusSub.textContent = active ? 'On' : 'Off';
  timerSection.classList.toggle('visible', active);
}

function renderTypewriterState(enabled) {
  typewriterToggle.setAttribute('aria-pressed', String(enabled));
  typewriterSub.textContent = enabled ? 'On' : 'Off';
}

function renderFadeState(enabled) {
  fadeToggle.setAttribute('aria-pressed', String(enabled));
  fadeSub.textContent = enabled ? 'On — 30 s' : 'Off';
}

/**
 * @param {boolean} active  - timer is running or paused
 * @param {boolean} paused  - timer is specifically paused
 */
function renderTimerState(active, paused = false) {
  isTimerActive = active;
  isTimerPaused = paused;

  timerDisplay.classList.toggle('paused', paused);

  if (!active) {
    timerBtn.textContent = 'Start Timer';
    timerBtn.classList.remove('stop');
    timerPauseBtn.classList.add('hidden');
    timerPauseBtn.classList.remove('resume');
  } else {
    timerBtn.textContent = 'Stop';
    timerBtn.classList.add('stop');
    timerPauseBtn.classList.remove('hidden');
    timerPauseBtn.textContent = paused ? 'Resume' : 'Pause';
    timerPauseBtn.classList.toggle('resume', paused);
  }
}

// ── Forest grove ──────────────────────────────────────────────────────────────

const FOREST_KEY        = 'df_forest';
const FOREST_GROVE_DAYS = 14; // last 14 days shown in expanded view

let forestEntries        = [];
let forestGroveRendered  = false; // lazy-rendered on first expand

async function loadForest() {
  try {
    const { [FOREST_KEY]: arr } = await chrome.storage.local.get([FOREST_KEY]);
    forestEntries = Array.isArray(arr) ? arr : [];
  } catch {
    forestEntries = [];
  }
  renderForestSummary();
  if (forestGroveRendered) renderForestGrove(); // refresh if already expanded
}

function renderForestSummary() {
  if (!forestSummaryEl) return;
  if (!forestEntries.length) {
    forestSummaryEl.textContent = 'No sessions yet';
    return;
  }
  const grown  = forestEntries.filter(e => e.outcome === 'grown').length;
  const wilted = forestEntries.length - grown;
  const parts  = [`🌳 ${grown}`];
  if (wilted) parts.push(`🥀 ${wilted}`);
  forestSummaryEl.textContent = parts.join(' · ');
}

// Inline fractal tree SVG sized for the grove (always fully grown).
// Uses a shallower max depth than the page widget — at 18 px display size,
// the deeper levels would become sub-pixel noise.  Same recursion shape, so
// the silhouette reads as the same species.
const ICON_MAX_DEPTH    = 4;
const ICON_SPREAD_LEFT  = (Math.PI / 180) * 22;
const ICON_SPREAD_RIGHT = (Math.PI / 180) * 30;
const ICON_SHRINK       = 0.72;
const ICON_INITIAL_LEN  = 30;

function iconFractalBranches() {
  const branches = [];
  function recurse(x, y, angle, length, depth) {
    const x2 = x + Math.cos(angle) * length;
    const y2 = y + Math.sin(angle) * length;
    branches.push({ x1: x, y1: y, x2, y2, depth });
    if (depth >= ICON_MAX_DEPTH) return;
    recurse(x2, y2, angle - ICON_SPREAD_LEFT,  length * ICON_SHRINK, depth + 1);
    recurse(x2, y2, angle + ICON_SPREAD_RIGHT, length * ICON_SHRINK, depth + 1);
  }
  recurse(50, 122, -Math.PI / 2, ICON_INITIAL_LEN, 0);
  return branches;
}

function forestTreeIconSvg(extraClass, tooltip) {
  const branches = iconFractalBranches();
  branches.sort((a, b) => a.depth - b.depth);

  const lines = branches.map(b => {
    const sw = Math.max(0.6, 4 * Math.pow(0.72, b.depth)).toFixed(2);
    return `<line x1="${b.x1.toFixed(1)}" y1="${b.y1.toFixed(1)}" `
         + `x2="${b.x2.toFixed(1)}" y2="${b.y2.toFixed(1)}" `
         + `stroke="#6b4a2b" stroke-width="${sw}" stroke-linecap="round"/>`;
  }).join('');

  const leaves = branches
    .filter(b => b.depth === ICON_MAX_DEPTH)
    .map(b => `<circle cx="${b.x2.toFixed(1)}" cy="${b.y2.toFixed(1)}" r="4" fill="#5fa463"/>`)
    .join('');

  return `
    <svg class="forest-tree-icon ${extraClass}" viewBox="0 0 100 130" xmlns="http://www.w3.org/2000/svg">
      <title>${escapeHtml(tooltip || '')}</title>
      <ellipse cx="50" cy="123" rx="38" ry="3" fill="#000" opacity="0.18"/>
      <path d="M 18 123 Q 50 114 82 123 Z" fill="#7a5a3d"/>
      ${lines}
      ${leaves}
    </svg>
  `;
}

function dateNDaysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toLocaleDateString('en-CA');
}

function shortDayLabel(dateStr) {
  // dateStr is YYYY-MM-DD; return e.g. "Mo 5/10"
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const dow = dt.toLocaleDateString(undefined, { weekday: 'short' }).slice(0, 2);
  return `${m}/${d}\n${dow}`;
}

function renderForestGrove() {
  if (!forestGroveEl) return;
  forestGroveRendered = true;

  // Group by date for fast column lookup.
  const byDate = new Map();
  for (const e of forestEntries) {
    if (!byDate.has(e.date)) byDate.set(e.date, []);
    byDate.get(e.date).push(e);
  }

  const days = [];
  for (let i = FOREST_GROVE_DAYS - 1; i >= 0; i--) {
    days.push(dateNDaysAgo(i));
  }

  forestGroveEl.innerHTML = days.map(dateStr => {
    const entries = byDate.get(dateStr) || [];
    const trees = entries.length
      ? entries.map(e => {
          const cls = e.outcome === 'wilted' ? 'wilted' : '';
          const tip = `${e.durationMin} min · ${e.docTitle || 'Untitled'} · ${dateStr}`;
          return forestTreeIconSvg(cls, tip);
        }).join('')
      : '<span class="forest-empty-dot"></span>';
    return `
      <div class="forest-day-col">
        ${trees}
        <span class="forest-day-label">${shortDayLabel(dateStr).split('\n')[0]}</span>
      </div>
    `;
  }).join('');

  // Auto-scroll to the right edge so today's column is visible.
  forestGroveEl.scrollLeft = forestGroveEl.scrollWidth;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function toggleForestGrove() {
  const expanded = forestToggleBtn.getAttribute('aria-expanded') === 'true';
  if (expanded) {
    forestToggleBtn.setAttribute('aria-expanded', 'false');
    forestGroveEl.classList.add('hidden');
  } else {
    forestToggleBtn.setAttribute('aria-expanded', 'true');
    forestGroveEl.classList.remove('hidden');
    if (!forestGroveRendered) renderForestGrove();
  }
}

// ── Init ──────────────────────────────────────────────────────────────────────

async function init() {
  const tab = await getActiveTab();

  if (!tab || !isDocsUrl(tab.url)) {
    showOnly(notDocsEl);
    return;
  }

  // Load global settings from sync storage (typewriter/fade are now per-doc,
  // restored from the content script's getState response).
  const { timerDuration = 30, wordGoal: storedGoal = 500 } =
    await chrome.storage.sync.get(['timerDuration', 'wordGoal']);
  wordGoal = storedGoal;
  wcGoalEl.value = wordGoal;
  localSeconds = timerDuration * 60;
  updateTimerEl();

  // Ensure content script is running
  let state;
  try {
    state = await ensureContentScript(tab.id);
  } catch {
    // Injection failed — the tab likely needs a full reload (e.g. restricted page)
    showOnly(needsReload);
    return;
  }

  // If DocsFocus hasn't been enabled for this doc, show the opt-in CTA and stop.
  if (!state.enabledForDoc) {
    showOnly(notEnabledEl);
    enableBtn.onclick = async () => {
      enableBtn.disabled = true;
      try {
        await chrome.tabs.sendMessage(tab.id, { action: 'enableForDoc' });
        // Re-fetch state and wire up the main UI without reloading the popup.
        const fresh = await chrome.tabs.sendMessage(tab.id, { action: 'getState' });
        wireMainUi(tab, fresh, timerDuration);
      } catch {
        enableBtn.disabled = false;
      }
    };
    return;
  }

  wireMainUi(tab, state, timerDuration);
}

function wireMainUi(tab, state, timerDuration) {
  showOnly(mainEl);
  renderFocusState(state.active);
  renderTypewriterState(state.typewriterEnabled ?? false);
  renderFadeState(state.fadeEnabled ?? false);
  renderWordCount(
    state.wordsToday ?? 0,
    state.wcAvailable ?? false,
    state.flowStreakMinutes ?? 0,
    state.dailyStreak ?? 0,
  );

  if (state.timerRunning && state.timerSecondsLeft > 0) {
    if (state.timerPaused) {
      // Restore paused position without starting the interval
      localSeconds  = state.timerSecondsLeft;
      isTimerActive = true;
      updateTimerEl();
      renderTimerState(true, true);
    } else {
      startLocalCountdown(state.timerSecondsLeft);
      renderTimerState(true, false);
    }
  } else {
    localSeconds = timerDuration * 60;
    updateTimerEl();
    renderTimerState(false);
  }

  // ── Event listeners ────────────────────────────────────────────────────────

  focusToggle.addEventListener('click', async () => {
    focusToggle.disabled = true;
    try {
      const resp = await chrome.tabs.sendMessage(tab.id, { action: 'toggle' });
      renderFocusState(resp.active);
      if (!resp.active) {
        stopLocalCountdown();
        localSeconds = timerDuration * 60;
        updateTimerEl();
        renderTimerState(false);
      }
    } catch {
      // Tab may have navigated; re-run init on next open
    }
    focusToggle.disabled = false;
  });

  typewriterToggle.addEventListener('click', async () => {
    typewriterToggle.disabled = true;
    try {
      const enabled = typewriterToggle.getAttribute('aria-pressed') !== 'true';
      // Content script persists this per-doc; no sync.set here.
      await chrome.tabs.sendMessage(tab.id, { action: 'setTypewriter', enabled });
      renderTypewriterState(enabled);
    } catch { /* tab navigated */ }
    typewriterToggle.disabled = false;
  });

  fadeToggle.addEventListener('click', async () => {
    fadeToggle.disabled = true;
    try {
      const enabled = fadeToggle.getAttribute('aria-pressed') !== 'true';
      // Content script persists this per-doc; no sync.set here.
      await chrome.tabs.sendMessage(tab.id, { action: 'setFade', enabled });
      renderFadeState(enabled);
    } catch { /* tab navigated */ }
    fadeToggle.disabled = false;
  });

  timerBtn.addEventListener('click', async () => {
    timerBtn.disabled = true;
    try {
      if (isTimerActive) {
        // Stop — regardless of paused state
        await chrome.tabs.sendMessage(tab.id, { action: 'stopTimer' });
        stopLocalCountdown();
        localSeconds = timerDuration * 60;
        updateTimerEl();
        renderTimerState(false);
      } else {
        const seconds = timerDuration * 60;
        await chrome.tabs.sendMessage(tab.id, { action: 'startTimer', seconds });
        startLocalCountdown(seconds);
        renderTimerState(true, false);
      }
    } catch { /* ignore */ }
    timerBtn.disabled = false;
  });

  timerPauseBtn.addEventListener('click', async () => {
    timerPauseBtn.disabled = true;
    try {
      if (isTimerPaused) {
        await chrome.tabs.sendMessage(tab.id, { action: 'resumeTimer' });
        resumeLocalCountdown();
        renderTimerState(true, false);
      } else {
        await chrome.tabs.sendMessage(tab.id, { action: 'pauseTimer' });
        pauseLocalCountdown();
        renderTimerState(true, true);
      }
    } catch { /* ignore */ }
    timerPauseBtn.disabled = false;
  });

  openOptions.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });

  if (disableLink) {
    disableLink.addEventListener('click', async (e) => {
      e.preventDefault();
      try {
        await chrome.tabs.sendMessage(tab.id, { action: 'disableForDoc' });
      } catch { /* tab navigated */ }
      // Close so the user sees the opt-in CTA fresh next time they open the popup.
      window.close();
    });
  }

  // Forest toggle + initial load
  if (forestToggleBtn) {
    forestToggleBtn.addEventListener('click', toggleForestGrove);
  }
  loadForest().catch(() => {});

  // Sync state when the content script reports events
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === 'streakUpdated') {
      renderStreaks(latestFlowStreak, msg.dailyStreak ?? 0);
    }
    if (msg.action === 'forestUpdated') {
      loadForest().catch(() => {});
    }
    if (msg.action === 'timerStopped') {
      stopLocalCountdown();
      localSeconds = timerDuration * 60;
      updateTimerEl();
      renderTimerState(false);
    }
    if (msg.action === 'timerExpired') {
      stopLocalCountdown();
      localSeconds = 0;
      updateTimerEl();
      renderTimerState(false);
    }
    if (msg.action === 'timerPaused') {
      pauseLocalCountdown();
      renderTimerState(true, true);
    }
    if (msg.action === 'timerResumed') {
      resumeLocalCountdown();
      renderTimerState(true, false);
    }
  });

  // ── Word count goal input ──────────────────────────────────────────────────

  wcGoalEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter')  { e.preventDefault(); wcGoalEl.blur(); }
    if (e.key === 'Escape') { wcGoalEl.value = wordGoal; wcGoalEl.blur(); }
  });

  wcGoalEl.addEventListener('change', async () => {
    const val = parseInt(wcGoalEl.value, 10);
    if (Number.isFinite(val) && val >= 1 && val <= 9999) {
      wordGoal = val;
      await chrome.storage.sync.set({ wordGoal: val });
      renderWordCount(latestWordsToday, latestWcAvailable, latestFlowStreak, latestDailyStreak);
    } else {
      wcGoalEl.value = wordGoal; // revert invalid input
    }
  });

  // ── Refresh word count every 5 s while popup is open ──────────────────────

  setInterval(async () => {
    try {
      const resp = await chrome.tabs.sendMessage(tab.id, { action: 'refreshWordCount' });
      renderWordCount(
        resp.wordsToday ?? 0,
        resp.wcAvailable ?? false,
        resp.flowStreakMinutes ?? 0,
        resp.dailyStreak ?? 0,
      );
    } catch { /* tab navigated or closed */ }
  }, 5000);
}

init();
