// A CSS minifier that never drops anything it does not know. It removes comments
// and the whitespace the grammar does not need, and leaves every token in place.
// clean-css predates CSS nesting and deletes nested rules, @scope and
// @starting-style blocks, so any sheet it cannot read in full comes here.

/** Space, tab, newline, form feed, carriage return. */
const isSpace = (css, i) => {
  const c = css.charCodeAt(i);
  return c === 32 || c === 10 || c === 9 || c === 13 || c === 12;
};
const NAME = /[-\w\\\u0080-\uffff]/;
const GLUE_LEFT = /[-\w\\@#.+%\u0080-\uffff]/;
const GLUE_RIGHT = /[-\w\\.%(\u0080-\uffff]/;

export class CssSyntaxError extends Error {
  constructor(message, source, index) {
    const before = source.slice(0, index);
    const line = before.split('\n').length;
    super(`${message} (${line},${index - before.lastIndexOf('\n') - 1})`);
  }
}

/** Index just past the string that opens at `i`. An unescaped newline ends a bad string. */
function endOfString(css, i) {
  const quote = css[i];
  for (let j = i + 1; j < css.length; j++) {
    const c = css[j];
    if (c === '\\') j++;
    else if (c === quote) return j + 1;
    else if (c === '\n') throw new CssSyntaxError('Unterminated string', css, i);
  }
  throw new CssSyntaxError('Unterminated string', css, i);
}

function endOfComment(css, i) {
  const end = css.indexOf('*/', i + 2);
  if (end < 0) throw new CssSyntaxError('Unterminated comment', css, i);
  return end + 2;
}

/** `url(` with an unquoted address is one token: `//` and `;` inside are plain text. */
function endOfUrl(css, i) {
  let j = i;
  while (isSpace(css, j)) j++;
  if (css[j] === '"' || css[j] === "'") return -1;
  while (j < css.length && css[j] !== ')') j += css[j] === '\\' ? 2 : 1;
  if (j >= css.length) throw new CssSyntaxError('Unterminated url()', css, i);
  return j + 1;
}

const SPECIAL = /[ \n\t\r\f"'/\\(){}[\];:,!>~+]|[uU][rR][lL]\(/g;

/**
 * Reads one statement from `i`: up to a `{`, `;` or `}` outside brackets.
 * Returns its tokens: plain text, ' ' for whitespace, and verbatim strings.
 */
function readStatement(css, start) {
  const parts = [];
  const verbatim = new Set(); // indexes of strings and addresses in `parts`
  const legal = []; // `/*!` comments: licences stay
  const stack = [];
  let i = start;
  let from = start;
  let custom = null;
  const flush = (to) => { if (to > from) parts.push(css.slice(from, to)); };

  while (i < css.length) {
    SPECIAL.lastIndex = i;
    const m = SPECIAL.exec(css);
    if (!m) { i = css.length; break; }
    i = m.index;
    const c = css[i];

    if (isSpace(css, i) || (c === '/' && css[i + 1] === '*')) {
      flush(i);
      let space = false;
      for (;;) {
        if (isSpace(css, i)) { i++; space = true; }
        else if (css[i] === '/' && css[i + 1] === '*') {
          const end = endOfComment(css, i);
          if (css[i + 2] === '!') legal.push(css.slice(i, end));
          i = end;
        } else break;
      }
      const last = parts.at(-1);
      if (last && last !== ' ') {
        if (space) parts.push(' ');
        // `a/**/b` and `1/**/.5` are two tokens each; gluing them would make one.
        else if (GLUE_LEFT.test(last.at(-1)) && GLUE_RIGHT.test(css[i] ?? '')) parts.push('/**/');
      }
      from = i;
      continue;
    }
    if (c === '"' || c === "'") {
      flush(i);
      const end = endOfString(css, i);
      verbatim.add(parts.length);
      parts.push(css.slice(i, end));
      i = from = end;
      continue;
    }
    if (c === '\\') { i += 2; continue; }
    if (c === 'u' || c === 'U') {
      const end = NAME.test(css[i - 1] ?? ' ') ? -1 : endOfUrl(css, i + 4);
      if (end > 0) {
        flush(i);
        verbatim.add(parts.length);
        parts.push(`${css.slice(i, i + 4)}${css.slice(i + 4, end - 1).trim()})`);
        i = from = end;
        continue;
      }
      i += 3;
      continue;
    }

    if (c === ':' && custom === null && !stack.length) {
      flush(i);
      from = i;
      custom = /^--/.test(parts[0] ?? '');
    }
    if (c === '(' || c === '[' || (c === '{' && (stack.length || custom))) {
      stack.push(c === '(' ? ')' : c === '[' ? ']' : '}');
    } else if (stack.length) {
      if (c === stack.at(-1)) stack.pop();
      else if (c === ')' || c === ']' || c === '}') throw new CssSyntaxError(`Unexpected "${c}"`, css, i);
    } else if (c === ')' || c === ']') {
      throw new CssSyntaxError(`Unexpected "${c}"`, css, i);
    } else if (c === '{' || c === ';' || c === '}') {
      flush(i);
      return { parts, verbatim, legal, custom: custom === true, end: i, stop: c };
    }
    flush(i);
    parts.push(c);
    i += 1;
    from = i;
  }
  if (stack.length) throw new CssSyntaxError(`Expected "${stack.at(-1)}" before the end`, css, css.length);
  flush(css.length);
  return { parts, verbatim, legal, custom: custom === true, end: css.length, stop: '' };
}

/** Joins tokens, dropping each space that touches a token in `after` or `before`. */
function join({ parts, verbatim }, after, before) {
  let out = '';
  for (let k = 0; k < parts.length; k++) {
    if (parts[k] === ' ') {
      if (k === 0 || k === parts.length - 1) continue;
      if (!verbatim.has(k - 1) && after.has(parts[k - 1])) continue;
      if (!verbatim.has(k + 1) && before.has(parts[k + 1])) continue;
    }
    out += parts[k];
  }
  return out;
}

const SELECTOR = new Set([',', '>', '~', '+']);
const SELECTOR_AFTER = new Set([...SELECTOR, '(', '[']);
const SELECTOR_BEFORE = new Set([...SELECTOR, ')', ']']);
const VALUE_AFTER = new Set([',', '(', '[', '!']);
const VALUE_BEFORE = new Set([',', ')', ']', '!']);
const AT_AFTER = new Set([',', '(', ':']);
const AT_BEFORE = new Set([',', ')']);

const LEAD = new Set([' ', ',', '(']);

function declaration(st) {
  const colon = st.parts.indexOf(':');
  if (colon < 0) return join(st, VALUE_AFTER, VALUE_BEFORE);
  const name = st.parts.slice(0, colon).join('').trim();
  const shift = colon + 1;
  const parts = st.parts.slice(shift);
  if (!st.custom) {
    for (let k = 0; k < parts.length; k++) {
      if (!st.verbatim.has(k + shift) && (k === 0 || LEAD.has(parts[k - 1]))) parts[k] = parts[k].replace(/^(-?)0+(?=\.\d)/, '$1');
    }
  }
  const value = join(
    { parts, verbatim: new Set([...st.verbatim].map((k) => k - shift)) },
    VALUE_AFTER, VALUE_BEFORE,
  );
  // `--x: ;` is a valid empty value and `--x:;` is not in older engines.
  if (st.custom) return `${name}:${value || ' '}`;
  return `${name}:${value}`;
}

/** @returns {{ output: string, nested: boolean }} */
export function compactCss(css) {
  const out = [];
  const blocks = []; // 'group' holds rules, 'style' holds declarations and nested rules
  let nested = false;
  let i = css.charCodeAt(0) === 0xfeff ? 1 : 0;

  while (i < css.length) {
    const st = readStatement(css, i);
    const empty = st.parts.every((p) => p === ' ');
    const at = !empty && (st.parts[0] === ' ' ? st.parts[1] : st.parts[0]).startsWith('@');
    const top = blocks.length === 0;

    out.push(...st.legal);
    if (st.stop === '{') {
      if (empty) throw new CssSyntaxError('Unexpected "{"', css, st.end);
      const inStyle = blocks.includes('style');
      if (inStyle) nested = true;
      out.push(at ? join(st, AT_AFTER, AT_BEFORE) : join(st, SELECTOR_AFTER, SELECTOR_BEFORE), '{');
      blocks.push(at ? 'group' : 'style');
    } else {
      if (!empty) {
        if (top && !at) {
          throw new CssSyntaxError('Expected a rule', css, css.indexOf(st.parts.find((p) => p !== ' '), i));
        }
        out.push(at ? join(st, AT_AFTER, AT_BEFORE) : declaration(st));
        if (st.stop !== '}') out.push(';');
      }
      if (st.stop === '}') {
        if (top) throw new CssSyntaxError('Unexpected "}"', css, st.end);
        if (empty && out.at(-1) === ';') out.pop();
        out.push('}');
        blocks.pop();
      }
    }
    i = st.end + 1;
  }
  // The end of a sheet closes whatever is still open, as a browser does.
  if (blocks.length && out.at(-1) === ';') out.pop();
  for (let k = 0; k < blocks.length; k++) out.push('}');
  return { output: out.join(''), nested };
}
