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

// Stars refs
const starsToggleBtn = document.getElementById('starsToggleBtn');
const starsSummaryEl = document.getElementById('starsSummary');
const starsHistoryEl = document.getElementById('starsHistory');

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

// ── Stars history ─────────────────────────────────────────────────────────────

const STAR_PREFIX        = 'df_star_';
const STARS_HISTORY_DAYS = 14;
const TIER_NAMES         = ['—', 'Silver', 'Gold', 'Platinum', 'Ruby', 'Sapphire', 'Diamond'];

let starsByDate         = new Map(); // 'YYYY-MM-DD' → { tier, barSeconds }
let starsCurrentDocId   = null;
let starsHistoryRendered = false;

async function loadStars(docId) {
  starsCurrentDocId = docId;
  starsByDate       = new Map();
  if (!docId) {
    renderStarsSummary();
    if (starsHistoryRendered) renderStarsHistory();
    return;
  }
  try {
    const prefix = `${STAR_PREFIX}${docId}_`;
    const all    = await chrome.storage.local.get(null);
    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith(prefix)) continue;
      const date = key.slice(prefix.length); // YYYY-MM-DD
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) starsByDate.set(date, value);
    }
  } catch {}
  renderStarsSummary();
  if (starsHistoryRendered) renderStarsHistory();
}

function todayStr() { return new Date().toLocaleDateString('en-CA'); }

function dateNDaysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toLocaleDateString('en-CA');
}

function shortDayLabel(dateStr) {
  const [, m, d] = dateStr.split('-').map(Number);
  return `${m}/${d}`;
}

function renderStarsSummary() {
  if (!starsSummaryEl) return;
  const today = starsByDate.get(todayStr());
  const tier  = today?.tier ?? 0;
  starsSummaryEl.textContent = tier === 0
    ? 'No star yet today'
    : `★ ${TIER_NAMES[tier]} today`;
}

function renderStarsHistory() {
  if (!starsHistoryEl) return;
  starsHistoryRendered = true;

  const days = [];
  for (let i = STARS_HISTORY_DAYS - 1; i >= 0; i--) days.push(dateNDaysAgo(i));

  starsHistoryEl.innerHTML = days.map(dateStr => {
    const rec  = starsByDate.get(dateStr);
    const tier = rec?.tier ?? 0;
    const glyph = tier === 0 ? '☆' : '★';
    const title = tier === 0
      ? `No star · ${dateStr}`
      : `${TIER_NAMES[tier]} · ${dateStr}`;
    return `
      <div class="stars-day-col">
        <span class="stars-icon tier-${tier}" title="${title}">${glyph}</span>
        <span class="stars-day-label">${shortDayLabel(dateStr)}</span>
      </div>
    `;
  }).join('');

  // Auto-scroll to the right edge so today is visible.
  starsHistoryEl.scrollLeft = starsHistoryEl.scrollWidth;
}

function toggleStarsHistory() {
  const expanded = starsToggleBtn.getAttribute('aria-expanded') === 'true';
  if (expanded) {
    starsToggleBtn.setAttribute('aria-expanded', 'false');
    starsHistoryEl.classList.add('hidden');
  } else {
    starsToggleBtn.setAttribute('aria-expanded', 'true');
    starsHistoryEl.classList.remove('hidden');
    if (!starsHistoryRendered) renderStarsHistory();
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

  // Stars toggle + initial load (per-doc, keyed on the content script's DOC_ID)
  if (starsToggleBtn) {
    starsToggleBtn.addEventListener('click', toggleStarsHistory);
  }
  loadStars(state.docId).catch(() => {});

  // Sync state when the content script reports events
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === 'streakUpdated') {
      renderStreaks(latestFlowStreak, msg.dailyStreak ?? 0);
    }
    if (msg.action === 'starTierUp') {
      loadStars(starsCurrentDocId).catch(() => {});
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
