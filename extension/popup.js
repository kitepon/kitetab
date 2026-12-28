const TEXT = {
  disconnected: 'Not connected to the KiteTab host. Retrying…',
  connecting: 'Connecting…',
  ready: 'Ready. No agent is connected.',
  serving: 'An agent is connected.',
  standby_other_profile: 'KiteTab is active in another profile.',
  needs_setup: 'Run npx kitetab setup',
  needs_update: 'Run npx kitetab setup again',
};
const $ = (id) => document.getElementById(id);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

async function ask(t) {
  const reply = await chrome.runtime.sendMessage({ t, tabId: tab.id });
  $('status').textContent = TEXT[reply.state] ?? reply.state;
  $('toggle').hidden = false;
  $('toggle').textContent = !reply.origin ? 'Share this tab' : reply.origin === 'ai' ? 'Take this tab back' : 'Stop sharing this tab';
  $('claim').hidden = reply.state !== 'standby_other_profile';
  $('setup').hidden = !['needs_setup', 'needs_update'].includes(reply.state);
  $('error').textContent = reply.state === 'ready' || reply.state === 'serving' ? reply.error : '';
}

$('toggle').addEventListener('click', () => ask('toggle'));
$('claim').addEventListener('click', async () => { await ask('claim'); setTimeout(() => ask('status'), 1000); });
$('copy').addEventListener('click', () => navigator.clipboard.writeText($('command').textContent));
$('files').hidden = await chrome.extension.isAllowedFileSchemeAccess();
await ask('status');
setInterval(() => ask('status'), 2000);
