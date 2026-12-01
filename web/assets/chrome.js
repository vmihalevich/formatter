/* Page chrome shared by the app and the docs pages: the header's scrolled
   state, the theme toggle and the generated language menu. Each part is
   optional on any given page, so every lookup is null-checked.
   The language menu markup comes from the build (CONTRACTS.md); what this file
   adds to it — the globe, the short code, the ids — is decoration on top of
   markup that already works as a plain list of links. */
'use strict';

(function () {
  var KEY = 'formatter-theme';
  var CYCLE = { system: 'light', light: 'dark', dark: 'system' };
  var media = matchMedia('(prefers-color-scheme: dark)');
  var calm = matchMedia('(prefers-reduced-motion: reduce)');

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
    btn.setAttribute('aria-label', name ? btn.dataset.themeLabel + ': ' + name : btn.dataset.themeLabel);
    // The state has to be readable without hovering, so the name is on screen
    // as well as in the label.
    var out = btn.querySelector('[data-theme-name]');
    if (out && name) out.textContent = name;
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
    // Following the system while "system" is selected, without a reload.
    var onSystem = function () { if (mode === 'system') apply(btn, mode); };
    if (media.addEventListener) media.addEventListener('change', onSystem);
    else if (media.addListener) media.addListener(onSystem);
  }

  /* The header only grows a hairline and a blur once the page has moved. */
  function initHead() {
    var head = document.querySelector('[data-site-head]');
    if (!head) return;
    var stuck = null;
    var queued = false;

    function sync() {
      queued = false;
      var next = (window.scrollY || window.pageYOffset || 0) > 4;
      if (next === stuck) return;
      stuck = next;
      head.classList.toggle('is-stuck', next);
    }

    addEventListener('scroll', function () {
      if (queued) return;
      queued = true;
      requestAnimationFrame(sync);
    }, { passive: true });
    sync();
  }

  /* Which page we are on is only knowable at runtime — the header partial is
     shared by both. */
  function markCurrentPage() {
    var here = location.pathname.replace(/index\.html$/, '');
    var links = document.querySelectorAll('.site-nav .nav-link');
    for (var i = 0; i < links.length; i++) {
      var path = links[i].pathname.replace(/index\.html$/, '');
      if (path === here) links[i].setAttribute('aria-current', 'page');
    }
  }


  function initLangbar() {
    var bar = document.querySelector('[data-langbar]');
    if (!bar) return;
    var btn = bar.querySelector('.langbar-btn');
    var menu = bar.querySelector('.langbar-menu');
    if (!btn || !menu) return;

    var items = Array.prototype.slice.call(menu.querySelectorAll('.langbar-item'));
    if (!items.length) return;
    var current = menu.querySelector('.langbar-item.is-current') || items[0];
    var tools = bar.closest ? bar.closest('.head-tools') : bar.parentNode;
    var closeTimer = 0;
    var typed = '';
    var typedAt = 0;

    // --- decoration ------------------------------------------------------
    if (!menu.id) menu.id = 'langbar-menu';
    btn.setAttribute('aria-controls', menu.id);

    var code = (current.getAttribute('hreflang') || '').replace(/[^a-z-]/gi, '');
    var label = tools && tools.dataset ? tools.dataset.langSwitch : '';
    var nameEl = current.querySelector('.langbar-name');
    var name = (nameEl || current).textContent.trim();
    if (label) btn.setAttribute('aria-label', label + ': ' + name);
    if (code) {
      btn.insertAdjacentHTML('beforeend',
        '<span class="langbar-abbr" aria-hidden="true">' + code.toUpperCase() + '</span>');
    }

    // The stagger index has to come from here: the build writes the list, not
    // the order it should arrive in.
    for (var i = 0; i < items.length; i++) {
      var row = items[i].parentNode;
      if (row && row.style) row.style.setProperty('--i', i);
    }

    // Picking a language here is the choice the boot script obeys ever after —
    // including picking English, which is how somebody who was auto-sent to
    // another language gets back and stays back. The write happens before the
    // navigation, so the next page load already sees it.
    for (var j = 0; j < items.length; j++) {
      items[j].addEventListener('click', function () {
        var code = (this.getAttribute('hreflang') || '').toLowerCase();
        if (!code) return;
        try { localStorage.setItem('formatter-lang', code); } catch (e) { /* private mode */ }
      });
    }

    // --- opening and closing ---------------------------------------------
    function open(focusTarget) {
      clearTimeout(closeTimer);
      bar.classList.remove('is-closing');
      menu.hidden = false;
      bar.classList.add('is-open');
      btn.setAttribute('aria-expanded', 'true');
      var target = focusTarget === 'last' ? items[items.length - 1] : current;
      if (target) target.focus();
    }

    function close(focusBtn, instant) {
      var wasOpen = !menu.hidden;
      btn.setAttribute('aria-expanded', 'false');
      bar.classList.remove('is-open');
      if (focusBtn) btn.focus();
      if (!wasOpen) return;
      clearTimeout(closeTimer);
      // Closing runs at roughly half the opening time; anything longer reads
      // as the menu refusing to go away.
      if (instant || calm.matches) {
        bar.classList.remove('is-closing');
        menu.hidden = true;
        return;
      }
      bar.classList.add('is-closing');
      closeTimer = setTimeout(function () {
        bar.classList.remove('is-closing');
        menu.hidden = true;
      }, 120);
    }

    btn.addEventListener('click', function () {
      if (menu.hidden) open(); else close(false, true);
    });

    // --- keyboard ---------------------------------------------------------
    btn.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); open(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); open('last'); }
    });

    menu.addEventListener('keydown', function (e) {
      var i = items.indexOf(document.activeElement);

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        var next = (e.key === 'ArrowDown' ? i + 1 : i - 1);
        if (next < 0) next = items.length - 1;
        if (next >= items.length) next = 0;
        items[next].focus();
        return;
      }

      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        items[e.key === 'Home' ? 0 : items.length - 1].focus();
        return;
      }

      if (e.key === 'Tab') {
        // Focus goes back to the button first, so the browser's own Tab then
        // continues from there instead of walking a menu that is closing.
        close(true, true);
        return;
      }

      // Enter follows the link on its own; Space would scroll the page behind
      // the open menu instead, so it follows it too.
      if (e.key === ' ' && i > -1) {
        e.preventDefault();
        items[i].click();
        return;
      }

      // Typing jumps: twelve names are more than an eye scans comfortably.
      if (typeof e.key === 'string' && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        var now = Date.now();
        typed = (now - typedAt < 700 ? typed : '') + e.key.toLowerCase();
        typedAt = now;
        for (var n = 0; n < items.length; n++) {
          var text = items[n].textContent.trim().toLowerCase();
          var abbr = (items[n].getAttribute('hreflang') || '').toLowerCase();
          if (text.indexOf(typed) === 0 || abbr.indexOf(typed) === 0) {
            e.preventDefault();
            items[n].focus();
            return;
          }
        }
      }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !menu.hidden) { e.preventDefault(); close(true, true); }
    });

    document.addEventListener('pointerdown', function (e) {
      if (!menu.hidden && !bar.contains(e.target)) close(false, false);
    });

    // Everything above is in place: the CSS fallback that opens the menu on
    // hover for a visitor without JavaScript can stand down.
    bar.setAttribute('data-js', '');
  }

  initTheme();
  initHead();
  markCurrentPage();
  initLangbar();
})();
