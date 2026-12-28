// What the person sees on a tab an AI is driving. Lives in an isolated world: nothing on the page's window,
// nothing in document.title, hidden from the accessibility tree, never takes a click.
export const INDICATOR = `(() => {
  if (globalThis.kt) return;
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<style>*{pointer-events:none}.f{position:fixed;inset:0;border:2px solid #1a73e8}' +
    '.l{position:fixed;right:8px;bottom:8px;background:#1a73e8;color:#fff;font:12px sans-serif;padding:2px 8px;border-radius:8px}' +
    '.c{position:fixed;width:24px;height:24px;margin:-12px;border-radius:50%;background:#1a73e880;opacity:0;transition:opacity .4s}</style>' +
    '<div class="f"></div><div class="l">KiteTab</div><div class="c"></div>';
  const cursor = root.querySelector('.c');
  let timer;
  let dead;
  globalThis.kt = {
    // After Cancel nothing can reach the page any more, so the frame goes when the beats stop.
    beat() { clearTimeout(dead); dead = setTimeout(() => globalThis.kt?.remove(), 5000); },
    show(on) { host.style.display = on ? '' : 'none'; },
    pulse(x, y) {
      cursor.style.left = x + 'px'; cursor.style.top = y + 'px'; cursor.style.opacity = 1;
      clearTimeout(timer); timer = setTimeout(() => (cursor.style.opacity = 0), 400);
    },
    remove() { host.remove(); delete globalThis.kt; },
  };
  (document.documentElement || document).appendChild(host);
  globalThis.kt.beat();
})()`;
