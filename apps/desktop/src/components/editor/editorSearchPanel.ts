import {
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
} from '@codemirror/state';
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  searchPanelOpen,
  setSearchQuery,
} from '@codemirror/search';
import type { EditorView, Panel, ViewUpdate } from '@codemirror/view';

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

function computeMatchStatus(
  state: EditorState,
  query: SearchQuery,
): { current: number; total: number; capped: boolean } {
  if (!query.search || !query.valid) {
    return { current: 0, total: 0, capped: false };
  }
  const main = state.selection.main;
  let total = 0;
  let current = 0;
  let capped = false;
  try {
    const cursor = query.getCursor(state);
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      total += 1;
      const { from, to } = next.value;
      if (current === 0 && from === main.from && to === main.to) {
        current = total;
      }
      if (total >= MAX_MATCH_COUNT) {
        capped = true;
        break;
      }
    }
  } catch {
    return { current: 0, total: 0, capped: false };
  }
  return { current, total, capped };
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
      if (jumpToMatch && query.search && query.valid) {
        const main = view.state.selection.main;
        const canAutoJump =
          main.empty ||
          (autoSelectedMatch !== null &&
            main.from === autoSelectedMatch.from &&
            main.to === autoSelectedMatch.to);
        if (canAutoJump) {
          const anchorFrom = main.from;
          let hit: { from: number; to: number } | null = null;
          let first: { from: number; to: number } | null = null;
          try {
            const cursor = query.getCursor(view.state);
            for (let next = cursor.next(); !next.done; next = cursor.next()) {
              if (!first) first = { from: next.value.from, to: next.value.to };
              if (next.value.from >= anchorFrom) {
                hit = { from: next.value.from, to: next.value.to };
                break;
              }
            }
          } catch {
            // ignore
          }
          const chosen = hit ?? first;
          if (chosen) {
            autoSelectedMatch = chosen;
            view.dispatch({
              selection: { anchor: chosen.from, head: chosen.to },
              scrollIntoView: true,
            });
          } else {
            autoSelectedMatch = null;
          }
        }
      }
    };

    const refreshFromState = (state: EditorState) => {
      const q = getSearchQuery(state);
      const l = getLabels();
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
        countBadge.textContent = '';
      } else {
        findInput.removeAttribute('aria-invalid');
        findInput.style.borderColor = '';
        regexErr.classList.add('hidden');
        if (!q.search) {
          countBadge.textContent = '';
        } else {
          const { current, total, capped } = computeMatchStatus(state, q);
          countBadge.textContent =
            total === 0 ? l.noMatches : l.matchCount(current, total, capped);
        }
      }
    };

    findInput.addEventListener('input', () => commitQuery(undefined, true));
    replaceInput.addEventListener('input', () => commitQuery());

    findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) findPrevious(view);
        else findNext(view);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSearchPanel(view);
        view.focus();
      }
    });

    replaceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if ((e.ctrlKey || e.metaKey) && e.altKey) replaceAll(view);
        else replaceNext(view);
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

    prevBtn.addEventListener('click', () => findPrevious(view));
    nextBtn.addEventListener('click', () => findNext(view));
    replaceBtn.addEventListener('click', () => replaceNext(view));
    replaceAllBtn.addEventListener('click', () => replaceAll(view));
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
          refreshFromState(update.state);
        }
      },
      destroy() {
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

  return [searchScopeField, search({ top: true, createPanel })];
}
