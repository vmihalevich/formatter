/* Shared by both pages: the theme button and every drop-down list. */
'use strict';

(function () {
  var KEY = 'formatter-theme';
  var CYCLE = { system: 'light', light: 'dark', dark: 'system' };
  var media = matchMedia('(prefers-color-scheme: dark)');

  function read() {
    try {
      var v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : 'system';
    } catch (e) { return 'system'; }
  }

  function write(mode) {
    try {
      if (mode === 'system') localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, mode);
    } catch (e) { /* private mode: the choice lasts for this page only */ }
  }

  function apply(btn, mode) {
    var resolved = mode === 'system' ? (media.matches ? 'dark' : 'light') : mode;
    document.documentElement.setAttribute('data-theme', resolved);
    if (!btn) return;
    btn.dataset.mode = mode;
    var name = btn.dataset['theme' + mode.charAt(0).toUpperCase() + mode.slice(1)];
    var label = btn.dataset.themeLabel + (name ? ': ' + name : '');
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }

  function initTheme() {
    var btn = document.querySelector('[data-theme-toggle]');
    var mode = read();
    apply(btn, mode);
    if (btn) {
      btn.addEventListener('click', function () {
        mode = CYCLE[mode] || 'system';
        write(mode);
        apply(btn, mode);
      });
    }
    media.addEventListener('change', function () { if (mode === 'system') apply(btn, mode); });
  }

  /* A button and the list under it. A mouse opens it by hovering, a finger by
     tapping, a keyboard with the arrows; only the keyboard moves focus into it. */
  function drop(root, onPick) {
    var btn = root.querySelector('button');
    var list = root.querySelector('ul');
    var items = Array.prototype.slice.call(list.querySelectorAll('[role="option"]'));
    var timer = 0;
    var openedAt = 0;
    var typed = '';
    var typedAt = 0;

    function isOpen() { return root.classList.contains('is-open'); }

    function open() {
      clearTimeout(timer);
      if (isOpen()) return;
      openedAt = performance.now();
      root.classList.add('is-open');
      btn.setAttribute('aria-expanded', 'true');
    }

    function close(refocus) {
      clearTimeout(timer);
      if (!isOpen()) return;
      root.classList.remove('is-open');
      btn.setAttribute('aria-expanded', 'false');
      if (refocus || list.contains(document.activeElement)) btn.focus({ preventScroll: true });
    }

    function current() {
      return list.querySelector('[aria-selected="true"]') || items[0];
    }

    function pick(item) {
      if (onPick) { onPick(item); close(true); }
    }

    root.addEventListener('pointerenter', function (e) { if (e.pointerType === 'mouse') open(); });
    root.addEventListener('pointerleave', function (e) {
      if (e.pointerType !== 'mouse') return;
      clearTimeout(timer);
      timer = setTimeout(close, 180);
    });

    btn.addEventListener('click', function (e) {
      // A click right after the hover that opened the list means "open".
      if (isOpen() && performance.now() - openedAt < 400) return;
      if (isOpen()) { close(); return; }
      open();
      if (e.detail === 0) current().focus(); // pressed from the keyboard
    });

    list.addEventListener('click', function (e) {
      var item = e.target.closest('[role="option"]');
      if (item) pick(item);
    });

    root.addEventListener('keydown', function (e) {
      var i = items.indexOf(document.activeElement);
      var next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];

      if (e.key === 'Escape' && isOpen()) { e.preventDefault(); close(true); return; }
      if (e.key === 'Tab') { close(true); return; }
      if (next !== undefined) {
        e.preventDefault();
        var fresh = !isOpen();
        open();
        (fresh || i < 0 ? current() : items[(next + items.length) % items.length]).focus();
        return;
      }
      if (i < 0) return;
      if (e.key === ' ' || (e.key === 'Enter' && onPick)) { e.preventDefault(); items[i].click(); return; }

      if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        var now = Date.now();
        typed = (now - typedAt < 700 ? typed : '') + e.key.toLowerCase();
        typedAt = now;
        var hit = items.find(function (el) {
          return el.textContent.trim().toLowerCase().indexOf(typed) === 0 || el.getAttribute('hreflang') === typed;
        });
        if (hit) hit.focus();
      }
    });

    document.addEventListener('pointerdown', function (e) { if (!root.contains(e.target)) close(); });

    return { close: close };
  }

  function initLangbar() {
    var bar = document.querySelector('[data-langbar]');
    if (!bar) return;
    var tools = bar.closest('.head-tools');
    var name = bar.querySelector('.is-current .langbar-name').textContent;
    bar.querySelector('.langbar-btn').setAttribute('aria-label', tools.dataset.langSwitch + ': ' + name);
    // The boot script in <head> obeys this choice from the next page on.
    bar.querySelector('ul').addEventListener('click', function (e) {
      var link = e.target.closest('a');
      if (!link) return;
      try { localStorage.setItem('formatter-lang', link.getAttribute('hreflang')); } catch (err) { /* private mode */ }
    });
    drop(bar);
  }

  var nav = document.querySelector('.nav-link');
  if (nav && nav.pathname === location.pathname.replace(/index\.html$/, '')) nav.setAttribute('aria-current', 'page');

  initTheme();
  initLangbar();
  window.FormatterDrop = drop;
})();
