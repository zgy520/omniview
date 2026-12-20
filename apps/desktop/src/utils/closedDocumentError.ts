/**
 * Engine calls that land after their document has been closed reject with
 * `INTERNAL_ERROR` and `params.detail === "unknown doc_id {id}"`. That is a
 * non-fatal late-call race (the binding is already gone), distinct from a real
 * read/write failure that callers still need to handle or retry.
 */
export function isClosedDocumentError(error: unknown, docId: number): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const err = error as { code?: unknown; params?: { detail?: unknown } };
  return (
    err.code === 'INTERNAL_ERROR' &&
    typeof err.params?.detail === 'string' &&
    err.params.detail === `unknown doc_id ${docId}`
  );
}
