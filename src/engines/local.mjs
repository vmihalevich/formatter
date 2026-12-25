/**
 * The formatters: every minify and beautify, called from the worker thread
 * (worker.mjs).
 *
 * Nothing heavy is imported at module load. This service idles most of the
 * time, so a process that only ever serves the static site must never pay for
 * terser: every formatter is pulled in with a dynamic `import()` inside the
 * function that needs it, and the resulting promise is cached in a
 * module-level variable so the second call costs a property read.
 *
 * Both entry points reject with an Error carrying `.kind`:
 *   'invalid'     — the source does not parse; the parser's message is `.detail`
 *   'unsupported' — no local implementation for that combination
 */

import { compactCss, CssSyntaxError } from './css-compact.mjs';

const LANGUAGES = new Set(['css', 'js', 'html']);

/** Build the Error shape the API layer maps onto 400/422 responses. */
function fail(kind, message, detail) {
  const err = new Error(message);
  err.kind = kind;
  if (detail !== undefined) err.detail = String(detail);
  return err;
}

/** A parser message is usually most useful with its line/column attached. */
function parserDetail(err) {
  const base = err?.message ?? String(err);
  if (typeof err?.line === 'number') {
    const col = typeof err.col === 'number' ? `,${err.col}` : '';
    return `${base} (${err.line}${col})`;
  }
  return base;
}

/* -------------------------------------------------------------------------
 * Lazy loaders. `??=` on a promise, not on the module: two concurrent first
 * calls then share one import instead of racing.
 * ---------------------------------------------------------------------- */

let cleanCssPromise;
function loadCleanCss() {
  // CommonJS constructor — under ESM it arrives as the default export.
  cleanCssPromise ??= import('clean-css').then((m) => m.default ?? m);
  return cleanCssPromise;
}

let terserPromise;
function loadTerser() {
  terserPromise ??= import('terser');
  return terserPromise;
}

let htmlMinifierPromise;
function loadHtmlMinifier() {
  htmlMinifierPromise ??= import('html-minifier-terser').then((m) => m.minify ?? m.default?.minify);
  return htmlMinifierPromise;
}

let beautifyPromise;
function loadBeautify() {
  beautifyPromise ??= import('js-beautify').then((m) => {
    // js-beautify is CommonJS and hangs `js`/`css`/`html` off a function it
    // exports as `module.exports`. cjs-module-lexer cannot see through that,
    // so under ESM the namespace holds only `default`. Read through both, in
    // case a future release ships real named exports.
    const api = m.default ?? m;
    const js = api?.js ?? m.js;
    const css = api?.css ?? m.css;
    const html = api?.html ?? m.html;
    if (!js || !css || !html) throw new Error('js-beautify: unexpected module shape');
    return { js, css, html };
  });
  return beautifyPromise;
}

/** Imports what a job will need, so the source does not wait for it. */
export async function preload(action, language) {
  if (action === 'beautify') await loadBeautify();
  else if (language === 'js') await loadTerser();
  else if (language === 'css') await loadCleanCss();
  else await Promise.all([loadHtmlMinifier(), loadCleanCss(), loadTerser()]);
}

/* -------------------------------------------------------------------------
 * Minify
 * ---------------------------------------------------------------------- */

/**
 * compactCss() keeps every token; clean-css then shortens values on top of it.
 * clean-css deletes what it does not know and at best leaves a warning, so its
 * result counts only for a sheet it read in full.
 */
async function shrinkCss(code) {
  const compact = compactCss(code);
  if (compact.nested) return compact.output;
  const CleanCSS = await loadCleanCss();
  const result = new CleanCSS({
    // Level 2 merges and reorders rules, which can change the cascade.
    level: 1,
    // The default resolves `@import` by reading local files: with CSS arriving
    // over HTTP that is a file-disclosure hole.
    inline: ['none'],
    // There is no source file for URLs to be relative to.
    rebase: false,
    returnPromise: false,
  }).minify(compact.output);
  return result.errors?.length || result.warnings?.length ? compact.output : result.styles;
}

async function minifyCss(code) {
  try {
    return { output: await shrinkCss(code) };
  } catch (err) {
    if (!(err instanceof CssSyntaxError)) throw err;
    throw fail('invalid', 'CSS could not be parsed', err.message);
  }
}

const TERSER = Object.freeze({
  // ecma 2020 lets terser emit modern syntax it would otherwise have to expand.
  ecma: 2020,
  compress: true,
  mangle: true,
  format: { comments: false },
  sourceMap: false,
});

async function shrinkJs(code, parse = {}) {
  const { minify } = await loadTerser();
  // terser writes into the options it is given, so each call gets its own copy.
  const options = (extra) => ({ ...TERSER, format: { ...TERSER.format }, parse: { ...parse, ...extra } });
  try {
    return (await minify(code, options())).code;
  } catch (err) {
    // Top-level await parses only as a module. Only the parser is told so:
    // top-level names stay as written.
    if (!/\bawait\b/.test(code)) throw err;
    return (await minify(code, options({ module: true }))).code;
  }
}

async function minifyJs(code) {
  let output;
  try {
    output = await shrinkJs(code);
  } catch (err) {
    throw fail('invalid', 'JavaScript could not be parsed', parserDetail(err));
  }
  if (typeof output !== 'string') {
    throw fail('invalid', 'JavaScript could not be minified', 'terser produced no output');
  }
  return { output };
}

