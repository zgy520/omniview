import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { writeClipboardText } from '../utils/clipboardText';
import { useTransientHint } from './useTransientHint';

export interface CopyHint {
  /** Which copy action the hint belongs to. */
  key: string;
  /** "Copied" or "Copy failed", in the current language. */
  label: string;
}

/**
 * Copies text and says how it went once the clipboard has answered. Only the latest
 * copy reports, so a slow one cannot speak for the one after it.
 */
export function useCopyHint(
  durationMs: number,
): [CopyHint | null, (key: string, source: string | (() => Promise<string>)) => Promise<void>] {
  const { t } = useTranslation('common');
  const [shown, show] = useTransientHint<{ key: string; ok: boolean }>(durationMs);
  const latest = useRef(0);
  const copy = useCallback(
    async (key: string, source: string | (() => Promise<string>)) => {
      const seq = ++latest.current;
      let ok = false;
      try {
        ok = await writeClipboardText(typeof source === 'string' ? source : await source());
      } catch {
        // The text itself could not be read.
      }
      if (seq === latest.current) show({ key, ok });
    },
    [show],
  );
  const hint = shown && {
    key: shown.key,
    label: t(shown.ok ? 'text_viewer.json_copied' : 'text_viewer.inspector_copy_failed'),
  };
  return [hint, copy];
}
