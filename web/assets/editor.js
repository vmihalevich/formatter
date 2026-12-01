/* editor.js — the code editor component.

   window.FormatterEditor.attach(textarea, { language, readOnly })
     -> { setLanguage(lang), setValue(text), getValue(), focus(), destroy() }

   A <textarea> stays the source of truth. Selection, undo, IME, spell control,
   form semantics and every phone-keyboard behaviour survive because the element
   the browser knows how to edit is still an element the browser knows how to
   edit — all of which a contenteditable would throw away. The colours are
   painted by a <pre><code> lying underneath, and the textarea's own text is
   made transparent so the two layers read as one control.

   Everything here exists to keep those layers on the same pixel:

   - the code layer copies the textarea's computed font, size, letter-spacing,
     tab-size and padding at attach time, so any page CSS is followed rather
     than guessed at (and the padding it copies is border + padding, because
     the code layer is positioned against the textarea's border box);
   - the line-height is rounded to a whole pixel and written to both layers, so
     fractional line boxes cannot drift apart a hundred lines down;
   - the code layer is translated by the textarea's scrollLeft/scrollTop on
     every scroll, rather than being scrolled itself: a transform takes the
     fractional offset exactly, and cannot disagree about how far a scroll
     container is allowed to go.

   Two hard rules:

   - Everything that reaches the highlight layer is escaped first. It is built
     with innerHTML, so a file containing <script> must render as text, always.
   - Size is answered in two steps, because a pasted megabyte must never freeze
     the tab. Above MAX_CHARS the tokenisers are switched off and the component
     is a plain textarea with a small note. Above MAX_CHARS or MAX_LINES the
     content is not drawn at all: the textarea leaves the layout and a panel
     offers to show it anyway. The value never moves either way — the page goes
     on formatting, copying and downloading it in full.

   No dependency, no framework, nothing fetched: the CSP is default-src 'self'
   and this file is a few tens of kilobytes on purpose.

   Token classes map one to one onto the --syn-* tokens in tokens.css:
     sy-cm comment   sy-st string   sy-nu number   sy-kw keyword   sy-nm name
     sy-pr prop      sy-pu punct    sy-tg tag      sy-at attr      sy-vl value
   Plain text carries no span at all — it inherits --syn-plain, which keeps the
   generated HTML roughly the size of the source instead of a multiple of it.
*/
'use strict';

