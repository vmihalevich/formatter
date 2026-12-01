/* The tool page: the segmented controls, the two editors, the request, copy and
   download. Plain DOM on purpose — no framework, nothing fetched from anywhere,
   so the page is usable the moment the HTML lands. The editor component is
   optional: if editor.js did not load, both panes stay plain textareas. */
'use strict';

(function () {
  // The site may sit under a path prefix; the API is beside assets/, wherever that is.
  var API = new URL('../api/v1', document.currentScript.src).pathname;
  var MAX_BYTES = 2 * 1024 * 1024; // mirrors FORMATTER_MAX_BYTES; refuse locally
  var COPIED_MS = 1600;

  var $ = function (sel) { return document.querySelector(sel); };
  var input = $('#input');
  var output = $('#output');
  if (!input || !output) return;

  var tool = $('[data-tool]');
  var runBtn = $('[data-run]');
  var runLabel = $('.btn-run-label');
  var copyBtn = $('[data-copy]');
  var downloadBtn = $('[data-download]');
  var fileInput = $('[data-file]');
  var dropzone = $('[data-dropzone]');
  var indentGroup = $('[data-indent-group]');
  var statsEl = $('[data-stats]');
  var meterFill = $('[data-meter]');
  var deltaLabel = $('[data-stat-delta-label]');
  var msgEl = $('[data-msg]');
  var msgText = $('[data-msg-text]');
  var quotaEl = $('[data-quota]');
  var quotaValue = $('[data-quota-value]');
  var strings = ($('[data-strings]') || {}).dataset || {};

  var encoder = new TextEncoder();
  var nf = new Intl.NumberFormat(document.documentElement.lang || 'en');
  var busy = false;
  var copyTimer = 0;
  var copyText = copyBtn ? (copyBtn.querySelector('[data-copy-label]') || copyBtn) : null;
  var copyLabel = copyText ? copyText.textContent : ''; // captured before it can say "Copied"
  var paneOut = $('.pane-out');
  var freshTimer = 0;
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var EXT_TO_LANG = {
    css: 'css',
    js: 'js', mjs: 'js', cjs: 'js', jsx: 'js',
    html: 'html', htm: 'html'
  };


  /* ---------- radio state ---------- */

  function radios(name) {
    return Array.prototype.slice.call(document.querySelectorAll('input[name="' + name + '"]'));
  }

  function get(name) {
    var checked = document.querySelector('input[name="' + name + '"]:checked');
    return checked ? checked.value : '';
  }

  function set(name, value) {
    var el = document.querySelector('input[name="' + name + '"][value="' + value + '"]');
    if (el && !el.checked) { el.checked = true; return true; }
    return false;
  }

  function remember(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* private mode */ }
  }

  function recall(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  /* ---------- segmented controls ---------- */

  var segs = Array.prototype.slice.call(document.querySelectorAll('[data-seg]'));

  /* One indicator per group, moved by transform and width taken from the
     checked label's own box. Measuring beats arithmetic here: the labels are
     translated, so their widths differ per language and per font fallback. */
  function placeSeg(seg, animate) {
    var indicator = seg.querySelector('[data-seg-indicator]');
    var checked = seg.querySelector('input:checked');
    if (!indicator || !checked) return;

    var itemBox = checked.parentNode.getBoundingClientRect();
    if (!itemBox.width) return; // the group is hidden — nothing to measure yet

    var segBox = seg.getBoundingClientRect();
    var borderLeft = parseFloat(window.getComputedStyle(seg).borderLeftWidth) || 0;
    var x = itemBox.left - segBox.left - borderLeft;

    // Never slide on the first placement, or on a re-measure the visitor did
    // not ask for: the indicator would fly in from the left edge.
    var instant = !animate || !seg.classList.contains('is-ready');
    if (instant) seg.classList.add('is-instant');

    seg.style.setProperty('--seg-x', Math.round(x * 100) / 100 + 'px');
    seg.style.setProperty('--seg-w', Math.round(itemBox.width * 100) / 100 + 'px');
    seg.classList.add('is-ready');

    if (instant) {
      void seg.offsetWidth; // commit the jump before transitions come back
      seg.classList.remove('is-instant');
    }
  }

  function placeAll() {
    for (var i = 0; i < segs.length; i++) placeSeg(segs[i], false);
  }

  var placeFrame = 0;
  function schedulePlace() {
    if (placeFrame) return;
    placeFrame = requestAnimationFrame(function () { placeFrame = 0; placeAll(); });
  }

  function watchSegs() {
    // Bound on the group, not on each named radio set, so every segmented
    // control slides — language, mode and indent alike.
    for (var s = 0; s < segs.length; s++) {
      (function (seg) {
        seg.addEventListener('change', function () { placeSeg(seg, true); });
      })(segs[s]);
    }

    window.addEventListener('resize', schedulePlace);
    // Catches the font settling, a group being unhidden and any container
    // change — everything that moves a label without a click.
    if (window.ResizeObserver) {
      var ro = new ResizeObserver(schedulePlace);
      for (var i = 0; i < segs.length; i++) ro.observe(segs[i]);
    }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(schedulePlace).catch(function () { /* nothing to do */ });
    }
  }

  /* ---------- editors ---------- */

  var editors = { input: null, output: null };

  function attachEditors(language) {
    if (!window.FormatterEditor || typeof window.FormatterEditor.attach !== 'function') return;
    try {
      editors.input = window.FormatterEditor.attach(input, { language: language, readOnly: false });
      editors.output = window.FormatterEditor.attach(output, { language: language, readOnly: true });
    } catch (e) {
      // A broken component must not take the plain textareas down with it.
      editors.input = null;
      editors.output = null;
    }
  }

  function inputValue() { return editors.input ? editors.input.getValue() : input.value; }
  function outputValue() { return editors.output ? editors.output.getValue() : output.value; }

  function setInputValue(text) {
    if (editors.input) editors.input.setValue(text);
    else input.value = text;
  }

  function setOutputValue(text) {
    if (editors.output) editors.output.setValue(text);
    else output.value = text;
    output.scrollTop = 0;
    syncOutputActions();
  }

  function focusInput() {
    if (editors.input) editors.input.focus();
    else input.focus();
  }

  /* Copy and download have nothing to act on until a run succeeds; saying so is
     cheaper than a button that quietly does nothing. */
  function syncOutputActions() {
    var has = outputValue() !== '';
    if (copyBtn) copyBtn.disabled = !has;
    if (downloadBtn) downloadBtn.disabled = !has;
    if (paneOut) paneOut.classList.toggle('has-output', has);
  }

  function applyLanguage(value) {
    if (!set('lang', value)) return false;
    afterLanguageChange();
    // Setting .checked in script fires no change event, so the indicator has
    // to be told by hand here and only here.
    var group = $('[data-lang-group]');
    if (group) placeSeg(group, true);
    return true;
  }

  /* The chips in the pane heads read like file names: what goes in, and what
     the current mode turns it into. */
  function syncExt() {
    var lang = get('lang');
    var chipIn = $('[data-pane-ext="in"]');
    var chipOut = $('[data-pane-ext="out"]');
    if (chipIn) chipIn.textContent = '.' + lang;
    if (chipOut) chipOut.textContent = (get('mode') === 'beautify' ? '.' : '.min.') + lang;
  }

  function afterLanguageChange() {
    var lang = get('lang');
    syncExt();
    remember('formatter-tab', lang);
    if (editors.input) editors.input.setLanguage(lang);
    if (editors.output) editors.output.setLanguage(lang);
  }

  /* ---------- formatting helpers ---------- */

  function bytesOf(text) { return encoder.encode(text).length; }

  function formatBytes(n) {
    if (n < 1024) return nf.format(n) + ' B';
    if (n < 1024 * 1024) return nf.format(Math.round(n / 102.4) / 10) + ' kB';
    return nf.format(Math.round(n / 104857.6) / 10) + ' MB';
  }

  function fill(template, token, value) {
    return String(template || '').split('{' + token + '}').join(value);
  }

  /* ---------- messages ---------- */

  function showMessage(text) {
    if (!msgEl) return;
    if (msgText) msgText.textContent = text;
    else msgEl.textContent = text;
    if (!text) { msgEl.hidden = true; return; }
    // Replay the entrance when one error follows another, so a second failure
    // is visibly a second failure.
    msgEl.hidden = true;
    void msgEl.offsetWidth;
    msgEl.hidden = false;
  }

  function clearMessage() { showMessage(''); }

  function fail(key, replacement) {
    var text = strings['err' + key];
    if (replacement) text = fill(text, replacement.token, replacement.value);
    showMessage(text || strings.errUnknown || '');
  }

  /* ---------- run ---------- */

  function setBusy(state) {
    busy = state;
    if (tool) tool.classList.toggle('is-busy', state);
    if (!runBtn) return;
    runBtn.disabled = state;
    runBtn.setAttribute('aria-busy', state ? 'true' : 'false');
    var label = state
      ? runBtn.dataset.runBusy
      : (get('mode') === 'beautify' ? runBtn.dataset.runBeautify : runBtn.dataset.runMinify);
    if (runLabel) runLabel.textContent = label;
    else runBtn.textContent = label;
  }

  function syncMode() {
    var beautify = get('mode') === 'beautify';
    if (indentGroup) {
      var appearing = beautify && indentGroup.hidden;
      indentGroup.hidden = !beautify;
      if (appearing) {
        indentGroup.classList.add('control-enter');
        setTimeout(function () { indentGroup.classList.remove('control-enter'); }, 260);
        schedulePlace(); // the group only has a box now that it is shown
      }
    }
    syncExt();
    if (!busy) setBusy(false); // rewrites the run label for the new mode
  }

  function statusToKey(status) {
    if (status === 400) return 'Empty';
    if (status === 413) return 'TooLarge';
    if (status === 422) return 'Invalid';
    if (status === 429) return 'RateLimited';
    return 'Unknown';
  }

  function renderStats(data, fallbackIn, fallbackOut, elapsed) {
    if (!statsEl) return;
    var inBytes = typeof data.input_bytes === 'number' ? data.input_bytes : fallbackIn;
    var outBytes = typeof data.output_bytes === 'number' ? data.output_bytes : fallbackOut;
    var delta = typeof data.saved_bytes === 'number' ? data.saved_bytes : inBytes - outBytes;
    var percent = typeof data.saved_percent === 'number'
      ? data.saved_percent
      : (inBytes ? Math.round((delta / inBytes) * 1000) / 10 : 0);
    var ms = typeof data.duration_ms === 'number' ? data.duration_ms : elapsed;

    countUp(statsEl.querySelector('[data-stat="pct"]'), Math.abs(percent));
    statsEl.querySelector('[data-stat="delta"]').textContent = formatBytes(Math.abs(delta));
    statsEl.querySelector('[data-stat="in"]').textContent = formatBytes(inBytes);
    statsEl.querySelector('[data-stat="out"]').textContent = formatBytes(outBytes);
    statsEl.querySelector('[data-stat="time"]').textContent = nf.format(Math.round(ms)) + ' ms';

    // The bar is the output measured against whichever of the two is bigger:
    // short after a minify, full after a beautify that grew the file.
    if (meterFill) {
      var largest = Math.max(inBytes, outBytes);
      meterFill.style.width = (largest ? Math.min(100, (outBytes / largest) * 100) : 0) + '%';
    }

    // Beautifying grows the file; the label has to say so rather than report a
    // negative saving.
    if (deltaLabel) {
      deltaLabel.textContent = delta < 0 ? deltaLabel.dataset.grew : deltaLabel.dataset.saved;
    }
    statsEl.hidden = false;
  }

  /* The headline figure rolls up to its value, so a new result reads as new
     even when it lands on the same number. */
  var countFrame = 0;
  function countUp(el, target) {
    if (!el) return;
    cancelAnimationFrame(countFrame);
    var pct1 = new Intl.NumberFormat(document.documentElement.lang || 'en', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    var show = function (v) { el.textContent = (target % 1 ? pct1.format(v) : nf.format(Math.round(v))) + '%'; };
    if (reduceMotion || !window.requestAnimationFrame) { el.textContent = nf.format(target) + '%'; return; }
    var t0 = performance.now();
    var step = function (now) {
      var k = Math.min(1, (now - t0) / 320);
      show(target * (1 - Math.pow(1 - k, 3)));
      if (k < 1) countFrame = requestAnimationFrame(step);
      else el.textContent = nf.format(target) + '%';
    };
    countFrame = requestAnimationFrame(step);
  }

  function flashOutput() {
    if (!paneOut) return;
    paneOut.classList.remove('is-fresh');
    void paneOut.offsetWidth; // replay on every run
    paneOut.classList.add('is-fresh');
    clearTimeout(freshTimer);
    freshTimer = setTimeout(function () { paneOut.classList.remove('is-fresh'); }, 700);
  }

  function readQuota(headers) {
    var minute = Number(headers.get('X-RateLimit-Remaining-Minute'));
    var day = Number(headers.get('X-RateLimit-Remaining-Day'));
    if (Number.isFinite(minute) && headers.get('X-RateLimit-Remaining-Minute') !== null) {
      showQuota(minute, Number.isFinite(day) ? day : null);
      return true;
    }
    return false;
  }

  function showQuota(minute, day) {
    if (!quotaEl || !quotaValue) return;
    var parts = [];
    if (minute !== null && minute !== undefined) parts.push(fill(strings.quotaMinute, 'n', nf.format(minute)));
    if (day !== null && day !== undefined) parts.push(fill(strings.quotaDay, 'n', nf.format(day)));
    if (!parts.length) return;
    quotaValue.textContent = parts.join(' · ');
    quotaEl.hidden = false;
  }

  function remainingIn(payload, window) {
    if (!payload || typeof payload !== 'object') return null;
    var candidates = [
      payload[window],
      payload.remaining && payload.remaining[window],
      payload.limits && payload.limits[window],
      payload.windows && payload.windows[window]
    ];
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (typeof c === 'number') return c;
      if (c && typeof c === 'object') {
        if (typeof c.remaining === 'number') return c.remaining;
        if (typeof c.left === 'number') return c.left;
      }
    }
    return null;
  }

  /* The limits endpoint never spends a request, so it is safe to ask after a
     run — but only when the response headers did not already say. */
  function fetchLimits() {
    fetch(API + '/limits', { headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (payload) {
        var minute = remainingIn(payload, 'minute');
        var day = remainingIn(payload, 'day');
        if (minute !== null || day !== null) showQuota(minute, day);
      })
      .catch(function () { /* the quota line is a nicety; silence is fine */ });
  }

  function run() {
    if (busy) return;
    var source = inputValue();
    if (!source.trim()) { fail('Empty'); focusInput(); return; }

    var inBytes = bytesOf(source);
    if (inBytes > MAX_BYTES) { fail('TooLarge'); return; }

    var mode = get('mode');
    var lang = get('lang');
    var url = API + '/' + mode + '/' + lang + (mode === 'beautify' ? '?indent=' + encodeURIComponent(get('indent')) : '');
    var started = performance.now();

    clearMessage();
    setBusy(true);

    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ input: source })
    }).then(function (res) {
      var quotaKnown = readQuota(res.headers);
      return res.json().catch(function () { return null; }).then(function (payload) {
        if (!res.ok) {
          if (res.status === 429) {
            var retry = res.headers.get('Retry-After');
            fail('RateLimited', { token: 'seconds', value: nf.format(Number(retry) || 60) });
          } else {
            fail(statusToKey(res.status));
          }
          if (!quotaKnown) fetchLimits();
          return;
        }
        if (!payload || typeof payload.output !== 'string') { fail('Unknown'); return; }
        setOutputValue(payload.output);
        renderStats(payload, inBytes, bytesOf(payload.output), performance.now() - started);
        if (statsEl) statsEl.classList.toggle('is-grew', payload.saved_bytes < 0);
        flashOutput();
        if (!quotaKnown) fetchLimits();
      });
    }).catch(function () {
      fail('Network');
    }).then(function () {
      setBusy(false);
    });
  }

  /* ---------- input actions ---------- */

  function loadFile(file) {
    if (!file) return;
    if (file.size > MAX_BYTES) { fail('TooLarge'); return; }
    var ext = (file.name.split('.').pop() || '').toLowerCase();
    if (EXT_TO_LANG[ext]) applyLanguage(EXT_TO_LANG[ext]);
    file.text().then(function (text) {
      setInputValue(text);
      clearMessage();
      focusInput();
    }).catch(function () { fail('Unknown'); });
  }

  function copyOutput() {
    if (!copyBtn) return;
    var text = outputValue();
    if (!text) return;

    var done = function () {
      copyText.textContent = copyBtn.dataset.copied;
      copyBtn.classList.add('is-done');
      clearTimeout(copyTimer); // never leave the button stuck on "Copied"
      copyTimer = setTimeout(function () {
        copyText.textContent = copyLabel;
        copyBtn.classList.remove('is-done');
      }, COPIED_MS);
    };

    var legacy = function () {
      // Older browsers, and any context where the clipboard API is blocked.
      output.removeAttribute('readonly');
      output.select();
      try { document.execCommand('copy'); done(); } catch (e) { /* nothing else to try */ }
      output.setAttribute('readonly', '');
      output.setSelectionRange(0, 0);
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, legacy);
    } else {
      legacy();
    }
  }

  function download() {
    var text = outputValue();
    if (!text) return;
    var url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    var a = document.createElement('a');
    a.href = url;
    a.download = 'formatted.' + get('lang');
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /* ---------- wiring ---------- */

  radios('lang').forEach(function (el) {
    el.addEventListener('change', afterLanguageChange);
  });

  radios('mode').forEach(function (el) {
    el.addEventListener('change', function () {
      remember('formatter-mode', el.value);
      syncMode();
    });
  });

  if (runBtn) runBtn.addEventListener('click', run);
  if (copyBtn) copyBtn.addEventListener('click', copyOutput);
  if (downloadBtn) downloadBtn.addEventListener('click', download);

  var clearBtn = $('[data-clear]');
  if (clearBtn) clearBtn.addEventListener('click', function () {
    setInputValue('');
    setOutputValue('');
    if (statsEl) statsEl.hidden = true;
    if (meterFill) meterFill.style.width = '0%';
    clearMessage();
    focusInput();
  });

  var openBtn = $('[data-open-file]');
  if (openBtn && fileInput) {
    openBtn.addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function () {
      loadFile(fileInput.files && fileInput.files[0]);
      fileInput.value = ''; // so the same file can be picked twice
    });
  }

  // Drag and drop over the whole page. Counting enter/leave avoids the overlay
  // flickering as the pointer crosses child elements.
  var dragDepth = 0;
  function setDrop(state) { if (dropzone) dropzone.hidden = !state; }

  window.addEventListener('dragenter', function (e) {
    if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') === -1) return;
    dragDepth++;
    setDrop(true);
  });
  window.addEventListener('dragover', function (e) {
    if (dropzone && !dropzone.hidden) e.preventDefault();
  });
  window.addEventListener('dragleave', function () {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) setDrop(false);
  });
  window.addEventListener('drop', function (e) {
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    e.preventDefault();
    dragDepth = 0;
    setDrop(false);
    loadFile(e.dataTransfer.files[0]);
  });

  document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); }
  });

  /* ---------- start ---------- */

  // Restore first, attach second: the editors want the real language, not the
  // one that happened to be checked in the markup.
  var savedTab = recall('formatter-tab');
  if (savedTab) set('lang', savedTab);
  var savedMode = recall('formatter-mode');
  if (savedMode) set('mode', savedMode);

  var kbd = $('[data-run-kbd]');
  if (kbd && /Mac|iPhone|iPad/.test(navigator.platform || '')) kbd.textContent = '⌘ ↵';

  attachEditors(get('lang'));
  syncMode();
  syncOutputActions();
  placeAll();
  watchSegs();
})();
