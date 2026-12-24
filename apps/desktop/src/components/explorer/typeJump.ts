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
    const prefix = repeat ? key : this.text;
    const folded = foldPrefix(prefix);
    return {
      prefix,
      next: repeat || word === '',
      isCurrent: () => revision === this.revision,
      matches: (name: string) => foldPrefix(name).startsWith(folded),
    };
  }

  reset(): void {
    this.revision++;
    this.text = '';
  }
}

// Match the engine's per-character lowercasing when checking a fetched row.
function foldPrefix(text: string) {
  return Array.from(text, ch => ch.toLowerCase()).join('');
}
