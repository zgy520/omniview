/**
 * Pure deterministic batch rename planner & collision-safe 2-phase step builder
 * for Explorer (P2-24 / ADR-023). Zero filesystem or React dependencies.
 */

import { validateClientEntryName } from './fileOps';

export interface BatchRenameNumbering {
  enabled: boolean;
  start: number;
  step: number;
  pad: number;
  position: 'prefix' | 'suffix';
  separator: string;
}

export interface BatchRenameRule {
  find: string;
  replace: string;
  useRegex: boolean;
  caseSensitive: boolean;
  prefix: string;
  suffix: string;
  includeExtension: boolean;
  numbering: BatchRenameNumbering;
  caseMode: 'none' | 'lower' | 'upper';
}

export const DEFAULT_BATCH_RENAME_RULE: BatchRenameRule = {
  find: '',
  replace: '',
  useRegex: false,
  caseSensitive: false,
  prefix: '',
  suffix: '',
  includeExtension: false,
  numbering: {
    enabled: false,
    start: 1,
    step: 1,
    pad: 2,
    position: 'suffix',
    separator: '_',
  },
  caseMode: 'none',
};

export type BatchRenameErrorKind = 'invalid_regex' | 'invalid_name' | 'duplicate' | 'exists';

export interface BatchRenameItemInput {
  uri: string;
  name: string;
  isDir: boolean;
}

export interface BatchRenamePlanEntry {
  uri: string;
  oldName: string;
  newName: string;
  changed: boolean;
  error: BatchRenameErrorKind | null;
}

export interface BatchRenamePlan {
  entries: BatchRenamePlanEntry[];
  hasErrors: boolean;
  changedCount: number;
  regexError: boolean;
}

function splitNameAndExt(name: string, isDir: boolean): [string, string] {
  if (isDir) return [name, ''];
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return [name, ''];
  return [name.slice(0, dot), name.slice(dot)];
}

function replacePlainAll(
  source: string,
  find: string,
  replace: string,
  caseSensitive: boolean,
): string {
  if (!find) return source;
  if (caseSensitive) return source.split(find).join(replace);
  const escaped = find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return source.replace(new RegExp(escaped, 'gi'), () => replace);
}

export function computeBatchRenamePlan(
  items: readonly BatchRenameItemInput[],
  rule: BatchRenameRule,
  existingSiblingNames: ReadonlySet<string>,
): BatchRenamePlan {
  let regex: RegExp | null = null;
  let regexError = false;
  if (rule.find && rule.useRegex) {
    try {
      regex = new RegExp(rule.find, rule.caseSensitive ? 'g' : 'gi');
    } catch {
      regexError = true;
    }
  }

  const batchOldLower = new Set(items.map((it) => it.name.toLowerCase()));
  const siblingLower = new Set<string>();
  for (const name of existingSiblingNames) {
    siblingLower.add(name.toLowerCase());
  }

  const rawEntries: BatchRenamePlanEntry[] = items.map((item, idx) => {
    if (regexError) {
      return {
        uri: item.uri,
        oldName: item.name,
        newName: item.name,
        changed: false,
        error: 'invalid_regex',
      };
    }

    const [stem, ext] = rule.includeExtension
      ? [item.name, '']
      : splitNameAndExt(item.name, item.isDir);

    let nextStem = stem;
    if (rule.find) {
      if (regex) {
        regex.lastIndex = 0;
        nextStem = nextStem.replace(regex, rule.replace);
      } else {
        nextStem = replacePlainAll(nextStem, rule.find, rule.replace, rule.caseSensitive);
      }
    }

    if (rule.prefix) nextStem = `${rule.prefix}${nextStem}`;
    if (rule.suffix) nextStem = `${nextStem}${rule.suffix}`;

    if (rule.numbering.enabled) {
      const val = rule.numbering.start + idx * rule.numbering.step;
      const padWidth = Math.max(0, Math.min(8, Math.floor(rule.numbering.pad)));
      const seq = String(val).padStart(padWidth, '0');
      const sep = rule.numbering.separator;
      if (rule.numbering.position === 'prefix') {
        nextStem = `${seq}${sep}${nextStem}`;
      } else {
        nextStem = `${nextStem}${sep}${seq}`;
      }
    }

    if (rule.caseMode === 'lower') {
      nextStem = nextStem.toLowerCase();
    } else if (rule.caseMode === 'upper') {
      nextStem = nextStem.toUpperCase();
    }

    const newName = `${nextStem}${ext}`;
    const changed = newName !== item.name;
    const validationErr = validateClientEntryName(newName);
    return {
      uri: item.uri,
      oldName: item.name,
      newName,
      changed,
      error: validationErr ? 'invalid_name' : null,
    };
  });

  // Case-insensitive duplicate detection across the target batch (Windows safety).
  const targetCounts = new Map<string, number>();
  for (const entry of rawEntries) {
    if (entry.error) continue;
    const key = entry.newName.toLowerCase();
    targetCounts.set(key, (targetCounts.get(key) ?? 0) + 1);
  }

  let hasErrors = regexError;
  let changedCount = 0;
  const finalEntries = rawEntries.map((entry) => {
    let error = entry.error;
    if (!error) {
      const key = entry.newName.toLowerCase();
      if ((targetCounts.get(key) ?? 0) > 1) {
        error = 'duplicate';
      } else if (entry.changed && siblingLower.has(key) && !batchOldLower.has(key)) {
        error = 'exists';
      }
    }
    if (error) hasErrors = true;
    if (entry.changed) changedCount += 1;
    return error === entry.error ? entry : { ...entry, error };
  });

  return {
    entries: finalEntries,
    hasErrors,
    changedCount,
    regexError,
  };
}

