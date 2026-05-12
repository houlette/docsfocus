# DocsFocus

A Chrome extension that turns Google Docs into a distraction-free writing environment, with a focus timer, word-count tracking, and a Forest-style focus mechanic.

## Features

- **Focus Mode** — hides Docs UI chrome (rulers, side panels, page boundaries, the Gemini/Explore widget) for a clean writing canvas. `Alt+Shift+F` to toggle.
- **Typewriter scrolling** — keeps the cursor at a fixed 40% of the viewport so your eyes stay in one place.
- **Fade on pause** — gradually fades the editor when you stop typing, restoring instantly when you come back. Subtle nudge to stay in flow.
- **Focus timer** — countdown pill at the bottom-right with pause/resume.
- **Forest 🌳** — a tree grows on the page while the timer runs. Switch tabs and a 4-second grace period starts; fail to return and the tree wilts. Completed sessions (and wilted ones) accumulate as a grove in the popup.
- **Words today** — tracks your net new words per document per day, with a daily goal and a fire-emoji "flow streak" that rewards consecutive minutes of writing.
- **Daily streak** — counts consecutive calendar days you hit your word goal.
- **Per-doc opt-in** — DocsFocus only activates on documents you've explicitly enabled it for. The content script is inert otherwise.

## Install (unpacked)

1. Clone this repo.
2. Open `chrome://extensions`, enable **Developer mode**.
3. Click **Load unpacked** and select the project directory.
4. Open a Google Doc, click the DocsFocus icon, and hit **Enable for this doc**.

## Keyboard shortcuts

- `Alt+Shift+F` — toggle Focus Mode.

## Storage layout

- `chrome.storage.sync` — `timerDuration`, `wordGoal` (personal preferences, synced across devices).
- `chrome.storage.local`
  - `df_doc_{DOC_ID}` — per-doc enablement and per-doc settings (typewriter, fade).
  - `wc_{DOC_ID}_{YYYY-MM-DD}` — daily word-count baselines.
  - `df_streak` — daily-streak state.
  - `df_forest` — list of completed Forest sessions (grown and wilted), capped at 200 entries FIFO.

## Project structure

- `manifest.json` — MV3 manifest.
- `content.js` / `content.css` — content script and in-page widget styles (timer, tree, flow streak).
- `popup.html` / `popup.css` / `popup.js` — extension popup.
- `options.html` / `options.css` / `options.js` — settings page (timer duration).
- `background.js` — service worker; relays the keyboard command and shows the timer-expired notification.
- `icons/` — extension icons (16/32/48/128).

No build step, no dependencies — plain HTML/CSS/JS.
