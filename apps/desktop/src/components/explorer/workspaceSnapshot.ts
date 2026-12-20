/**
 * §4.1 workspace snapshot semantics with directory tabs (EXP-02).
 *
 * Directory tabs never enter the document snapshot. The three cases:
 * 1. A window that only ever held directories must not submit an empty
 *    document set: that would clear other windows' contributions or an
 *    unrestored saved workspace.
 * 2. A window that held documents and closed the last one (directory tabs
 *    may remain) submits the empty set, clearing its own contribution.
 * 3. Switching between directory tabs (or document <-> directory) does not
 *    change the document snapshot key, so it triggers no save.
 */
export interface SnapshotDecisionInput {
  /** Document URIs that would be submitted (preview/ephemeral excluded). */
  openUris: readonly string[];
  /** Whether this window has held a formal document at any point. */
  everHadDocument: boolean;
}

export function shouldSubmitWorkspaceSnapshot(input: SnapshotDecisionInput): boolean {
  if (input.openUris.length > 0) return true;
  return input.everHadDocument;
}

/** Snapshot key over documents only; directory state is deliberately absent. */
export function workspaceSnapshotKey(
  documentUris: readonly string[],
  activeDocumentUri: string | null,
  pinnedUris: readonly string[],
): string {
  return JSON.stringify([documentUris, activeDocumentUri, pinnedUris]);
}
