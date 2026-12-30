import { useAppStore } from '../store/appStore';

const VERIFY_TIMEOUT_MS = 10_000;

/**
 * Whether an open document holds other content than `canonicalKey` names. A file that was just
 * opened is still being hashed, so this waits for its verified key. False when it cannot be told.
 */
export function contentDiffers(docId: number, canonicalKey?: string | null): Promise<boolean> {
  if (!canonicalKey) return Promise.resolve(false);
  const check = (): boolean | null => {
    const tab = useAppStore.getState().tabs.find((item) => item.doc_id === docId);
    if (!tab) return false;
    if (!tab.identity_verified || !tab.canonical_key) return null;
    return tab.canonical_key !== canonicalKey;
  };
  const known = check();
  if (known !== null) return Promise.resolve(known);
  return new Promise((resolve) => {
    const finish = (differs: boolean) => {
      window.clearTimeout(timer);
      unsubscribe();
      resolve(differs);
    };
    const unsubscribe = useAppStore.subscribe(() => {
      const now = check();
      if (now !== null) finish(now);
    });
    const timer = window.setTimeout(() => finish(false), VERIFY_TIMEOUT_MS);
  });
}