/* Inside a page a style or a script that does not parse is left as written:
 * one bad inline handler is no reason to refuse the whole document. */

async function pageCss(text, type) {
  const [head, tail] = type === 'inline' ? ['*{', '}'] : type === 'media' ? ['@media ', '{a{top:0}}'] : ['', ''];
  try {
    const out = await shrinkCss(head + text + tail);
    return out.startsWith(head) && out.endsWith(tail) ? out.slice(head.length, out.length - tail.length) : text;
  } catch {
    return text;
  }
}

async function pageJs(text, inline) {
  // The `<!--` … `-->` wrapper that hid scripts from very old browsers.
  const start = /^\s*<!--.*/.exec(text);
  const code = start ? text.slice(start[0].length).replace(/\n\s*-->\s*$/, '') : text;
  try {
    return (await shrinkJs(code, { bare_returns: Boolean(inline) })).replace(/;$/, '');
  } catch {
    return text;
  }
}

async function minifyHtml(code) {
  const minify = await loadHtmlMinifier();
  try {
    const output = await minify(code, {
      // Runs of whitespace collapse to one space, and one space stays one space:
      // `collapseInlineTagWhitespace` would delete the gap between inline tags.
      collapseWhitespace: true,
      conservativeCollapse: false,
      collapseInlineTagWhitespace: false,
      preserveLineBreaks: false,

      removeComments: true,
      removeRedundantAttributes: true,

      minifyCSS: pageCss,
      minifyJS: pageJs,

      // Everything below keeps the byte: silently changing a page is worse
      // than saving less.
      keepClosingSlash: true, // inline SVG needs `<path/>` to self-close
      removeAttributeQuotes: false,
      removeOptionalTags: false,
      removeEmptyAttributes: false, // `class=""` can be matched by CSS and JS
      collapseBooleanAttributes: false, // `disabled="disabled"` is read back by some scripts
      decodeEntities: false,
      useShortDoctype: false, // a doctype swap can flip the rendering mode
      sortAttributes: false, // breaks exact attribute matches
      sortClassName: false,
      continueOnParseError: false,
    });
    return { output };
  } catch (err) {
    throw fail('invalid', 'HTML could not be parsed', parserDetail(err));
  }
}

/**
 * Minify locally.
 *
 * @param {'css'|'js'|'html'} language
 * @param {string} code
 * @returns {Promise<{ output: string }>}
 */
export async function minifyLocal(language, code) {
  const source = typeof code === 'string' ? code : String(code ?? '');
  switch (language) {
    case 'css':
      return minifyCss(source);
    case 'js':
      return minifyJs(source);
    case 'html':
      return minifyHtml(source);
    default:
      throw fail('unsupported', `No local minifier for language "${language}"`);
  }
}

/* -------------------------------------------------------------------------
 * Beautify
 * ---------------------------------------------------------------------- */

/** Shared js-beautify options; `indent` is 2 | 4 | 'tab'. */
function baseOptions(indent) {
  const tabs = indent === 'tab';
  return {
    // With tabs the size is still used for alignment maths, so give it a
    // sane width instead of 0.
    indent_size: tabs ? 4 : Number(indent) || 2,
    indent_with_tabs: tabs,
    // Keep the source paragraphs, but never a wall of blank lines — and a
    // minified file, which has none, comes back out compact.
    preserve_newlines: true,
    max_preserve_newlines: 1,
    // 0 disables wrapping. Re-flowing long lines is a formatting opinion, not
    // a readability win, and it can push string literals around.
    wrap_line_length: 0,
    end_with_newline: true,
  };
}

/**
 * Beautify locally.
 *
 * @param {'css'|'js'|'html'} language
 * @param {string} code
 * @param {{ indent?: 2|4|'tab' }} [options]
 * @returns {Promise<{ output: string }>}
 */
export async function beautifyLocal(language, code, { indent = 2 } = {}) {
  if (!LANGUAGES.has(language)) {
    throw fail('unsupported', `No local beautifier for language "${language}"`);
  }
  const source = typeof code === 'string' ? code : String(code ?? '');
  const beautify = await loadBeautify();
  const base = baseOptions(indent);

  try {
    if (language === 'js') {
      return {
        output: beautify.js(source, {
          ...base,
          brace_style: 'collapse',
          // Keep hand-formatted array literals readable instead of forcing
          // every element onto its own line.
          keep_array_indentation: true,
          space_after_anon_function: true,
          // Pass JSX / XML literals through untouched — without this they get
          // re-indented into something that no longer parses.
          e4x: true,
        }),
      };
    }

    if (language === 'css') {
      return {
        output: beautify.css(source, {
          ...base,
          selector_separator_newline: true,
          newline_between_rules: true,
        }),
      };
    }

    return {
      output: beautify.html(source, {
        ...base,
        // 'keep' leaves the relative indentation inside <script>/<style>
        // alone; 'normal' re-indents and mangles templates.
        indent_scripts: 'keep',
        indent_inner_html: false,
        // Nested beautifiers inherit the same indent so a page does not mix
        // two styles.
        js: { ...base, e4x: true },
        css: { ...base },
      }),
    };
  } catch (err) {
    // js-beautify is famously forgiving, so this is nearly unreachable — but
    // a throw here still means the source was not something it could read.
    throw fail('invalid', `${language.toUpperCase()} could not be formatted`, parserDetail(err));
  }
}
