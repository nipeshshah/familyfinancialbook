/* i18n.js : tiny language engine shared by the website and the portal. Text lives in languages.js. */
(function (w) {
  var D = w.I18N, K = 'ffr_lang', cur = D.default;
  try { var s = localStorage.getItem(K); if (s && D.langs[s]) cur = s; } catch (e) {}
  function t(k, fb) { var S = D.strings, v = (S[cur] || {})[k]; if (v == null) v = (S[D['default']] || {})[k]; return v == null ? (fb == null ? k : fb) : v; }
  function f(k, o, fb) { var s = t(k, fb); for (var n in o) s = s.split('{' + n + '}').join(o[n]); return s; }
  function fill(sel) {
    if (!sel.options.length) Object.keys(D.langs).forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = D.langs[c]; sel.appendChild(o); });
    sel.value = cur;
  }
  function apply(root) {
    root = root || document; document.documentElement.lang = cur;
    root.querySelectorAll('[data-i18n]').forEach(function (e) { e.textContent = t(e.getAttribute('data-i18n'), e.textContent); });
    root.querySelectorAll('[data-i18n-html]').forEach(function (e) { e.innerHTML = t(e.getAttribute('data-i18n-html'), e.innerHTML); });
    root.querySelectorAll('[data-i18n-ph]').forEach(function (e) { e.placeholder = t(e.getAttribute('data-i18n-ph'), e.placeholder); });
    root.querySelectorAll('select.lang-sel').forEach(fill);
  }
  function set(c) {
    if (!D.langs[c]) return; cur = c;
    try { localStorage.setItem(K, c); } catch (e) {}
    apply(document); document.dispatchEvent(new CustomEvent('ffr:lang', { detail: c }));
  }
  document.addEventListener('change', function (e) { if (e.target.matches && e.target.matches('select.lang-sel')) set(e.target.value); });
  w.FFR_I18N = { t: t, f: f, apply: apply, set: set, get: function () { return cur; }, langs: D.langs };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { apply(); }); else apply();
})(window);
