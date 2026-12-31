// Keep page-initiated "new tab" navigation inside the AI's own tab. Best effort, not a security boundary.
(() => {
  if (window.__nonFocusGuard) return;
  Object.defineProperty(window, '__nonFocusGuard', { value: true });
  const nativeOpen = window.open.bind(window);
  const isFrame = (name) => !!document.querySelector(`iframe[name="${CSS.escape(name)}"],frame[name="${CSS.escape(name)}"]`);
  const opensTab = (t) => !!t && !['_self', '_top', '_parent'].includes(t.toLowerCase()) && !isFrame(t);
  const base = () => document.querySelector('base[target]')?.getAttribute('target');

  window.open = (url, target, features = '') => {
    const href = url == null ? '' : String(url);
    if (target && !target.startsWith('_') && isFrame(target)) return nativeOpen(href, target, features);
    if (!href || /^(about:blank|javascript:)/i.test(href)) return null;
    (target === '_top' ? window.top : target === '_parent' ? window.parent : window).location.assign(new URL(href, document.baseURI).href);
    return /noopener|noreferrer/i.test(features) ? null : window;
  };
  addEventListener('click', (e) => {
    const link = e.composedPath().find((n) => n.matches?.('a[href], area[href]'));
    if (link && opensTab(link.getAttribute('target') ?? base())) link.setAttribute('target', '_self');
  }, true);
  const fixForm = (form, submitter) => {
    if (submitter?.hasAttribute('formtarget')) {
      if (opensTab(submitter.getAttribute('formtarget'))) submitter.setAttribute('formtarget', '_self');
    } else if (opensTab(form.getAttribute('target') ?? base())) form.setAttribute('target', '_self');
  };
  addEventListener('submit', (e) => fixForm(e.target, e.submitter), true);
  const submit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () { fixForm(this); return submit.call(this); };
})();
