'use strict';

const input  = document.getElementById('timerDuration');
const saveBtn = document.getElementById('save');
const status = document.getElementById('status');

async function load() {
  const { timerDuration = 30 } = await chrome.storage.sync.get(['timerDuration']);
  input.value = timerDuration;
}

saveBtn.addEventListener('click', async () => {
  const val = parseInt(input.value, 10);
  if (!Number.isFinite(val) || val < 1 || val > 240) {
    showStatus('Enter a number between 1 and 240.', false);
    return;
  }
  await chrome.storage.sync.set({ timerDuration: val });
  showStatus('Saved!', true);
});

// Allow saving with Enter key
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') saveBtn.click();
});

function showStatus(msg, ok) {
  status.textContent = msg;
  status.className = 'status ' + (ok ? 'ok' : 'err');
  setTimeout(() => { status.textContent = ''; status.className = 'status'; }, 2500);
}

load();
