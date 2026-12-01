/* Inlined into <head> by the build and run before the first paint: the palette
   has to be in place instead of flashing the wrong one, and a language redirect
   has to happen before anything is drawn rather than after.
   Storage throws in private mode, hence the try/catch around every access. */
(function () {
  var THEME_KEY = 'formatter-theme';
  var LANG_KEY = 'formatter-lang';
  var LANGS = ['en', 'ru', 'tr', 'pl', 'it', 'es', 'fr', 'de', 'uk', 'zh', 'ja', 'ko'];

  function store(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* private mode */ }
  }
  function read(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  /* ---------- theme ---------- */

  var pick = null;
  var q = new URLSearchParams(location.search).get('theme');
  if (q === 'dark' || q === 'light') {
    pick = q;
    store(THEME_KEY, q); // a shared ?theme= link sticks
  } else {
    var saved = read(THEME_KEY);
    if (saved === 'dark' || saved === 'light') pick = saved;
  }
  if (!pick) pick = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', pick);

  /* ---------- language ----------

     The rule, in order of authority:

       1. the address bar — opening /de/ is a choice, and it is remembered;
       2. what was chosen before — the switcher writes the same key;
       3. the browser's own languages, but only on a first visit.

     So the guess happens once, in the visitor's life rather than in a session,
     and every later visit lands where they last were. `?nolang` opts out, which
     is the escape hatch a shared link needs when the sender wants the recipient
     to see exactly the page they saw. */

  // The site's path prefix, written in by the build (seo.BASE).
  var BASE = '{{BASE}}';
  var path = location.pathname;
  if (path.indexOf(BASE + '/') === 0) path = path.slice(BASE.length);
  var segment = path.split('/')[1] || '';
  var pageLang = LANGS.indexOf(segment) > 0 ? segment : 'en';
  var explicit = pageLang !== 'en';

  if (explicit) {
    store(LANG_KEY, pageLang);
    return;
  }

  if (new URLSearchParams(location.search).has('nolang')) return;

  var want = read(LANG_KEY);

  if (!want) {
    // First visit. navigator.languages is ordered by preference; take the first
    // entry whose base language is one of ours. A region we do not carry (pt-BR)
    // simply does not match, and English is where they already are.
    var offered = navigator.languages || [navigator.language || 'en'];
    for (var i = 0; i < offered.length && !want; i++) {
      var base = String(offered[i]).toLowerCase().split('-')[0];
      if (LANGS.indexOf(base) !== -1) want = base;
    }
    if (!want) want = 'en';
    store(LANG_KEY, want);
  }

  if (want === 'en' || LANGS.indexOf(want) === -1) return;

  // /docs/ -> /de/docs/, / -> /de/. replace() rather than assign(): the page
  // being left was never really visited, and Back should leave the site.
  location.replace(BASE + '/' + want + path + location.search + location.hash);
})();