export interface RenamePair {
  uri: string;
  oldName: string;
  newName: string;
}

export interface RenameStep {
  pairIndex: number;
  fromName: string;
  toName: string;
  isTemp: boolean;
}

/**
 * Produces collision-safe sequential rename steps. When any target name matches
 * another item's original name (case-insensitively — e.g. `a.txt ↔ b.txt` or
 * `1.txt → 2.txt, 2.txt → 3.txt`), emits a 2-phase plan using temporary names
 * so no intermediate rename can collide with a sibling.
 */
export function buildCollisionSafeRenameSteps(pairs: readonly RenamePair[]): RenameStep[] {
  const changed = pairs
    .map((pair, idx) => ({ pair, idx }))
    .filter(({ pair }) => pair.oldName !== pair.newName);
  if (changed.length === 0) return [];

  const oldSet = new Set(changed.map(({ pair }) => pair.oldName.toLowerCase()));
  const hasCycleOrChain = changed.some(({ pair }) => {
    const targetLower = pair.newName.toLowerCase();
    // Same-item case-only rename on Windows is safe directly.
    if (targetLower === pair.oldName.toLowerCase()) return false;
    return oldSet.has(targetLower);
  });

  if (!hasCycleOrChain) {
    return changed.map(({ pair, idx }) => ({
      pairIndex: idx,
      fromName: pair.oldName,
      toName: pair.newName,
      isTemp: false,
    }));
  }

  const stamp = Date.now().toString(36);
  const phase1: RenameStep[] = [];
  const phase2: RenameStep[] = [];
  const tempNames: string[] = [];

  for (const { pair, idx } of changed) {
    const tempName = `${pair.oldName}.__ov_ren_${stamp}_${idx}__`;
    tempNames.push(tempName);
    phase1.push({
      pairIndex: idx,
      fromName: pair.oldName,
      toName: tempName,
      isTemp: true,
    });
    phase2.push({
      pairIndex: idx,
      fromName: tempName,
      toName: pair.newName,
      isTemp: false,
    });
  }

  return [...phase1, ...phase2];
}

/** Execute the same reversible sequence for apply, undo and redo. */
export async function runBatchRename(
  pairs: readonly RenamePair[],
  rename: (uri: string, name: string) => Promise<{ uri: string }>,
): Promise<string[]> {
  const live = pairs.map((pair) => pair.uri);
  const executed: RenameStep[] = [];
  try {
    for (const step of buildCollisionSafeRenameSteps(pairs)) {
      live[step.pairIndex] = (await rename(live[step.pairIndex]!, step.toName)).uri;
      executed.push(step);
    }
    return live;
  } catch (cause) {
    const failures: unknown[] = [];
    for (const step of executed.reverse()) {
      try {
        live[step.pairIndex] = (await rename(live[step.pairIndex]!, step.fromName)).uri;
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length) throw new AggregateError([cause, ...failures]);
    throw cause;
  }
}
