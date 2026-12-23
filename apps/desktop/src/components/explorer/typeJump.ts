const RESET_MS = 900;

/** Collects the letters typed into the list; a pause starts a new word (EXP-36). */
export class TypeJump {
  private text = '';
  private at = 0;
  private revision = 0;

  get active(): boolean {
    return this.text !== '' && performance.now() - this.at < RESET_MS;
  }

  /** Returns the word to look for, and whether to move on to the next match. */
  push(key: string) {
    const revision = ++this.revision;
    const word = this.active ? this.text : '';
    // Pressing the same letter again walks through the names that start with it.
    const repeat = word !== '' && [...word].every((letter) => letter.toLowerCase() === key.toLowerCase());
    this.text = word + key;
    this.at = performance.now();
    return {
      prefix: repeat ? key : this.text,
      next: repeat || word === '',
      isCurrent: () => revision === this.revision,
    };
  }

  reset(): void {
    this.revision++;
    this.text = '';
  }
}

/** Prefix match in the engine's own filter grammar, on top of the current filter. */
export function prefixQuery(filterQuery: string, prefix: string): string {
  return `${filterQuery} ${prefix.replace(/["\s]/g, '?')}*`.trim();
}

/** Which match to go to: names are in view order. */
export function pickMatch(names: readonly string[], current: string | null, next: boolean): string | null {
  if (names.length === 0) return null;
  const at = current === null ? -1 : names.indexOf(current);
  if (at < 0) return names[0];
  return next ? names[(at + 1) % names.length] : names[at];
}
