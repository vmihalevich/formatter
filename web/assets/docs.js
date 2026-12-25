/* The documentation page: copy buttons and the mark in the contents rail. */
'use strict';

(function () {
  function done(b) {
    b.classList.add('is-done');
    setTimeout(function () { b.classList.remove('is-done'); }, 1400);
  }

  function legacy(text, b) {
    var t = document.createElement('textarea');
    t.value = text;
    t.setAttribute('readonly', '');
    t.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(t);
    t.select();
    try { if (document.execCommand('copy')) done(b); } catch (e) { /* no clipboard here */ }
    t.remove();
  }

  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-copy]');
    if (!b) return;
    var text;
    if (b.dataset.copy === 'href') text = new URL(b.getAttribute('href'), location.href).href;
    else {
      // The shell prompt is there to be read, not to be pasted.
      var pre = b.closest('.code').querySelector('pre').cloneNode(true);
      pre.querySelectorAll('.t-pr').forEach(function (n) { n.remove(); });
      text = pre.textContent;
    }
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { done(b); }, function () { legacy(text, b); });
    else legacy(text, b);
  });

  var links = Array.prototype.slice.call(document.querySelectorAll('.toc-list a'));
  var secs = links.map(function (a) { return document.getElementById(a.hash.slice(1)); });
  var seen = [];
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (en) { seen[secs.indexOf(en.target)] = en.isIntersecting; });
    var i = seen.indexOf(true);
    if (i < 0) return;
    links.forEach(function (a, k) {
      if (k === i) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current');
    });
  }, { rootMargin: '0px 0px -60% 0px' });
  secs.forEach(function (s) { if (s) io.observe(s); });
})();
