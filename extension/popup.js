const TEXT = {
  disconnected: 'Not connected to the KiteTab host. Retrying…',
  connecting: 'Connecting…',
  ready: 'Ready. No agent is connected.',
  serving: 'An agent is connected.',
  standby_other_profile: 'KiteTab is active in another profile.',
  needs_setup: 'Run npx kitetab@latest setup',
  needs_update: 'Run npx kitetab@latest setup again',
};
// The consent wording is fixed by the privacy annex: change it there first.
const CONSENT = {
  ja: {
    'consent-title': 'AI ツールをつなぐ前に',
    'consent-body': 'KiteTab は、つないだ AI ツールに、AI が開いたタブと共有したタブの読み取りと操作を許可します。ページの内容、画面の画像、URL、入力した内容、これらのタブで使う Cookie（ログインの情報を含みます）が渡ることがあります。頼んだブラウザの操作のためだけに使います。AI ツールは、情報を AI の提供会社へ送ることがあります。kitepon.dev には何も送りません。',
    agree: '同意してつなぐ',
    later: 'あとで',
    privacy: 'プライバシーポリシー',
    withdraw: '同意を取り消す',
    url: 'https://kitepon.dev/apps/kitetab/privacy/',
  },
  en: {
    'consent-title': 'Before you connect an AI tool',
    'consent-body': 'KiteTab lets the AI tool you connect read and control the tabs it opens and the tabs you share. It can get page content, screenshots, URLs, what is typed in the page, and cookies used by those tabs, including sign-in information. KiteTab uses this only to run the browser tasks you ask for. The AI tool may send it to its AI provider. Nothing is sent to kitepon.dev.',
    agree: 'Agree and connect',
    later: 'Not now',
    privacy: 'Privacy Policy',
    withdraw: 'Withdraw consent',
    url: 'https://kitepon.dev/en/apps/kitetab/privacy/',
  },
};
const $ = (id) => document.getElementById(id);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const { url, ...words } = CONSENT[chrome.i18n.getUILanguage().startsWith('ja') ? 'ja' : 'en'];
for (const [id, text] of Object.entries(words)) $(id).textContent = text;
$('privacy').href = url;

async function ask(t) {
  const reply = await chrome.runtime.sendMessage({ t, tabId: tab.id });
  const asking = reply.state === 'unconsented';
  $('consent').hidden = !asking;
  $('withdraw').hidden = asking;
  $('status').textContent = asking ? '' : TEXT[reply.state] ?? reply.state;
  $('toggle').hidden = asking;
  $('toggle').textContent = !reply.origin ? 'Share this tab' : reply.origin === 'ai' ? 'Take this tab back' : 'Stop sharing this tab';
  $('claim').hidden = reply.state !== 'standby_other_profile';
  $('setup').hidden = !['needs_setup', 'needs_update'].includes(reply.state);
  $('error').textContent = reply.state === 'ready' || reply.state === 'serving' ? reply.error : '';
}

$('agree').addEventListener('click', () => ask('agree'));
$('later').addEventListener('click', () => window.close());
$('withdraw').addEventListener('click', () => ask('withdraw'));
$('toggle').addEventListener('click', () => ask('toggle'));
$('claim').addEventListener('click', async () => { await ask('claim'); setTimeout(() => ask('status'), 1000); });
$('copy').addEventListener('click', () => navigator.clipboard.writeText($('command').textContent));
$('files').hidden = await chrome.extension.isAllowedFileSchemeAccess();
await ask('status');
setInterval(() => ask('status'), 2000);
