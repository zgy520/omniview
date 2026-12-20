/**
 * Compiling a user-supplied search pattern for the JavaScript-side search and
 * highlight paths (Markdown reader, prose reader, result snippets, line
 * highlighting). The engine searches with the Rust `regex` crate; these paths
 * re-run the pattern in JS, so the dialect must be as close as JS allows.
 *
 * Unicode mode (`u`) is tried first: it is what makes `\p{…}` property
 * escapes, `\u{…}` code points and astral-plane `.` work at all. Without it
 * `\p{L}` silently degrades to matching the literal text `p{L}`.
 *
 * Patterns JS Unicode mode rejects but the Rust engine accepts (identity
 * escapes such as `\-`) fall back to non-Unicode mode, where they keep their
 * meaning. The fallback is refused for constructs whose non-Unicode JS
 * meaning differs from the Rust meaning — POSIX classes `[[:alpha:]]`
 * (a character set of `:alph` in JS), `\A` / `\z` anchors (literal letters
 * in JS) and `\b{…}` word-boundary assertions — because highlighting the
 * wrong spans is worse than not highlighting: the engine's hit count and
 * jump targets stay correct either way.
 */
const RUST_ONLY_CONSTRUCT = /\[\[:|\(\?P[<=]|\\[Az]|\\[bB]\{/;

/**
 * Constructs that only exist in Unicode mode: if Unicode compilation failed
 * (unknown property name, out-of-range code point), the non-Unicode fallback
 * would silently match them as literal text, so it is refused as well.
 */
const UNICODE_ONLY_CONSTRUCT = /\\[pP]\{|\\u\{/;

export function compileUserRegex(
  source: string,
  caseSensitive: boolean,
  global = true,
): RegExp | null {
  const unicodeFlags = `${global ? 'g' : ''}${caseSensitive ? '' : 'i'}u`;
  try {
    return new RegExp(source, unicodeFlags);
  } catch {
    if (RUST_ONLY_CONSTRUCT.test(source) || UNICODE_ONLY_CONSTRUCT.test(source)) return null;
    try {
      return new RegExp(source, `${global ? 'g' : ''}${caseSensitive ? '' : 'i'}`);
    } catch {
      return null;
    }
  }
}

/** Whether `source` compiles under the same rules {@link compileUserRegex} uses. */
export function isValidUserRegex(source: string): boolean {
  return compileUserRegex(source, true, false) !== null;
}

/**
 * Advances `re.lastIndex` past one character after a zero-length match.
 * In Unicode mode `lastIndex += 1` can land inside a surrogate pair, and the
 * next `exec` then snaps back to the pair's start and returns the same
 * zero-length match forever; advance by a whole code point instead.
 */
export function advancePastZeroLengthMatch(re: RegExp, text: string): void {
  const idx = re.lastIndex;
  if (re.unicode && idx < text.length) {
    const code = text.charCodeAt(idx);
    if (code >= 0xd800 && code <= 0xdbff && idx + 1 < text.length) {
      const next = text.charCodeAt(idx + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        re.lastIndex = idx + 2;
        return;
      }
    }
  }
  re.lastIndex = idx + 1;
}
