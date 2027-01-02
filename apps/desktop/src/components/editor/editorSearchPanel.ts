import {
  EditorSelection,
  Prec,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Text,
} from '@codemirror/state';
import {
  SearchQuery,
  closeSearchPanel,
  getSearchQuery,
  openSearchPanel,
  search,
  searchPanelOpen,
  setSearchQuery,
} from '@codemirror/search';
import { EditorView, keymap, type Panel, type ViewUpdate } from '@codemirror/view';
import {
  scanInSlices,
  searchMatchBefore,
  searchMatches,
  unquoteSearch,
  type SearchMatch,
} from './searchMatches';

export interface EditorSearchLabels {
  findPlaceholder: string;
  replacePlaceholder: string;
  prev: string;
  next: string;
  replace: string;
  replaceAll: string;
  matchCase: string;
  wholeWord: string;
  regexp: string;
  inSelection: string;
  inSelectionBtn: string;
  close: string;
  invalidRegex: string;
  noMatches: string;
  matchCount: (current: number, total: number, capped: boolean) => string;
}

interface ScopeRange {
  from: number;
  to: number;
}

const MAX_MATCH_COUNT = 1000;
/** Typing in a document too large to be counted at once is counted after this pause. */
const RECOUNT_DELAY_MS = 250;

/** Commands of the open panel, for the keys pressed in the text. */
const panelSteps = new WeakMap<EditorView, (forward: boolean) => void>();

const setSearchScopeEffect = StateEffect.define<ScopeRange[] | null>();
const focusReplaceEffect = StateEffect.define<boolean>();

const searchScopeField = StateField.define<ScopeRange[] | null>({
  create: () => null,
  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setSearchScopeEffect)) return eff.value;
    }
    if (!value || !tr.docChanged) return value;
    const mapped: ScopeRange[] = [];
    for (const r of value) {
      const from = tr.changes.mapPos(r.from, 1);
      const to = tr.changes.mapPos(r.to, -1);
      if (to >= from) mapped.push({ from, to });
    }
    return mapped.length > 0 ? mapped : null;
  },
});

function buildScopeTest(
  ranges: ScopeRange[] | null,
): ((_match: string, state: EditorState, from: number, to: number) => boolean) | undefined {
  if (!ranges || ranges.length === 0) return undefined;
  return (_match, state, from, to) => {
    const live = state.field(searchScopeField, false) ?? ranges;
    return live.some((r) => from >= r.from && to <= r.to);
  };
}

function captureSelectionScopes(state: EditorState): ScopeRange[] | null {
  const nonEmpty = state.selection.ranges
    .filter((r) => !r.empty)
    .map((r) => ({ from: r.from, to: r.to }));
  return nonEmpty.length > 0 ? nonEmpty : null;
}

/** Matches of one query in one version of the document, in order and possibly still growing. */
interface MatchCount {
  doc: Text;
  query: SearchQuery;
  found: { from: number; to: number }[];
  done: boolean;
  /** Finished within the first slice: cheap enough to repeat on every keystroke. */
  quick: boolean;
}

/** Whether both look for the same thing; what matches are replaced with does not matter. */
function sameSearch(a: SearchQuery, b: SearchQuery): boolean {
  return (
    a.search === b.search &&
    a.caseSensitive === b.caseSensitive &&
    a.regexp === b.regexp &&
    a.wholeWord === b.wholeWord &&
    a.test === b.test
  );
}

/** Index of the first match that starts at or after `pos`. */
function firstFrom(found: MatchCount['found'], pos: number): number {
  let low = 0;
  let high = found.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (found[mid]!.from < pos) low = mid + 1;
    else high = mid;
  }
  return low;
}

function replacementText(query: SearchQuery, { match }: SearchMatch): string {
  const text = unquoteSearch(query, query.replace);
  if (!query.regexp || !match) return text;
  return text.replace(/\$([$&]|\d+)/g, (whole, ref: string) => {
    if (ref === '&') return match[0];
    if (ref === '$') return '$';
    for (let length = ref.length; length > 0; length -= 1) {
      const group = Number(ref.slice(0, length));
      if (group > 0 && group < match.length) return (match[group] ?? '') + ref.slice(length);
    }
    return whole;
  });
}

