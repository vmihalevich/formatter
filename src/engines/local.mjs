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

/* -------------------------------------------------------------------------
 * Minify
 * ---------------------------------------------------------------------- */

async function minifyCss(code) {
  const CleanCSS = await loadCleanCss();
  const result = new CleanCSS({
    // Level 1 only: whitespace, comments, trivial value shortening. Level 2
    // merges and reorders rules, which can change cascade behaviour, and the
    // output has to render the same page as the input, every time.
    level: 1,
    // Default is `['local']`, i.e. clean-css would resolve `@import` by
    // reading files off disk relative to cwd. Arbitrary CSS arrives here over
    // HTTP, so inlining is a file-disclosure vector: turn it off outright and
    // leave `@import` statements exactly as written.
    inline: ['none'],
    // No source file to be relative to, so URL rebasing could only corrupt
    // paths.
    rebase: false,
    returnPromise: false,
  }).minify(code);

  if (result.errors?.length) {
    throw fail('invalid', 'CSS could not be parsed', result.errors.join('; '));
  }

  const styles = result.styles ?? '';
  // clean-css almost never fills `errors`: it recovers from anything, files
  // the complaint under `warnings` and hands back whatever it salvaged. The
  // one signal worth acting on is salvaging *nothing* from a source that was
  // not merely comments and whitespace — that is a source it could not read,
  // and returning an empty box with a 200 would be the unhelpful answer.
  if (styles === '' && hasSubstance(code)) {
    throw fail(
      'invalid',
      'CSS could not be parsed',
      result.warnings?.length ? result.warnings.join('; ') : 'the source produced no output',
    );
  }
  return { output: styles };
}

/** True when the source is more than comments and whitespace. */
function hasSubstance(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '').trim() !== '';
}

async function minifyJs(code) {
  const { minify } = await loadTerser();
  let result;
  try {
    result = await minify(code, {
      // `ecma: 2020` lets terser emit modern syntax it would otherwise have
      // to expand; anything older costs bytes for no benefit here.
      ecma: 2020,
      compress: true,
      mangle: true,
      format: { comments: false },
      // Nowhere to serve a map from, and it would only bloat the response.
      sourceMap: false,
    });
  } catch (err) {
    throw fail('invalid', 'JavaScript could not be parsed', parserDetail(err));
  }
  if (typeof result.code !== 'string') {
    throw fail('invalid', 'JavaScript could not be minified', 'terser produced no output');
  }
  return { output: result.code };
}

async function minifyHtml(code) {
  const minify = await loadHtmlMinifier();
  try {
    const output = await minify(code, {
      // Collapse runs of whitespace, but keep one space where one space was:
      // `collapseInlineTagWhitespace` (which would delete the gap between
      // `<span>a</span> <span>b</span>`) stays off, so rendering is untouched.
      // `pre`, `textarea` and friends are protected by the minifier itself.
      collapseWhitespace: true,
      conservativeCollapse: false,
      collapseInlineTagWhitespace: false,
      preserveLineBreaks: false,

      removeComments: true,
      // e.g. `method="get"`, `type="text"` on an input — attributes whose
      // value is already the HTML default.
      removeRedundantAttributes: true,

      // Inline assets are worth minifying, with the same conservative
      // settings the standalone paths use.
      minifyCSS: { level: 1, inline: ['none'], rebase: false },
      minifyJS: { ecma: 2020, compress: true, mangle: true, format: { comments: false } },

      // Everything below is deliberately left at "keep the byte". Silently
      // changing a page is worse than saving fewer bytes:
      keepClosingSlash: true, // inline SVG really does need `<path/>` to self-close
      removeAttributeQuotes: false,
      removeOptionalTags: false,
      removeEmptyAttributes: false, // `class=""` can still be matched by CSS/JS
      collapseBooleanAttributes: false, // `disabled="disabled"` is read back by some scripts
      decodeEntities: false,
      useShortDoctype: false, // a doctype swap can flip the rendering mode
      sortAttributes: false, // gzip-only wins, and reordering breaks exact attribute matches
      sortClassName: false,
      // Surface a broken document as 422 rather than emitting mangled markup.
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
