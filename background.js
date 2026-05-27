'use strict';

// Relay keyboard shortcut to the active Docs tab
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-focus') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    chrome.tabs.sendMessage(tab.id, { action: 'toggle' }).catch(() => {});
  }
});

// Show notification when timer expires (notifications API unavailable in content scripts)
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === 'timerExpired') {
    chrome.notifications.create('docsfocus-timer', {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon48.png'),
      title: 'DocsFocus',
      message: 'Your writing session is complete!',
      priority: 1,
    });
  }
  if (msg.action === 'starTierUp') {
    chrome.notifications.create(`docsfocus-star-${Date.now()}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon48.png'),
      title: 'DocsFocus',
      message: `★ You earned a ${msg.tierName} star!`,
      priority: 1,
    });
  }
});