/**
 * Opens the custom search panel and focuses the replace field (`Ctrl+H`),
 * pre-filling the search field from a single-line non-empty selection when present.
 */
export function openReplacePanel(view: EditorView): boolean {
  const main = view.state.selection.main;
  const prevQuery = getSearchQuery(view.state);
  const selected = main.empty ? '' : view.state.doc.sliceString(main.from, main.to);
  const isSingleLineSel = selected.length > 0 && !selected.includes('\n') && selected.length <= 200;

  if (!searchPanelOpen(view.state)) {
    openSearchPanel(view);
  }

  // Only pre-fill single-line selections; keep multiline selections out of the Find box
  // so users can search inside the selected block cleanly.
  const nextSearch = isSingleLineSel ? selected : prevQuery.search;
  const curAfterOpen = getSearchQuery(view.state);
  const effects: StateEffect<unknown>[] = [focusReplaceEffect.of(true)];
  if (curAfterOpen.search !== nextSearch) {
    effects.push(
      setSearchQuery.of(
        new SearchQuery({
          search: nextSearch,
          caseSensitive: curAfterOpen.caseSensitive,
          regexp: curAfterOpen.regexp,
          wholeWord: curAfterOpen.wholeWord,
          replace: curAfterOpen.replace,
          test: curAfterOpen.test,
        }),
      ),
    );
  }
  view.dispatch({ effects });
  return true;
}

/**
 * Creates a localized, theme-aware CodeMirror 6 search & replace extension with:
 * - Bounded live match count (`current / total` or `999+`)
 * - Find & Replace in Selection scope (`SearchQuery.test` mapped across edits)
 * - Immediate invalid RegExp visual feedback
 * - Standard `.cm-search` / `input[name="search"|"replace"]` selectors preserved
 */
