/* The tool page. Plain DOM, no framework. The editor component is optional: if
   editor.js did not load, both panes stay plain textareas. */
'use strict';

(function () {
  // The site may sit under a path prefix; the API is beside assets/, wherever that is.
  var API = new URL('../api/v1', document.currentScript.src).pathname;
  var MAX_BYTES = 2 * 1024 * 1024; // mirrors FORMATTER_MAX_BYTES
  var COPIED_MS = 1600;
  var EXT_TO_LANG = { css: 'css', js: 'js', mjs: 'js', cjs: 'js', html: 'html', htm: 'html' };
  var FILE_NAME = { css: 'style', js: 'app', html: 'index' };
  var PACKED = {
    css: '.card{display:grid;gap:.75rem;padding:24px;color:#123;background:rgba(255,255,255,.8);&:hover{color:red}@media (min-width:640px){width:calc(100% - 2rem)}}',
    js: 'export function basketTotal(t,o){let e=0;for(const o of t){e+=o.price*o.quantity}return e*(1+o)}',
    html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hello</title><style>body{margin:0;color:#123}</style></head><body><h1 class="title">Hello, world</h1></body></html>'
  };
  var EXAMPLE = {
    css: '/* A card with a hover state */\n.card {\n  display: grid;\n  gap: 0.75rem;\n  padding: 24px 24px 24px 24px;\n  color: #112233;\n  background: rgba(255, 255, 255, 0.80);\n\n  &:hover {\n    color: #ff0000;\n  }\n\n  @media (min-width: 640px) {\n    width: calc(100% - 2rem);\n  }\n}\n',
    js: '// Total price of a basket, tax included\nexport function basketTotal(items, taxRate) {\n  let total = 0;\n\n  for (const item of items) {\n    const price = item.price * item.quantity;\n    total += price;\n  }\n\n  return total * (1 + taxRate);\n}\n',
    html: '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8">\n    <title>  Hello  </title>\n    <style>\n      body { margin: 0; color: #112233; }\n    </style>\n  </head>\n  <body>\n    <!-- the greeting -->\n    <h1 class="title">Hello,   world</h1>\n  </body>\n</html>\n'
  };

  var $ = function (sel) { return document.querySelector(sel); };
  var tool = $('[data-tool]');
  var input = $('#input');
  var output = $('#output');
  var runBtn = $('[data-run]');
  var runLabel = $('[data-run-label]');
  var copyBtn = $('[data-copy]');
  var copyText = $('[data-copy-label]');
  var downloadBtn = $('[data-download]');
  var clearBtn = $('[data-clear]');
  var exampleBtn = $('[data-example]');
  var fileInput = $('[data-file]');
  var dropzone = $('[data-dropzone]');
  var stats = $('[data-stats]');
  var hush = $('[data-hush]');
  var msg = $('[data-msg]');
  var quota = $('[data-quota]');
  var indentPick = $('[data-drop="indent"]');
  var strings = $('[data-strings]').dataset;

  var pageLang = document.documentElement.lang || 'en';
  var encoder = new TextEncoder();
  var nf = new Intl.NumberFormat(pageLang, { maximumFractionDigits: 1 });
  var calm = matchMedia('(prefers-reduced-motion: reduce)');
  var narrow = matchMedia('(max-width: 760px)');

  var choice = { mode: 'minify', lang: 'css', indent: '2' };
  var fileName = '';
  var flight = null;   // AbortController of the request in progress
  var fresh = false;   // the output on screen belongs to the input on screen
  var copyTimer = 0;
  var copyLabel = copyText.textContent;

  function remember(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* private mode */ }
  }
  function recall(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function fill(template, token, value) { return template.split('{' + token + '}').join(value); }

  /* ---------- editors ---------- */

  var editors = { input: null, output: null };
  try {
    editors.input = window.FormatterEditor.attach(input, { language: choice.lang });
    editors.output = window.FormatterEditor.attach(output, { language: choice.lang, readOnly: true });
  } catch (e) {
    editors.input = editors.output = null;
  }

  function setText(which, text) {
    if (editors[which]) editors[which].setValue(text);
    else (which === 'input' ? input : output).value = text;
  }

  /* ---------- state on screen ---------- */

  function paint() {
    var has = output.value !== '';
    tool.classList.toggle('is-busy', Boolean(flight));
    tool.classList.toggle('is-stale', has && !fresh && !flight);
    // One warm button at a time: whatever is worth pressing next.
    runBtn.classList.toggle('is-hot', !fresh);
    copyBtn.classList.toggle('is-hot', fresh);
    copyBtn.disabled = downloadBtn.disabled = !has;
    clearBtn.hidden = input.value === '';
    exampleBtn.hidden = input.value !== '';
    runBtn.setAttribute('aria-busy', flight ? 'true' : 'false');
    runLabel.textContent = flight ? runBtn.dataset.runBusy
      : choice.mode === 'beautify' ? runBtn.dataset.runBeautify : runBtn.dataset.runMinify;
  }

  function say(text) {
    msg.textContent = text;
    msg.hidden = !text;
    hush.hidden = Boolean(text) || !stats.hidden;
    if (text) stats.hidden = true;
  }

  function fail(key, value, detail) {
    var text = strings['err' + key] || strings.errUnknown;
    if (value !== undefined) text = fill(text, 'seconds', value);
    fresh = false;
    say(detail ? text + ' ' + detail : text);
  }

  function formatBytes(n) {
    if (n < 1024) return nf.format(n) + ' B';
    if (n < 1024 * 1024) return nf.format(n / 1024) + ' kB';
    return nf.format(n / 1048576) + ' MB';
  }

  function showStats(data) {
    var grew = data.saved_bytes < 0;
    var percent = Math.abs(data.saved_percent);
    var largest = Math.max(data.input_bytes, data.output_bytes, 1);
    var pct = $('[data-stat="pct"]');
    var label = $('[data-stat-label]');
    var rodOut = $('[data-rod="out"]');

    msg.hidden = hush.hidden = true;
    stats.hidden = false;
    // Beautifying tidy code changes nothing worth a figure.
    pct.parentNode.style.visibility = data.saved_bytes === 0 ? 'hidden' : '';
    label.textContent = grew ? label.dataset.grew : label.dataset.saved;
    pct.textContent = (grew ? '+' : '') + nf.format(percent < 10 ? percent : Math.round(percent)) + '%';
    $('[data-stat="in"]').textContent = formatBytes(data.input_bytes);
    $('[data-stat="out"]').textContent = formatBytes(data.output_bytes);
    $('[data-stat="time"]').textContent = nf.format(data.duration_ms) + ' ms';

    // The figure and the gauge start as wide as the source and are pressed to
    // the result. Transitions, so a newer result takes over mid-way.
    pct.style.setProperty('--w', '125%');
    rodOut.style.width = (data.input_bytes / largest) * 100 + '%';
    void rodOut.offsetWidth;
    requestAnimationFrame(function () {
      $('[data-rod="in"]').style.width = (data.input_bytes / largest) * 100 + '%';
      rodOut.style.width = (data.output_bytes / largest) * 100 + '%';
      pct.style.setProperty('--w', (grew ? Math.min(151, 100 + percent * 0.6) : Math.max(25, 112 - percent * 1.15)) + '%');
    });
  }

  /* The allowance is worth a line only when it is about to run out. */
  function showQuota(headers) {
    var minute = Number(headers.get('X-RateLimit-Remaining-Minute') || Infinity);
    var day = Number(headers.get('X-RateLimit-Remaining-Day') || Infinity);
    var parts = [];
    if (minute <= 10) parts.push(fill(strings.quotaMinute, 'n', nf.format(minute)));
    if (day <= 100) parts.push(fill(strings.quotaDay, 'n', nf.format(day)));
    quota.hidden = !parts.length;
    $('[data-quota-value]').textContent = parts.join(', ');
  }

  /* ---------- the request ---------- */

  function wait(ms, signal) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(resolve, ms);
      signal.addEventListener('abort', function () { clearTimeout(timer); reject(signal.reason); });
    });
  }

  function send(url, source, signal, retried) {
    // Raw text, not JSON: escaping would push a file near 2 MB over the limit.
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: source, signal: signal })
      .then(function (res) {
        var retry = Number(res.headers.get('Retry-After')) || 0;
        // Two a second is easy to hit by flipping options; one short wait hides it.
        if (res.status === 429 && !retried && retry <= 1) {
          return wait(1050, signal).then(function () { return send(url, source, signal, true); });
        }
        return res;
      });
  }

  function run() {
    var source = input.value;
    if (flight) flight.abort();
    flight = null;
    if (!source.trim()) { fail('Empty'); paint(); input.focus(); return; }
    if (encoder.encode(source).length > MAX_BYTES) { fail('TooLarge'); paint(); return; }

    var mine = flight = new AbortController();
    var mode = choice.mode;
    var lang = choice.lang;
    paint();

    send(API + '/' + mode + '/' + lang + (mode === 'beautify' ? '?indent=' + choice.indent : ''), source, mine.signal)
      .then(function (res) {
        return res.json().then(function (data) {
          if (flight !== mine) return;
          flight = null;
          showQuota(res.headers);
          if (!res.ok) {
            var detail = data.errors && data.errors[0] && data.errors[0].detail;
            if (res.status === 429) fail('RateLimited', nf.format(Number(res.headers.get('Retry-After')) || 60));
            else if (res.status === 413) fail('TooLarge');
            else if (res.status === 422) fail('Invalid', undefined, detail);
            else fail('Unknown');
            return;
          }
          fresh = input.value === source;
          if (editors.output) {
            editors.output.setLanguage(lang);
            editors.output.setWrap(mode === 'minify');
          }
          setText('output', data.output);
          output.scrollTop = output.scrollLeft = 0;
          showStats(data);
          if (narrow.matches) $('.bar').scrollIntoView({ block: 'start', behavior: calm.matches ? 'auto' : 'smooth' });
        });
      })
      .catch(function () {
        if (flight !== mine) return; // replaced by a newer run
        flight = null;
        fail('Network');
      })
      .then(paint);
  }

  /* A changed option re-runs only what has already been run. */
  function rerun() {
    fresh = false;
    if (input.value.trim() && (output.value || flight)) run();
    else paint();
  }

  /* ---------- options ---------- */

  var modes = Array.prototype.slice.call(document.querySelectorAll('input[name="mode"]'));

  function syncCurl() {
    $('[data-curl-mode]').textContent = choice.mode;
    $('[data-curl-lang]').textContent = choice.lang;
    $('[data-curl-file]').textContent = FILE_NAME[choice.lang] + '.' + choice.lang;
  }

  function setMode(mode) {
    choice.mode = mode;
    modes.forEach(function (el) { el.checked = el.value === mode; });
    tool.dataset.mode = mode;
    indentPick.hidden = mode !== 'beautify';
    remember('formatter-mode', mode);
    syncCurl();
  }

  function setPick(name, value) {
    var root = $('[data-drop="' + name + '"]');
    var item = root.querySelector('[data-value="' + value + '"]');
    if (!item) return;
    choice[name] = value;
    root.querySelectorAll('[role="option"]').forEach(function (el) { el.setAttribute('aria-selected', String(el === item)); });
    var text = item.textContent.trim();
    // At headline size the long name would not fit beside the two verbs.
    root.querySelector('[data-drop-text]').textContent = value === 'js' ? 'JS' : text;
    var btn = root.querySelector('button');
    btn.setAttribute('aria-label', btn.dataset.label + ': ' + text);
    remember(name === 'lang' ? 'formatter-tab' : 'formatter-indent', value);
    if (name === 'lang' && editors.input) editors.input.setLanguage(value);
    syncCurl();
  }

  modes.forEach(function (el) {
    el.addEventListener('change', function () { setMode(el.value); rerun(); });
  });
  ['lang', 'indent'].forEach(function (name) {
    window.FormatterDrop($('[data-drop="' + name + '"]'), function (item) {
      if (item.dataset.value === choice[name]) return;
      setPick(name, item.dataset.value);
      rerun();
    });
  });

  /* What a pasted text is, or null when it is not obvious. */
  function detect(text) {
    var s = text.slice(0, 20000).replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (/^<(?:!doctype|!--|\?xml|[a-z][\w-]*[\s>/])/i.test(s)) return 'html';
    s = s.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
    if (/(?:^|[;{}\s(])(?:const|let|var|function|class|import|export|return|async|if|for)\s*[\s({]|=>|===|\)\s*;|^\s*["']use strict/m.test(s.replace(/@(?:import|media|supports|container)[^;{]*/g, '').replace(/[.#][\w-]+/g, ''))) return 'js';
    if (/^@(?:charset|import|media|font-face|layer|keyframes|supports|property|container)\b/m.test(s) || /[^{}=;()]*[^{}=;]*\{\s*(?:[-\w]+\s*:[^{}]*|[&.#a-z][^{};]*\{)/i.test(s)) return 'css';
    return null;
  }

  /* ---------- getting code in ---------- */

  function arrived(text, lang) {
    var known = lang || detect(text);
    if (known && known !== choice.lang) setPick('lang', known);
    fresh = false;
    run();
  }

  function loadFile(file) {
    if (!file) return;
    if (file.size > MAX_BYTES) { fail('TooLarge'); paint(); return; }
    var dot = file.name.lastIndexOf('.');
    file.text().then(function (text) {
      setText('input', text);
      fileName = file.name.slice(0, dot > 0 ? dot : undefined).replace(/\.min$/, '');
      arrived(text, EXT_TO_LANG[file.name.slice(dot + 1).toLowerCase()]);
    }).catch(function () { fail('Unknown'); paint(); });
  }

  input.addEventListener('paste', function () {
    var whole = input.selectionEnd - input.selectionStart === input.value.length;
    setTimeout(function () {
      if (!input.value.trim()) return;
      if (whole) { fileName = ''; input.scrollTop = 0; arrived(input.value); } else run();
    });
  });

  input.addEventListener('input', function () {
    fresh = false;
    if (flight) { flight.abort(); flight = null; }
    if (!msg.hidden) say('');
    paint();
  });

  exampleBtn.addEventListener('click', function () {
    fileName = '';
    var text = (choice.mode === 'beautify' ? PACKED : EXAMPLE)[choice.lang];
    setText('input', text);
    arrived(text, choice.lang);
  });

  clearBtn.addEventListener('click', function () {
    if (flight) { flight.abort(); flight = null; }
    fileName = '';
    fresh = false;
    setText('input', '');
    setText('output', '');
    stats.hidden = true;
    say('');
    paint();
    input.focus();
  });

  $('[data-open-file]').addEventListener('click', function () { fileInput.click(); });
  fileInput.addEventListener('change', function () {
    loadFile(fileInput.files[0]);
    fileInput.value = ''; // so the same file can be picked twice
  });

  // Counting enter and leave keeps the overlay from flickering as the pointer
  // crosses child elements.
  var depth = 0;
  function carriesFiles(e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') !== -1; }
  function setDrop(on) { if (!on) depth = 0; dropzone.classList.toggle('is-on', on); }
  addEventListener('dragenter', function (e) { if (carriesFiles(e)) { depth++; setDrop(true); } });
  addEventListener('dragover', function (e) { if (carriesFiles(e)) e.preventDefault(); });
  addEventListener('dragleave', function (e) { if (carriesFiles(e) && --depth <= 0) setDrop(false); });
  addEventListener('drop', function (e) {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    setDrop(false);
    loadFile(e.dataTransfer.files[0]);
  });

  /* ---------- getting code out ---------- */

  copyBtn.addEventListener('click', function () {
    var done = function () {
      copyText.textContent = copyBtn.dataset.copied;
      copyBtn.classList.add('is-done');
      clearTimeout(copyTimer);
      copyTimer = setTimeout(function () {
        copyText.textContent = copyLabel;
        copyBtn.classList.remove('is-done');
      }, COPIED_MS);
    };
    var legacy = function () {
      output.select();
      try { if (document.execCommand('copy')) done(); } catch (e) { /* no clipboard here */ }
      output.setSelectionRange(0, 0);
      copyBtn.focus();
    };
    if (navigator.clipboard) navigator.clipboard.writeText(output.value).then(done, legacy);
    else legacy();
  });

  downloadBtn.addEventListener('click', function () {
    var url = URL.createObjectURL(new Blob([output.value], { type: 'text/plain;charset=utf-8' }));
    var a = document.createElement('a');
    a.href = url;
    a.download = (fileName || FILE_NAME[choice.lang]) + (choice.mode === 'minify' ? '.min.' : '.') + choice.lang;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });

  runBtn.addEventListener('click', run);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); run(); }
  });
  if (/Mac|iPhone|iPad/.test(navigator.platform)) $('[data-run-kbd]').textContent = '⌘ ↵';

  /* ---------- start ---------- */

  setMode(recall('formatter-mode') === 'beautify' ? 'beautify' : 'minify');
  setPick('lang', EXT_TO_LANG[recall('formatter-tab')] || 'css');
  setPick('indent', recall('formatter-indent') || '2');
  paint();
  // A reload can bring the text back into the field without an input event.
  addEventListener('pageshow', paint);
})();