(function (window, document) {
  /* Past this many characters the editor degrades to a plain textarea. 100 KB
     of source is already an unusual paste; a megabyte is a denial of service
     against your own tab. */
  var MAX_CHARS = 100 * 1024;
  /* The second half of the same limit, for the shape the first half misses:
     many lines carrying few characters each. Measured in Chrome on this site's
     own CSS — highlighted render, which is what a file under the byte limit
     gets: 36 KB in 2 000 lines costs 87 ms, the same 36 KB in 200 lines costs
     71 ms, and 100 KB in 4 544 lines costs 153 ms. So a line box is real but
     modest, and 100 KB of ordinary code is already ~4 500 lines: a 2 000-line
     cap would fire on almost every real file long before the byte cap ever
     did, and would withhold beautifier output that renders in under a tenth of
     a second. 5 000 lines is the count that costs what 100 KB costs, which is
     the point of having both. */
  var MAX_LINES = 5000;
  var DEBOUNCE_MS = 30;
  var MAX_DEBOUNCE_MS = 250;
  /* A gutter for a file with more lines than this is scenery nobody reads, and
     the string would be larger than the file. */
  var MAX_GUTTER_LINES = 50000;

  /* English fallbacks, used only when the page passes nothing. Translated
     strings arrive as data-attributes on the textarea; editor.js never reads
     the dictionary itself.

     Three placeholders are substituted, so the copy cannot drift away from the
     constants above: {n} is this file's line count, {size} and {lines} are the
     two thresholds. A string that uses none of them is passed through as it is. */
  var TEXT = {
    plainNote: 'Highlighting is off — over {size}',
    hiddenTitle: 'Too large to show',
    hiddenNote: '{n} lines. Above {size} or {lines} lines the editor stops drawing the file, so the page stays responsive. It is still formatted, copied and downloaded in full.',
    hiddenShow: 'Show it anyway'
  };

  var LANGS = { css: 1, js: 1, html: 1 };

  /* ------------------------------------------------------------------ *
   * escaping
   * ------------------------------------------------------------------ */

  /* Three indexOf probes are cheaper than one callback replace, and most
     chunks of source contain none of the three characters. */
  function esc(s) {
    if (s.indexOf('&') !== -1) s = s.replace(/&/g, '&amp;');
    if (s.indexOf('<') !== -1) s = s.replace(/</g, '&lt;');
    if (s.indexOf('>') !== -1) s = s.replace(/>/g, '&gt;');
    return s;
  }

  function tok(out, cls, text) {
    out.push('<span class="', cls, '">', esc(text), '</span>');
  }

  /* ------------------------------------------------------------------ *
   * shared scanning helpers
   * ------------------------------------------------------------------ */

  var reWs = /[ \t\r\n\f]+/y;
  var reNonAscii = /[^\x00-\x7F]+/y;

  function skipWs(src, i) {
    var n = src.length, c;
    while (i < n) {
      c = src.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12) i++;
      else break;
    }
    return i;
  }

  function isDigit(c) { return c >= 48 && c <= 57; }

  function isNumStart(src, i) {
    var c = src.charCodeAt(i);
    if (isDigit(c)) return true;
    /* '.5' and, in CSS, '-5px' — but not '-webkit-' or '--custom'. */
    if (c === 46 || c === 43 || c === 45) return isDigit(src.charCodeAt(i + 1));
    return false;
  }

  /* A quoted run. An unterminated one stops at the end of its line rather than
     painting the rest of the file as a string — being wrong about one line is
     recoverable, being wrong about the file is not. A backslash swallows the
     next character, which also makes a line continuation work. */
  function readQuoted(src, i) {
    var q = src.charAt(i), n = src.length, j = i + 1, c;
    while (j < n) {
      c = src.charAt(j);
      if (c === '\\') { j += 2; continue; }
      if (c === q) return j + 1;
      if (c === '\n') return j;
      j++;
    }
    return n;
  }

  /* ------------------------------------------------------------------ *
   * CSS
   * ------------------------------------------------------------------ */

  var reCssComment = /\/\*[\s\S]*?(?:\*\/|$)/y;
  var reCssAt = /@[-\w]+/y;
  var reCssNum = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?:%|[A-Za-z]+)?/y;
  var reCssHex = /#[0-9a-fA-F]+/y;
  var reCssIdent = /-{0,2}[A-Za-z_][\w-]*/y;
  var reCssPseudo = /::?[-\w]+/y;
  var reCssBang = /![ \t]*[A-Za-z-]+/y;
  var reCssSelName = /[.#][-\w]+/y;
  var reCssPunct = /[,>+~*&/|^$!%=-]/y;

  /* At-rules whose block holds rules rather than declarations. Everything else
     (@font-face, @page, @property, @counter-style) holds declarations. */
  var CSS_NEST_AT = /^(?:media|supports|document|layer|container|scope|when|else|[-\w]*keyframes)$/;

  /* Is this colon opening a declaration value, or introducing a pseudo-class?
     The honest answer needs a look ahead: a declaration reaches ';' or '}'
     first, a selector reaches '{'. Bounded, because an unclosed block must not
     turn one keystroke into a scan of the whole file. */
  function cssColonIsDecl(src, i) {
    var stop = Math.min(src.length, i + 400), c;
    for (var j = i + 1; j < stop; j++) {
      c = src.charAt(j);
      if (c === ';' || c === '}') return true;
      if (c === '{') return false;
    }
    return true;
  }

  function cssTokens(src) {
    var out = [], n = src.length, i = 0;
    var mode = 'sel';          // sel | decl | val
    var stack = [];            // the mode to restore when a block closes
    var paren = 0, atNest = false, inAttr = false, attrEq = false;
    var guard, ch, m, e, j, cls;

    while (i < n) {
      guard = i;
      ch = src.charAt(i);

      if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f') {
        reWs.lastIndex = i; reWs.exec(src);
        out.push(src.slice(i, reWs.lastIndex));   // whitespace needs no escaping
        i = reWs.lastIndex; continue;
      }

      if (ch === '/' && src.charAt(i + 1) === '*') {
        reCssComment.lastIndex = i; m = reCssComment.exec(src);
        tok(out, 'sy-cm', m[0]); i = reCssComment.lastIndex; continue;
      }

      if (ch === '"' || ch === "'") {
        e = readQuoted(src, i);
        tok(out, 'sy-st', src.slice(i, e)); i = e; continue;
      }

      if (isNumStart(src, i)) {
        reCssNum.lastIndex = i; m = reCssNum.exec(src);
        if (m) { tok(out, 'sy-nu', m[0]); i = reCssNum.lastIndex; continue; }
      }

      if (ch === '@') {
        reCssAt.lastIndex = i; m = reCssAt.exec(src);
        if (m) {
          tok(out, 'sy-kw', m[0]);
          atNest = CSS_NEST_AT.test(m[0].slice(1).toLowerCase());
          i = reCssAt.lastIndex; continue;
        }
      }

      if (ch === '{') {
        stack.push(mode === 'val' ? 'decl' : mode);
        mode = (mode === 'sel' && atNest) ? 'sel' : 'decl';
        atNest = false; paren = 0; inAttr = false;
        tok(out, 'sy-pu', ch); i++; continue;
      }

      if (ch === '}') {
        mode = stack.length ? stack.pop() : 'sel';
        paren = 0; inAttr = false;
        tok(out, 'sy-pu', ch); i++; continue;
      }

      if (ch === ';') {
        if (mode === 'val') mode = 'decl';
        atNest = false;
        tok(out, 'sy-pu', ch); i++; continue;
      }

      if (ch === '(') { paren++; tok(out, 'sy-pu', ch); i++; continue; }
      if (ch === ')') { if (paren > 0) paren--; tok(out, 'sy-pu', ch); i++; continue; }
      if (ch === '[') { inAttr = true; attrEq = false; tok(out, 'sy-pu', ch); i++; continue; }
      if (ch === ']') { inAttr = false; tok(out, 'sy-pu', ch); i++; continue; }

      if (ch === ':') {
        if (mode === 'decl' && cssColonIsDecl(src, i)) {
          mode = 'val'; tok(out, 'sy-pu', ch); i++; continue;
        }
        if (mode === 'sel' && paren === 0) {
          reCssPseudo.lastIndex = i; m = reCssPseudo.exec(src);
          if (m) { tok(out, 'sy-kw', m[0]); i = reCssPseudo.lastIndex; continue; }
        }
        if (mode === 'decl') {
          /* A nested selector: '&:hover', 'a:first-child'. */
          reCssPseudo.lastIndex = i; m = reCssPseudo.exec(src);
          if (m) { tok(out, 'sy-kw', m[0]); i = reCssPseudo.lastIndex; continue; }
        }
        tok(out, 'sy-pu', ch); i++; continue;
      }

      if (mode === 'val') {
        if (ch === '#') {
          reCssHex.lastIndex = i; m = reCssHex.exec(src);
          if (m) { tok(out, 'sy-nu', m[0]); i = reCssHex.lastIndex; continue; }
        }
        if (ch === '!') {
          reCssBang.lastIndex = i; m = reCssBang.exec(src);
          if (m) { tok(out, 'sy-kw', m[0]); i = reCssBang.lastIndex; continue; }
        }
        reCssIdent.lastIndex = i; m = reCssIdent.exec(src);
        if (m) {
          if (src.charAt(reCssIdent.lastIndex) === '(') cls = 'sy-nm';
          else if (m[0].charAt(0) === '-' && m[0].charAt(1) === '-') cls = 'sy-nm';
          else cls = 'sy-vl';
          tok(out, cls, m[0]); i = reCssIdent.lastIndex; continue;
        }
      } else if (mode === 'decl') {
        if (ch === '.' || ch === '#') {
          reCssSelName.lastIndex = i; m = reCssSelName.exec(src);
          if (m) { tok(out, 'sy-nm', m[0]); i = reCssSelName.lastIndex; continue; }
        }
        reCssIdent.lastIndex = i; m = reCssIdent.exec(src);
        if (m) {
          j = skipWs(src, reCssIdent.lastIndex);
          if (src.charAt(j) === ':' && cssColonIsDecl(src, j)) cls = 'sy-pr';
          else if (src.charAt(j) === '(') cls = 'sy-nm';
          else cls = 'sy-tg';   // a nested rule's selector, not a property
          tok(out, cls, m[0]); i = reCssIdent.lastIndex; continue;
        }
      } else {
        if (ch === '.' || ch === '#') {
          reCssSelName.lastIndex = i; m = reCssSelName.exec(src);
          if (m) { tok(out, 'sy-nm', m[0]); i = reCssSelName.lastIndex; continue; }
        }
        reCssIdent.lastIndex = i; m = reCssIdent.exec(src);
        if (m) {
          if (inAttr) cls = attrEq ? 'sy-vl' : 'sy-at';
          /* Inside parentheses in a prelude we are in a media query:
             '(min-width: 640px)' is a property and a value, not a selector. */
          else if (paren > 0) cls = src.charAt(skipWs(src, reCssIdent.lastIndex)) === ':' ? 'sy-pr' : 'sy-vl';
          else cls = 'sy-tg';
          tok(out, cls, m[0]); i = reCssIdent.lastIndex; continue;
        }
      }

      if (ch === '=') { attrEq = true; tok(out, 'sy-pu', ch); i++; continue; }

      reCssPunct.lastIndex = i; m = reCssPunct.exec(src);
      if (m) { tok(out, 'sy-pu', m[0]); i = reCssPunct.lastIndex; continue; }

      reNonAscii.lastIndex = i; m = reNonAscii.exec(src);
      if (m) { out.push(esc(m[0])); i = reNonAscii.lastIndex; continue; }

      /* Nothing matched: emit one character and move on. The loop must always
         advance — a tokeniser that can stall is worse than one that is wrong. */
      if (i === guard) { out.push(esc(ch)); i++; }
    }
    return out.join('');
  }

  /* ------------------------------------------------------------------ *
   * JavaScript
   * ------------------------------------------------------------------ */

  function wordMap(list) {
    var o = Object.create(null), a = list.split(' ');
    for (var i = 0; i < a.length; i++) o[a[i]] = true;
    return o;
  }

  var JS_KW = wordMap(
    'async await break case catch class const continue debugger default delete do else ' +
    'export extends finally for function if import in instanceof let new of return ' +
    'static super switch this throw try typeof var void while with yield'
  );
  var JS_LIT = wordMap('true false null undefined NaN Infinity');
  /* After one of these a '/' opens a regular expression, never a division. */
  var JS_BEFORE_RE = wordMap('return typeof instanceof in of new delete void throw case do else yield await');
  var JS_NAMES_NEXT = wordMap('function class new extends');

  var reJsLine = /\/\/[^\n]*/y;
  var reJsBlock = /\/\*[\s\S]*?(?:\*\/|$)/y;
  var reJsNum = /0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*)?\.\d[\d_]*(?:[eE][+-]?\d+)?|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?n?/y;
  var reJsIdent = /[A-Za-z_$][\w$]*/y;
  var reJsPrivate = /#[A-Za-z_$][\w$]*/y;
  var reJsFlags = /[dgimsuvy]*/y;
  var reJsPunct = /(?:>>>=|\.\.\.|===|!==|\*\*=|<<=|>>=|>>>|&&=|\|\|=|\?\?=|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\+\+|--|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|\*\*|<<|>>|[-+*/%=<>!&|^~?:;,.(){}[\]])/y;

  /* Where the previous token leaves us, a '/' is either a regex or a divide.
     Getting it wrong is survivable in one direction only, which is why the
     regex reader below refuses to cross a newline. */
  function jsRegexOk(type, word) {
    if (!type) return true;
    if (type === 'pu') return !(word === ')' || word === ']' || word === '++' || word === '--');
    if (type === 'kw') return !!JS_BEFORE_RE[word];
    return false;
  }

  /* -1 when this was not a regular expression after all. A literal cannot
     contain a raw newline, so a misread division stops at the end of its line
     instead of eating the file. */
  function readRegex(src, i) {
    var n = src.length, j = i + 1, inClass = false, c;
    while (j < n) {
      c = src.charAt(j);
      if (c === '\\') { j += 2; continue; }
      if (c === '\n') return -1;
      if (inClass) { if (c === ']') inClass = false; }
      else if (c === '[') inClass = true;
      else if (c === '/') {
        reJsFlags.lastIndex = j + 1; reJsFlags.exec(src);
        return reJsFlags.lastIndex;
      }
      j++;
    }
    return -1;
  }

  /* One run of a template literal: from `i` up to the closing backtick or the
     next '${'. Called again after every matching '}', which is what makes
     nested `${`x${y}`}` come out right. */
  function scanTemplate(src, i) {
    var n = src.length, j = i, c;
    while (j < n) {
      c = src.charAt(j);
      if (c === '\\') { j += 2; continue; }
      if (c === '`') return { end: j + 1, expr: false };
      if (c === '$' && src.charAt(j + 1) === '{') return { end: j, expr: true };
      j++;
    }
    return { end: n, expr: false };
  }

  function jsTokens(src) {
    var out = [], n = src.length, i = 0;
    var braces = [];            // 'blk' or 'tpl' — which '}' returns to a template
    var pType = '', pWord = '';  // the previous significant token
    var guard, ch, m, e, t, w, cls, j, c2;

    if (src.charAt(0) === '#' && src.charAt(1) === '!') {
      e = src.indexOf('\n'); if (e === -1) e = n;
      tok(out, 'sy-cm', src.slice(0, e)); i = e;
    }

    while (i < n) {
      guard = i;
      ch = src.charAt(i);

      if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f') {
        reWs.lastIndex = i; reWs.exec(src);
        out.push(src.slice(i, reWs.lastIndex));
        i = reWs.lastIndex; continue;
      }

      if (ch === '/') {
        c2 = src.charAt(i + 1);
        /* Comments are tested before regexes and before division, which is
           also why '//' inside a string never gets here: the string reader
           consumed it. */
        if (c2 === '/') {
          reJsLine.lastIndex = i; m = reJsLine.exec(src);
          tok(out, 'sy-cm', m[0]); i = reJsLine.lastIndex;
          pType = 'cm'; continue;
        }
        if (c2 === '*') {
          reJsBlock.lastIndex = i; m = reJsBlock.exec(src);
          tok(out, 'sy-cm', m[0]); i = reJsBlock.lastIndex;
          pType = 'cm'; continue;
        }
        if (jsRegexOk(pType, pWord)) {
          e = readRegex(src, i);
          if (e !== -1) {
            tok(out, 'sy-st', src.slice(i, e)); i = e;
            pType = 'rx'; pWord = ''; continue;
          }
        }
      }

      if (ch === '"' || ch === "'") {
        e = readQuoted(src, i);
        tok(out, 'sy-st', src.slice(i, e)); i = e;
        pType = 'st'; pWord = ''; continue;
      }

      if (ch === '`') {
        t = scanTemplate(src, i + 1);
        tok(out, 'sy-st', src.slice(i, t.end)); i = t.end;
        if (t.expr) { tok(out, 'sy-pu', '${'); i += 2; braces.push('tpl'); pType = 'pu'; pWord = '{'; }
        else { pType = 'st'; pWord = ''; }
        continue;
      }

      if (isDigit(src.charCodeAt(i)) || (ch === '.' && isDigit(src.charCodeAt(i + 1)))) {
        reJsNum.lastIndex = i; m = reJsNum.exec(src);
        if (m) {
          tok(out, 'sy-nu', m[0]); i = reJsNum.lastIndex;
          pType = 'nu'; pWord = ''; continue;
        }
      }

      if (ch === '#') {
        reJsPrivate.lastIndex = i; m = reJsPrivate.exec(src);
        if (m) {
          tok(out, 'sy-pr', m[0]); i = reJsPrivate.lastIndex;
          pType = 'id'; pWord = m[0]; continue;
        }
      }

      reJsIdent.lastIndex = i; m = reJsIdent.exec(src);
      if (m) {
        w = m[0];
        if (JS_KW[w] || JS_LIT[w]) cls = 'sy-kw';
        /* 'from' is a keyword in one place only, and Array.from is everywhere
           else. A quote after it is the whole difference. */
        else if (w === 'from' && (c2 = src.charAt(skipWs(src, reJsIdent.lastIndex))) && (c2 === '"' || c2 === "'")) cls = 'sy-kw';
        else if (pType === 'kw' && JS_NAMES_NEXT[pWord]) cls = 'sy-nm';
        else if (pType === 'pu' && pWord === '.') cls = 'sy-pr';
        else {
          j = skipWs(src, reJsIdent.lastIndex);
          c2 = src.charAt(j);
          if (c2 === '(') cls = 'sy-nm';
          /* An object key, not a label and not the middle of a ternary. */
          else if (c2 === ':' && pType === 'pu' && (pWord === '{' || pWord === ',')) cls = 'sy-pr';
          else cls = '';
        }
        if (cls) tok(out, cls, w); else out.push(w);   // identifiers hold no &<>
        i = reJsIdent.lastIndex;
        pType = (JS_KW[w] || JS_LIT[w]) ? 'kw' : 'id'; pWord = w;
        continue;
      }

      reJsPunct.lastIndex = i; m = reJsPunct.exec(src);
      if (m) {
        w = m[0];
        if (w === '{') braces.push('blk');
        tok(out, 'sy-pu', w);
        i = reJsPunct.lastIndex;
        pType = 'pu'; pWord = w;
        if (w === '}' && braces.pop() === 'tpl') {
          t = scanTemplate(src, i);
          tok(out, 'sy-st', src.slice(i, t.end)); i = t.end;
          if (t.expr) { tok(out, 'sy-pu', '${'); i += 2; braces.push('tpl'); pType = 'pu'; pWord = '{'; }
          else { pType = 'st'; pWord = ''; }
        }
        continue;
      }

      reNonAscii.lastIndex = i; m = reNonAscii.exec(src);
      if (m) { out.push(esc(m[0])); i = reNonAscii.lastIndex; pType = 'id'; pWord = ''; continue; }

      if (i === guard) { out.push(esc(ch)); i++; }
    }
    return out.join('');
  }

  /* ------------------------------------------------------------------ *
   * HTML
   * ------------------------------------------------------------------ */

  var reHtmlTagName = /[A-Za-z][-\w:.]*/y;
  var reHtmlAttrName = /[^\s"'>/=]+/y;
  var reHtmlUnquoted = /[^\s>]+/y;
  var reHtmlEntity = /&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g;
  var reScriptEnd = /<\/script[\s>]/gi;
  var reStyleEnd = /<\/style[\s>]/gi;

  function htmlText(out, s) {
    if (!s) return;
    var last = 0, m;
    reHtmlEntity.lastIndex = 0;
    while ((m = reHtmlEntity.exec(s))) {
      if (m.index > last) out.push(esc(s.slice(last, m.index)));
      tok(out, 'sy-nu', m[0]);
      last = reHtmlEntity.lastIndex;
    }
    if (last < s.length) out.push(esc(s.slice(last)));
  }

  /* HTML attribute values may legally span lines, so a newline cannot end one.
     An unterminated quote stops at the end of its line all the same — the
     alternative is one stray quote colouring the rest of the document. */
  function readAttrValue(src, i) {
    var q = src.charAt(i), e = src.indexOf(q, i + 1);
    if (e !== -1) return e + 1;
    var nl = src.indexOf('\n', i + 1);
    return nl === -1 ? src.length : nl;
  }

  function isJsType(type) {
    return !type || /module|javascript|ecmascript|json|importmap/i.test(type);
  }

  /* Attributes up to the tag's '>'. Returns where it stopped, whether the tag
     was left open (so a <script> body follows) and the value of type=. */
  function htmlAttrs(out, src, i) {
    var n = src.length, m, ch, j, e, raw;
    var lastAttr = '', type = '', open = false, guard;

    while (i < n) {
      guard = i;
      ch = src.charAt(i);

      if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f') {
        reWs.lastIndex = i; reWs.exec(src);
        out.push(src.slice(i, reWs.lastIndex));
        i = reWs.lastIndex; continue;
      }
      if (ch === '>') { tok(out, 'sy-pu', '>'); i++; open = true; break; }
      if (ch === '/' && src.charAt(i + 1) === '>') { tok(out, 'sy-pu', '/>'); i += 2; break; }

      if (ch === '=') {
        tok(out, 'sy-pu', '='); i++;
        j = skipWs(src, i);
        if (j > i) { out.push(src.slice(i, j)); i = j; }
        ch = src.charAt(i);
        if (ch === '"' || ch === "'") {
          e = readAttrValue(src, i);
          raw = src.slice(i, e);
          tok(out, 'sy-vl', raw);
          if (lastAttr === 'type') type = raw.replace(/^["']|["']$/g, '');
          i = e;
        } else {
          reHtmlUnquoted.lastIndex = i; m = reHtmlUnquoted.exec(src);
          if (m) {
            tok(out, 'sy-vl', m[0]);
            if (lastAttr === 'type') type = m[0];
            i = reHtmlUnquoted.lastIndex;
          }
        }
        continue;
      }

      reHtmlAttrName.lastIndex = i; m = reHtmlAttrName.exec(src);
      if (m) {
        lastAttr = m[0].toLowerCase();
        tok(out, 'sy-at', m[0]);
        i = reHtmlAttrName.lastIndex; continue;
      }

      if (i === guard) { out.push(esc(ch)); i++; }
    }
    return { i: i, open: open, type: type };
  }

  function htmlTokens(src) {
    var out = [], n = src.length, i = 0;
    var lt, c1, m, r, name, closer, bodyEnd, body, end;

    while (i < n) {
      lt = src.indexOf('<', i);
      if (lt === -1) { htmlText(out, src.slice(i)); break; }
      if (lt > i) htmlText(out, src.slice(i, lt));
      i = lt;
      c1 = src.charAt(i + 1);

      if (c1 === '!') {
        if (src.substr(i + 2, 2) === '--') {
          end = src.indexOf('-->', i + 4);
          end = end === -1 ? n : end + 3;
          tok(out, 'sy-cm', src.slice(i, end)); i = end; continue;
        }
        if (src.substr(i + 2, 7) === '[CDATA[') {
          end = src.indexOf(']]>', i + 9);
          end = end === -1 ? n : end + 3;
          tok(out, 'sy-cm', src.slice(i, end)); i = end; continue;
        }
        end = src.indexOf('>', i);
        end = end === -1 ? n : end + 1;
        tok(out, 'sy-kw', src.slice(i, end)); i = end; continue;   // doctype
      }

      if (c1 === '/') {
        tok(out, 'sy-pu', '</'); i += 2;
        reHtmlTagName.lastIndex = i; m = reHtmlTagName.exec(src);
        if (m) { tok(out, 'sy-tg', m[0]); i = reHtmlTagName.lastIndex; }
        i = htmlAttrs(out, src, i).i;
        continue;
      }

      if ((c1 >= 'a' && c1 <= 'z') || (c1 >= 'A' && c1 <= 'Z')) {
        tok(out, 'sy-pu', '<'); i++;
        reHtmlTagName.lastIndex = i; m = reHtmlTagName.exec(src);
        name = m ? m[0].toLowerCase() : '';
        if (m) { tok(out, 'sy-tg', m[0]); i = reHtmlTagName.lastIndex; }
        r = htmlAttrs(out, src, i);
        i = r.i;

        /* A raw-text element: everything up to its close tag is another
           language, and handing it to that tokeniser costs one call. */
        if (r.open && (name === 'script' || name === 'style')) {
          closer = name === 'script' ? reScriptEnd : reStyleEnd;
          closer.lastIndex = i;
          m = closer.exec(src);
          bodyEnd = m ? m.index : n;
          body = src.slice(i, bodyEnd);
          if (body) {
            if (name === 'style') out.push(cssTokens(body));
            else if (isJsType(r.type)) out.push(jsTokens(body));
            else htmlText(out, body);
          }
          i = bodyEnd;
        }
        continue;
      }

      /* A bare '<' in prose: 'a < b' is text, not a tag. */
      out.push('&lt;'); i++;
    }
    return out.join('');
  }

  var TOKENISERS = { css: cssTokens, js: jsTokens, html: htmlTokens };

  /* A tokeniser bug must cost colour, never content: any throw falls back to
     the escaped source, which is exactly what the plain textarea would show. */
  function highlight(text, lang) {
    var fn = TOKENISERS[lang];
    if (!fn) return esc(text);
    try { return fn(text); } catch (e) { return esc(text); }
  }

  /* ------------------------------------------------------------------ *
   * the component
   * ------------------------------------------------------------------ */

  function countLines(s) {
    var n = 1, i = -1;
    while ((i = s.indexOf('\n', i + 1)) !== -1) n++;
    return n;
  }

  /* Grouped the way the page's own language groups numbers — the counts are the
     one part of a note editor.js fills in itself. */
  var numberFormat = null;
  function formatCount(n) {
    if (numberFormat === null) {
      try {
        numberFormat = new Intl.NumberFormat(document.documentElement.lang || undefined);
      } catch (e) { numberFormat = false; }
    }
    return numberFormat ? numberFormat.format(n) : String(n);
  }

  function fillLimits(s) {
    return String(s)
      .split('{size}').join(Math.round(MAX_CHARS / 1024) + ' KB')
      .split('{lines}').join(formatCount(MAX_LINES));
  }

  function normLang(lang) {
    lang = String(lang || '').toLowerCase();
    if (lang === 'javascript') lang = 'js';
    if (lang === 'htm') lang = 'html';
    return LANGS[lang] ? lang : 'css';
  }

  function attach(ta, opts) {
    if (!ta || ta.tagName !== 'TEXTAREA' || !ta.parentNode) return null;
    if (ta.__formatterEditor) {
      var live = ta.__formatterEditor;
      if (opts && opts.language) live.setLanguage(opts.language);
      return live;
    }
    opts = opts || {};

    var lang = normLang(opts.language || ta.getAttribute('data-language'));
    var wantGutter = opts.gutter !== false;

    /* Every string the component can show comes off the textarea, where the
       build has already localised it through data-i18n-attr. An option of the
       same name wins, and the English constant is only a last resort. */
    function str(name, attr, legacy) {
      return (opts.text && opts.text[name]) || ta.getAttribute(attr) ||
        (legacy ? ta.getAttribute(legacy) : null) || TEXT[name];
    }
    var textPlainNote = opts.largeNote || str('plainNote', 'data-plain-note', 'data-large-note');
    var textHiddenTitle = str('hiddenTitle', 'data-hidden-title');
    var textHiddenNote = str('hiddenNote', 'data-hidden-note');
    var textHiddenShow = str('hiddenShow', 'data-hidden-show');

    /* ---- DOM ---- */

    var wrap = document.createElement('div');
    wrap.className = 'fe';
    wrap.setAttribute('data-fe-lang', lang);

    var gutter = document.createElement('div');
    gutter.className = 'fe-gutter';
    gutter.setAttribute('aria-hidden', 'true');
    var gutterLines = document.createElement('div');
    gutterLines.className = 'fe-gutter-lines';
    gutter.appendChild(gutterLines);

    var bodyEl = document.createElement('div');
    bodyEl.className = 'fe-body';

    var pre = document.createElement('pre');
    pre.className = 'fe-hl';
    pre.setAttribute('aria-hidden', 'true');
    var code = document.createElement('code');
    code.className = 'fe-code';
    pre.appendChild(code);

    var note = document.createElement('p');
    note.className = 'fe-note';
    note.textContent = fillLimits(textPlainNote);
    note.hidden = true;

    /* What stands in for the file when it is too large to draw. It replaces the
       textarea rather than covering it: a multi-megabyte value that is still in
       the layout is still being laid out, which is the cost we are refusing. */
    var panel = document.createElement('div');
    panel.className = 'fe-panel';
    panel.setAttribute('aria-live', 'polite');
    var panelTitle = document.createElement('p');
    panelTitle.className = 'fe-panel-title';
    panelTitle.textContent = textHiddenTitle;
    var panelNote = document.createElement('p');
    panelNote.className = 'fe-panel-note';
    var showBtn = document.createElement('button');
    showBtn.type = 'button';
    showBtn.className = 'fe-show';
    showBtn.textContent = textHiddenShow;
    panel.appendChild(panelTitle);
    panel.appendChild(panelNote);
    panel.appendChild(showBtn);

    ta.parentNode.insertBefore(wrap, ta);
    bodyEl.appendChild(pre);
    bodyEl.appendChild(ta);      // the textarea moves in; it is never recreated
    bodyEl.appendChild(panel);
    if (wantGutter) wrap.appendChild(gutter);
    wrap.appendChild(bodyEl);
    wrap.appendChild(note);

    ta.classList.add('fe-input');
    if (opts.readOnly === true) ta.readOnly = true;
    if (ta.readOnly) wrap.classList.add('is-readonly');

    /* ---- metrics ---- */

    var savedLineHeight = ta.style.lineHeight;
    var plain = false, withheld = false, revealed = false;
    var lastCount = -1, lastDigits = -1;
    /* The textarea's height as of the last render that actually drew something,
       and the CSS min-height to fall back on when there has not been one. */
    var lastHeight = 0, fallbackHeight = '';

    /* The two layers must agree about every property that decides where a
       character lands. Reading them off the textarea rather than declaring
       them here means page CSS wins and the layers still match. */
    function syncMetrics() {
      var cs = window.getComputedStyle(ta);
      var padT = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
      var padR = (parseFloat(cs.borderRightWidth) || 0) + (parseFloat(cs.paddingRight) || 0);
      var padB = (parseFloat(cs.borderBottomWidth) || 0) + (parseFloat(cs.paddingBottom) || 0);
      var padL = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);

      /* Round the line box to a whole pixel and write it to both layers.
         13px x 1.65 = 21.45px, and two independently laid-out boxes are free
         to round that differently; a hundred lines down that is a visible
         drift. An integer cannot drift. */
      var lh = parseFloat(cs.lineHeight);
      var lhValue = lh > 0 ? Math.round(lh) + 'px' : cs.lineHeight;
      if (lh > 0) ta.style.lineHeight = lhValue;

      var s = code.style;
      s.padding = padT + 'px ' + padR + 'px ' + padB + 'px ' + padL + 'px';
      s.fontFamily = cs.fontFamily;
      s.fontSize = cs.fontSize;
      s.fontWeight = cs.fontWeight;
      s.fontStyle = cs.fontStyle;
      s.letterSpacing = cs.letterSpacing;
      s.wordSpacing = cs.wordSpacing;
      s.lineHeight = lhValue;
      if (cs.tabSize) { s.tabSize = cs.tabSize; s.MozTabSize = cs.tabSize; }

      /* Resolved from the page's own rule (a clamp, usually), and free: no
         layout is needed to compute a length. */
      fallbackHeight = cs.minHeight && cs.minHeight !== 'auto' ? cs.minHeight : '';

      /* The gutter's own width is measured in ch, so it needs the code's font
         too — not only the element that holds the numbers. */
      gutter.style.fontFamily = cs.fontFamily;
      gutter.style.fontSize = cs.fontSize;

      var g = gutterLines.style;
      g.paddingTop = padT + 'px';
      g.paddingBottom = padB + 'px';
      g.fontFamily = cs.fontFamily;
      g.fontSize = cs.fontSize;
      g.letterSpacing = cs.letterSpacing;
      g.lineHeight = lhValue;
    }

    /* ---- painting ---- */

    function syncScroll() {
      var x = ta.scrollLeft, y = ta.scrollTop;
      /* Translate rather than scroll: the offset is taken exactly, including
         its fraction, and no second scroll container can disagree about how
         far it is allowed to go. */
      code.style.transform = 'translate(' + (-x) + 'px,' + (-y) + 'px)';
      gutterLines.style.transform = 'translateY(' + (-y) + 'px)';
    }

    function updateGutter(count) {
      if (!wantGutter) return;
      if (count === lastCount) return;
      lastCount = count;
      var cap = count > MAX_GUTTER_LINES ? MAX_GUTTER_LINES : count;
      var parts = new Array(cap);
      for (var k = 0; k < cap; k++) parts[k] = k + 1;
      gutterLines.textContent = parts.join('\n');
      var digits = String(cap).length;
      if (digits !== lastDigits) {
        lastDigits = digits;
        wrap.style.setProperty('--fe-digits', digits);
      }
    }

    function setPlain(state) {
      if (plain === state) return;
      plain = state;
      wrap.classList.toggle('is-plain', state);
      note.hidden = !state;
      if (state) code.textContent = '';
    }

    function setWithheld(state, lines) {
      if (withheld !== state) {
        /* The panel takes over the height the textarea had, so swapping them
           does not move the page. That height is remembered from the last
           ordinary render — asking the textarea for it here would force a
           layout of the very megabytes this mode exists to avoid laying out,
           which is a 2.3-second answer to a 5 MB paste. */
        if (state) panel.style.minHeight = lastHeight > 0 ? lastHeight + 'px' : fallbackHeight;
        withheld = state;
        wrap.classList.toggle('is-withheld', state);
      }
      if (state) {
        panelNote.textContent = fillLimits(textHiddenNote).split('{n}').join(formatCount(lines));
      }
    }

    var lastText = null, lastRenderMs = 0;

    function render(force) {
      var text = ta.value;
      var changed = text !== lastText;
      /* Both the input event and a direct value assignment can arrive for the
         same change; repainting 100 KB twice for it is pure loss. */
      if (!force && !changed) return;
      /* A new value earns a new decision: "show it anyway" is about the file in
         front of you, not about this editor forever. */
      if (changed) revealed = false;
      lastText = text;

      var started = window.performance ? performance.now() : 0;
      var lines = countLines(text);
      /* One budget, two ways of spending it: characters and line boxes both
         cost layout, and either alone can make a paste unusable. */
      var over = text.length > MAX_CHARS || lines > MAX_LINES;

      setWithheld(over && !revealed, lines);
      setPlain(over && !withheld);

      if (withheld) {
        /* Nothing is drawn and nothing is counted: the value stays in the
           textarea, where the page can still format, copy and download it. */
        code.textContent = '';
        gutterLines.textContent = '';
        lastCount = -1;
        if (started) lastRenderMs = performance.now() - started;
        return;
      }

      if (!plain) {
        /* The trailing newline gives the last line of the source a line box of
           its own, the way the textarea has one; without it a file ending in a
           newline is one line short on the painted layer. */
        code.innerHTML = highlight(text, lang) + '\n';
      }
      updateGutter(lines);
      syncScroll();   // reads scrollLeft, so the layout of what we just wrote lands here
      /* Layout has just been flushed by the line above, so this costs nothing,
         and it is the only place the height can be read for free. */
      lastHeight = ta.offsetHeight;
      if (started) lastRenderMs = performance.now() - started;
    }

    function onShow() {
      revealed = true;
      renderNow();
      ta.focus();
    }
    showBtn.addEventListener('click', onShow);

    /* ---- scheduling ---- */

    var inputTimer = 0, scrollFrame = 0, resizeTimer = 0, suppress = false;

    /* Trailing, and self-adjusting. While the keys keep coming there is nothing
       worth painting; and on a large document, where a repaint costs more than
       the debounce, a leading-edge timer would hand the main thread a queue of
       renders it can never catch up with. The delay grows to the cost of the
       last one, so a 100 KB file re-colours at about half duty instead of
       taking the tab with it. */
    function schedule() {
      if (inputTimer) window.clearTimeout(inputTimer);
      var delay = lastRenderMs > DEBOUNCE_MS ? Math.min(lastRenderMs, MAX_DEBOUNCE_MS) : DEBOUNCE_MS;
      inputTimer = window.setTimeout(function () {
        inputTimer = 0;
        render();
      }, delay);
    }

    function renderNow() {
      if (inputTimer) { window.clearTimeout(inputTimer); inputTimer = 0; }
      render(true);
    }

    function onInput() { if (!suppress) schedule(); }

    function onScroll() {
      if (scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(function () {
        scrollFrame = 0;
        syncScroll();
      });
    }

    function onResize() {
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(function () {
        resizeTimer = 0;
        syncMetrics();   // the font size changes at the narrow breakpoint
        syncScroll();
      }, 120);
    }

    ta.addEventListener('input', onInput);
    ta.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);

    /* The page is free to assign textarea.value directly — this is a textarea,
       after all — so the assignment itself has to reach the highlighter.
       Proxying the prototype's own accessor keeps every other behaviour of the
       property intact, and destroy() drops the shadow. */
    var valueDesc = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
    var hooked = false;
    if (valueDesc && valueDesc.get && valueDesc.set) {
      try {
        Object.defineProperty(ta, 'value', {
          configurable: true,
          enumerable: true,
          get: function () { return valueDesc.get.call(this); },
          set: function (v) { valueDesc.set.call(this, v); schedule(); }
        });
        hooked = true;
      } catch (e) { /* a frozen element: the input event still covers typing */ }
    }

    syncMetrics();
    renderNow();

    /* ---- the returned handle ---- */

    var api = {
      setLanguage: function (next) {
        var norm = normLang(next);
        if (norm === lang) return;
        lang = norm;
        wrap.setAttribute('data-fe-lang', lang);
        renderNow();
      },
      setValue: function (text) {
        ta.value = text == null ? '' : String(text);
        renderNow();
        /* The page listens for input on the textarea for its own state; a
           programmatic write has to look like any other change. */
        suppress = true;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        suppress = false;
      },
      getValue: function () { return ta.value; },
      focus: function () { ta.focus(); },
      refresh: function () { syncMetrics(); renderNow(); },
      get language() { return lang; },
      get element() { return ta; },
      destroy: function () {
        if (inputTimer) window.clearTimeout(inputTimer);
        if (resizeTimer) window.clearTimeout(resizeTimer);
        if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
        ta.removeEventListener('input', onInput);
        ta.removeEventListener('scroll', onScroll);
        window.removeEventListener('resize', onResize);
        showBtn.removeEventListener('click', onShow);
        if (hooked) { try { delete ta.value; } catch (e) { /* nothing to undo */ } }
        ta.classList.remove('fe-input');
        ta.style.lineHeight = savedLineHeight;
        if (!ta.getAttribute('style')) ta.removeAttribute('style');
        wrap.parentNode.insertBefore(ta, wrap);   // a plain textarea, where it was
        wrap.parentNode.removeChild(wrap);
        delete ta.__formatterEditor;
      }
    };

    ta.__formatterEditor = api;
    return api;
  }

  window.FormatterEditor = {
    attach: attach,
    /* Exposed so the page can tell the same story about the same number. */
    limit: MAX_CHARS
  };
})(window, document);