export function createEditorSearchExtension(
  getLabels: () => EditorSearchLabels,
): Extension {
  const createPanel = (view: EditorView): Panel => {
    const dom = document.createElement('div');
    dom.className = 'cm-search flex flex-wrap items-center gap-1.5 px-2 py-1.5 text-xs';
    dom.setAttribute('role', 'region');
    dom.setAttribute('data-testid', 'editor-search-panel');

    const findInput = document.createElement('input');
    findInput.type = 'text';
    findInput.name = 'search';
    findInput.setAttribute('main-field', 'true');
    findInput.setAttribute('data-testid', 'editor-search-input');
    findInput.className = 'cm-textfield h-6 min-w-0 w-44 px-2 text-xs';

    const countBadge = document.createElement('span');
    countBadge.setAttribute('data-testid', 'editor-search-count');
    countBadge.className =
      'ov-num shrink-0 min-w-[3.5rem] text-center text-[11px] text-[var(--ov-muted)]';

    const makeToggle = (testId: string, glyph: string) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = glyph;
      btn.setAttribute('data-testid', testId);
      btn.setAttribute('aria-pressed', 'false');
      btn.className =
        'ov-btn-ghost h-6 shrink-0 px-1.5 font-mono text-[11px] border border-[var(--ov-border)] rounded';
      return btn;
    };

    const caseBtn = makeToggle('editor-search-case-btn', 'Aa');
    const wordBtn = makeToggle('editor-search-word-btn', '\\b');
    const regexBtn = makeToggle('editor-search-regex-btn', '.*');
    const scopeBtn = makeToggle('editor-search-scope-btn', '');

    const makeAction = (name: string, testId: string, text: string) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.name = name;
      btn.textContent = text;
      btn.setAttribute('data-testid', testId);
      btn.className = 'cm-button h-6 shrink-0 px-2 text-[11px]';
      return btn;
    };

    const prevBtn = makeAction('prev', 'editor-search-prev-btn', '↑');
    const nextBtn = makeAction('next', 'editor-search-next-btn', '↓');

    const replaceInput = document.createElement('input');
    replaceInput.type = 'text';
    replaceInput.name = 'replace';
    replaceInput.setAttribute('data-testid', 'editor-replace-input');
    replaceInput.className = 'cm-textfield h-6 min-w-0 w-36 px-2 text-xs';

    const replaceBtn = makeAction('replace', 'editor-replace-btn', '');
    const replaceAllBtn = makeAction('replaceAll', 'editor-replace-all-btn', '');
    const closeBtn = makeAction('close', 'editor-search-close-btn', '×');
    // Override CodeMirror's default `position: absolute` on `button[name=close]` so wrapped rows never overlap.
    closeBtn.className = 'ov-btn-ghost !static ms-auto h-6 w-6 shrink-0 justify-center px-0 text-sm';

    const regexErr = document.createElement('span');
    regexErr.setAttribute('data-testid', 'editor-search-regex-error');
    regexErr.setAttribute('role', 'alert');
    regexErr.className = 'hidden shrink-0 text-[11px] text-[var(--ov-danger)]';

    const rowFind = document.createElement('div');
    rowFind.className = 'flex min-w-0 flex-wrap items-center gap-1';
    rowFind.append(
      findInput,
      countBadge,
      caseBtn,
      wordBtn,
      regexBtn,
      scopeBtn,
      prevBtn,
      nextBtn,
      regexErr,
    );

    const rowReplace = document.createElement('div');
    rowReplace.className = 'flex min-w-0 flex-wrap items-center gap-1';
    rowReplace.append(replaceInput, replaceBtn, replaceAllBtn, closeBtn);

    dom.append(rowFind, rowReplace);

    let caseSensitive = false;
    let wholeWord = false;
    let regexp = false;
    let inSelection = false;
    let autoSelectedMatch: { from: number; to: number } | null = null;

    let count: MatchCount | null = null;
    let stopCounting = () => {};
    let stopSeeking = () => {};
    let stopReplacing = () => {};
    let recountTimer = 0;

    const showCount = () => {
      if (!count) return;
      const l = getLabels();
      const { found, done, doc } = count;
      const total = found.length;
      // Positions of an older version say nothing about the selection in this one.
      if (doc !== view.state.doc) return;
      const { main } = view.state.selection;
      const at = firstFrom(found, main.from);
      const current = found[at]?.from === main.from && found[at]?.to === main.to ? at + 1 : 0;
      if (total === 0) countBadge.textContent = done ? l.noMatches : '…';
      else countBadge.textContent = l.matchCount(current, total, !done || total >= MAX_MATCH_COUNT);
    };

    const startCounting = (state: EditorState, query: SearchQuery) => {
      stopCounting();
      window.clearTimeout(recountTimer);
      recountTimer = 0;
      const next: MatchCount = { doc: state.doc, query, found: [], done: false, quick: true };
      count = next;
      stopCounting = scanInSlices(
        searchMatches(state, query),
        ({ from, to }) => next.found.push({ from, to }) >= MAX_MATCH_COUNT,
        () => {
          next.done = true;
          showCount();
        },
        () => {
          next.quick = false;
          showCount();
        },
      );
    };

    /** All matches of the current text, or `null` while they are not known. */
    const knownMatches = () =>
      count && count.done && count.doc === view.state.doc && count.found.length < MAX_MATCH_COUNT
        ? count.found
        : null;

    /** Runs `use` on the first match found, unless text, query or selection changed by then. */
    const seek = (
      find: (state: EditorState, query: SearchQuery) => Iterator<SearchMatch | null>,
      use: (match: { from: number; to: number }) => void,
    ) => {
      stopSeeking();
      const { state } = view;
      const query = getSearchQuery(state);
      let hit: SearchMatch | null = null;
      stopSeeking = scanInSlices(
        find(state, query),
        (match) => {
          hit = match;
          return true;
        },
        () => {
          if (
            hit &&
            view.state.doc === state.doc &&
            view.state.selection.eq(state.selection) &&
            sameSearch(getSearchQuery(view.state), query)
          ) {
            use(hit);
          }
        },
      );
    };

    /** The first match at or after `pos`, continuing at the top of the document. */
    const seekFrom = (pos: number, use: (match: { from: number; to: number }) => void) => {
      const known = knownMatches();
      if (known) {
        stopSeeking();
        const match = known[firstFrom(known, pos)] ?? known[0];
        if (match) use(match);
        return;
      }
      seek(function* (state, query) {
        yield* searchMatches(state, query, pos);
        if (pos > 0) yield* searchMatches(state, query, 0, pos);
      }, use);
    };

    const goTo = ({ from, to }: { from: number; to: number }) => {
      const { state } = view;
      view.dispatch({
        selection: EditorSelection.single(from, to),
        effects: [
          EditorView.scrollIntoView(EditorSelection.range(from, to)),
          EditorView.announce.of(
            `${state.phrase('current match')}. ${state.phrase('on line')} ${state.doc.lineAt(from).number}.`,
          ),
        ],
        userEvent: 'select.search',
      });
      if (document.activeElement === findInput) findInput.select();
    };

    const step = (forward: boolean) => {
      const { main } = view.state.selection;
      if (forward) {
        seekFrom(main.to, goTo);
        return;
      }
      const known = knownMatches();
      if (known) {
        stopSeeking();
        const match = known.filter(({ to }) => to <= main.from).pop() ?? known[known.length - 1];
        if (match) goTo(match);
        return;
      }
      seek(function* (state, query) {
        yield* searchMatchBefore(state, query, main.from);
        yield* searchMatchBefore(state, query, state.doc.length);
      }, goTo);
    };

    /** Replaces the selected match, if it is one, and goes on to the next. */
    const replaceOne = () => {
      const { state } = view;
      const query = getSearchQuery(state);
      if (!query.valid || state.readOnly) return;
      const { from, to } = state.selection.main;
      let current: SearchMatch | null = null;
      if (to > from) {
        // Only the first match that starts here counts, and only if it is the selection.
        for (const match of searchMatches(state, query, from, from + 1)) {
          if (match) {
            current = match;
            break;
          }
        }
      }
      if (!current || current.from !== from || current.to !== to) {
        seekFrom(from, goTo);
        return;
      }
      if (!current.precise) {
        seekFrom(to, goTo);
        return;
      }
      const insert = state.toText(replacementText(query, current));
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + insert.length },
        effects: EditorView.announce.of(
          `${state.phrase('replaced match on line $', state.doc.lineAt(from).number)}.`,
        ),
        userEvent: 'input.replace',
      });
      seekFrom(from + insert.length, goTo);
    };

    const syncToggleStyle = (btn: HTMLButtonElement, active: boolean) => {
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      if (active) {
        btn.classList.add('ov-btn-ghost-active');
      } else {
        btn.classList.remove('ov-btn-ghost-active');
      }
    };

    const applyLabels = () => {
      const l = getLabels();
      dom.setAttribute('aria-label', l.findPlaceholder);
      findInput.placeholder = l.findPlaceholder;
      findInput.setAttribute('aria-label', l.findPlaceholder);
      replaceInput.placeholder = l.replacePlaceholder;
      replaceInput.setAttribute('aria-label', l.replacePlaceholder);
      prevBtn.title = l.prev;
      prevBtn.setAttribute('aria-label', l.prev);
      nextBtn.title = l.next;
      nextBtn.setAttribute('aria-label', l.next);
      caseBtn.title = l.matchCase;
      caseBtn.setAttribute('aria-label', l.matchCase);
      wordBtn.title = l.wholeWord;
      wordBtn.setAttribute('aria-label', l.wholeWord);
      regexBtn.title = l.regexp;
      regexBtn.setAttribute('aria-label', l.regexp);
      scopeBtn.title = l.inSelection;
      scopeBtn.setAttribute('aria-label', l.inSelection);
      scopeBtn.textContent = l.inSelectionBtn;
      replaceBtn.textContent = l.replace;
      replaceAllBtn.textContent = l.replaceAll;
      closeBtn.title = l.close;
      closeBtn.setAttribute('aria-label', l.close);
      regexErr.textContent = l.invalidRegex;
    };

    const commitQuery = (nextScope?: ScopeRange[] | null, jumpToMatch = false) => {
      const scope =
        nextScope !== undefined
          ? nextScope
          : inSelection
            ? (view.state.field(searchScopeField, false) ?? captureSelectionScopes(view.state))
            : null;
      const query = new SearchQuery({
        search: findInput.value,
        replace: replaceInput.value,
        caseSensitive,
        wholeWord,
        regexp,
        test: buildScopeTest(scope),
      });
      const effects: StateEffect<unknown>[] = [setSearchQuery.of(query)];
      if (nextScope !== undefined) {
        effects.push(setSearchScopeEffect.of(nextScope));
      }
      view.dispatch({ effects });

      // When typing in the Find box without an active user selection (so Selection scope is never disturbed),
      // immediately highlight the first matching occurrence so the counter reads `1 / N` instead of `0 / N`.
      if (jumpToMatch && query.valid) {
        const main = view.state.selection.main;
        const canAutoJump =
          main.empty ||
          (autoSelectedMatch !== null &&
            main.from === autoSelectedMatch.from &&
            main.to === autoSelectedMatch.to);
        if (canAutoJump) {
          // Kept until it is replaced: the next letter may come before this search is through.
          seekFrom(main.from, (match) => {
            autoSelectedMatch = match;
            view.dispatch({
              selection: { anchor: match.from, head: match.to },
              scrollIntoView: true,
            });
          });
        }
      }
    };

    const refreshFromState = (state: EditorState) => {
      const q = getSearchQuery(state);
      if (document.activeElement !== findInput && findInput.value !== q.search) {
        findInput.value = q.search;
      }
      if (document.activeElement !== replaceInput && replaceInput.value !== q.replace) {
        replaceInput.value = q.replace;
      }
      caseSensitive = q.caseSensitive;
      wholeWord = q.wholeWord;
      regexp = q.regexp;
      const activeScope = state.field(searchScopeField, false);
      inSelection = Boolean(activeScope && activeScope.length > 0);

      syncToggleStyle(caseBtn, caseSensitive);
      syncToggleStyle(wordBtn, wholeWord);
      syncToggleStyle(regexBtn, regexp);
      syncToggleStyle(scopeBtn, inSelection);
      const hasAnySel = state.selection.ranges.some((r) => !r.empty);
      scopeBtn.disabled = !inSelection && !hasAnySel;
      scopeBtn.style.opacity = scopeBtn.disabled ? '0.45' : '';

      const isInvalidRegex = regexp && findInput.value.length > 0 && !q.valid;
      if (isInvalidRegex) {
        findInput.setAttribute('aria-invalid', 'true');
        findInput.style.borderColor = 'var(--ov-danger)';
        regexErr.classList.remove('hidden');
      } else {
        findInput.removeAttribute('aria-invalid');
        findInput.style.borderColor = '';
        regexErr.classList.add('hidden');
      }
      if (!q.valid) {
        stopCounting();
        window.clearTimeout(recountTimer);
        count = null;
        countBadge.textContent = '';
      } else if (!count || !sameSearch(count.query, q)) {
        startCounting(state, q);
      } else if (count.doc !== state.doc) {
        stopCounting();
        if (count.done && count.quick) {
          startCounting(state, q);
        } else {
          count.quick = false;
          window.clearTimeout(recountTimer);
          recountTimer = window.setTimeout(
            () => startCounting(view.state, getSearchQuery(view.state)),
            RECOUNT_DELAY_MS,
          );
        }
      } else {
        showCount();
      }
    };

    findInput.addEventListener('input', () => commitQuery(undefined, true));
    replaceInput.addEventListener('input', () => commitQuery());

    findInput.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        step(!e.shiftKey);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSearchPanel(view);
        view.focus();
      }
    });

    const replaceEvery = () => {
      const { state } = view;
      const query = getSearchQuery(state);
      if (!query.valid || state.readOnly || knownMatches()?.length === 0) return;
      stopReplacing();
      stopSeeking();
      const changes: { from: number; to: number; insert: string }[] = [];
      let aborted = false;
      const stillValid = () => {
        const cur = getSearchQuery(view.state);
        return (
          view.state.doc === state.doc &&
          !view.state.readOnly &&
          sameSearch(cur, query) &&
          cur.replace === query.replace
        );
      };
      stopReplacing = scanInSlices(
        searchMatches(state, query),
        (match) => {
          if (!stillValid()) {
            aborted = true;
            return true;
          }
          if (!match.precise) return false;
          changes.push({
            from: match.from,
            to: match.to,
            insert: replacementText(query, match),
          });
          return false;
        },
        () => {
          stopReplacing = () => {};
          if (aborted || changes.length === 0 || !stillValid()) return;
          view.dispatch({
            changes,
            effects: EditorView.announce.of(state.phrase('replaced $ matches', changes.length)),
            userEvent: 'input.replace.all',
          });
        },
      );
    };

    replaceInput.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        if ((e.ctrlKey || e.metaKey) && e.altKey) replaceEvery();
        else replaceOne();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSearchPanel(view);
        view.focus();
      }
    });

    caseBtn.addEventListener('click', () => {
      caseSensitive = !caseSensitive;
      commitQuery();
    });
    wordBtn.addEventListener('click', () => {
      wholeWord = !wholeWord;
      commitQuery();
    });
    regexBtn.addEventListener('click', () => {
      regexp = !regexp;
      commitQuery();
    });
    scopeBtn.addEventListener('click', () => {
      if (inSelection) {
        inSelection = false;
        commitQuery(null);
      } else {
        const scopes = captureSelectionScopes(view.state);
        if (!scopes) return;
        inSelection = true;
        commitQuery(scopes);
      }
    });

    prevBtn.addEventListener('click', () => step(false));
    nextBtn.addEventListener('click', () => step(true));
    replaceBtn.addEventListener('click', replaceOne);
    replaceAllBtn.addEventListener('click', replaceEvery);
    closeBtn.addEventListener('click', () => {
      closeSearchPanel(view);
      view.focus();
    });

    applyLabels();
    refreshFromState(view.state);

    return {
      top: true,
      dom,
      mount() {
        panelSteps.set(view, step);
        applyLabels();
        refreshFromState(view.state);
        findInput.select();
      },
      update(update: ViewUpdate) {
        applyLabels();
        for (const tr of update.transactions) {
          for (const eff of tr.effects) {
            if (eff.is(focusReplaceEffect)) {
              replaceInput.focus();
              replaceInput.select();
            }
          }
        }
        const queryChanged = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(setSearchQuery) || e.is(setSearchScopeEffect)),
        );
        if (update.docChanged || update.selectionSet || queryChanged) {
          if (update.docChanged || queryChanged) stopReplacing();
          refreshFromState(update.state);
        }
      },
      destroy() {
        stopCounting();
        stopSeeking();
        stopReplacing();
        window.clearTimeout(recountTimer);
        if (panelSteps.get(view) === step) panelSteps.delete(view);
        if (view.state.field(searchScopeField, false)) {
          // Clear scope when panel closes so next search starts across the whole buffer.
          queueMicrotask(() => {
            if (!searchPanelOpen(view.state) && view.state.field(searchScopeField, false)) {
              view.dispatch({
                effects: [
                  setSearchScopeEffect.of(null),
                  setSearchQuery.of(
                    new SearchQuery({
                      search: getSearchQuery(view.state).search,
                      replace: getSearchQuery(view.state).replace,
                      caseSensitive: getSearchQuery(view.state).caseSensitive,
                      wholeWord: getSearchQuery(view.state).wholeWord,
                      regexp: getSearchQuery(view.state).regexp,
                    }),
                  ),
                ],
              });
            }
          });
        }
      },
    };
  };

  const stepFromText = (forward: boolean) => (view: EditorView) => {
    const step = panelSteps.get(view);
    step?.(forward);
    return Boolean(step);
  };

  return [
    searchScopeField,
    search({ top: true, createPanel }),
    Prec.high(
      keymap.of([{ key: 'F3', run: stepFromText(true), shift: stepFromText(false), preventDefault: true }]),
    ),
  ];
}
