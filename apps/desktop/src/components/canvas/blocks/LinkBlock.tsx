import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { systemClient } from '../../../services/systemClient';
import { isSafeExternalHttpUrl, parseLinkPayload, patchJson } from '../blockSchemas';

export interface LinkBlockProps {
  payloadJson: string;
  editing: boolean;
  onChangePayload: (nextJson: string) => void;
  onExitEdit: () => void;
}

/**
 * External web link card with ZERO silent network metadata fetching (ADR-010 #17).
 * Only allows opening `http:` / `https:` URLs through the OS shell.
 */
export function LinkBlock({
  payloadJson,
  editing,
  onChangePayload,
  onExitEdit,
}: LinkBlockProps) {
  const { t } = useTranslation('common');
  const payload = parseLinkPayload(payloadJson);
  const [urlError, setUrlError] = useState(false);

  const safe = isSafeExternalHttpUrl(payload.url);
  let host = '';
  if (safe) {
    try {
      host = new URL(payload.url).hostname;
    } catch {
      host = '';
    }
  }

  const handleOpen = () => {
    if (!isSafeExternalHttpUrl(payload.url)) {
      setUrlError(true);
      return;
    }
    setUrlError(false);
    void systemClient.openExternalUrl(payload.url.trim());
  };

  const handleCommitEdit = () => {
    const trimmed = payload.url.trim();
    if (trimmed && !isSafeExternalHttpUrl(trimmed)) {
      setUrlError(true);
      return;
    }
    setUrlError(false);
    onExitEdit();
  };

  if (editing) {
    return (
      <div
        onMouseDown={(ev) => ev.stopPropagation()}
        onKeyDown={(ev) => {
          if (
            ev.nativeEvent.isComposing ||
            ev.nativeEvent.keyCode === 229 ||
            ev.key === 'Process'
          ) {
            return;
          }
          if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            onExitEdit();
          }
        }}
        className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-auto p-2.5 text-xs"
      >
        <input
          autoFocus
          type="url"
          aria-label={t('notes.link_block')}
          data-testid="canvas-link-url-input"
          value={payload.url}
          placeholder="https://..."
          onChange={(ev) => {
            setUrlError(false);
            onChangePayload(patchJson(payloadJson, { url: ev.target.value }));
          }}
          onKeyDown={(ev) => {
            if (ev.nativeEvent.isComposing) return;
            if (ev.key === 'Enter') {
              ev.preventDefault();
              handleCommitEdit();
            }
          }}
          className="w-full rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none"
        />
        <input
          type="text"
          aria-label={t('notes.link_title_placeholder')}
          data-testid="canvas-link-title-input"
          value={payload.title ?? ''}
          placeholder={t('notes.link_title_placeholder')}
          onChange={(ev) =>
            onChangePayload(patchJson(payloadJson, { title: ev.target.value }))
          }
          onKeyDown={(ev) => {
            if (ev.nativeEvent.isComposing) return;
            if (ev.key === 'Enter') {
              ev.preventDefault();
              handleCommitEdit();
            }
          }}
          className="w-full rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none"
        />
        <textarea
          aria-label={t('notes.link_note_placeholder')}
          value={payload.note ?? ''}
          placeholder={t('notes.link_note_placeholder')}
          onChange={(ev) =>
            onChangePayload(patchJson(payloadJson, { note: ev.target.value }))
          }
          onKeyDown={(ev) => {
            if (ev.nativeEvent.isComposing) return;
            if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
              ev.preventDefault();
              handleCommitEdit();
            }
          }}
          className="min-h-0 flex-1 resize-none rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-[11px] text-[var(--ov-fg)] outline-none"
        />
        <div className="flex shrink-0 items-center justify-between gap-2">
          {urlError && (
            <span
              data-testid="canvas-link-url-error"
              className="truncate text-[10px] text-[var(--ov-danger)]"
            >
              {t('notes.link_invalid_url')}
            </span>
          )}
          <button
            type="button"
            onClick={handleCommitEdit}
            className="ov-btn-ghost ms-auto h-5 px-2 text-[11px]"
          >
            {t('notes.link_done')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="canvas-block-link-inner"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-1 overflow-hidden p-3 text-xs"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate rounded bg-[var(--ov-chrome)] px-1.5 py-0.5 text-[10px] text-[var(--ov-muted)]">
          {host || t('notes.link_block')}
        </span>
        <button
          type="button"
          data-testid="canvas-link-open-btn"
          onMouseDown={(ev) => ev.stopPropagation()}
          onClick={handleOpen}
          className="ov-btn-ghost h-5 shrink-0 px-1.5 text-[10px]"
        >
          {t('notes.link_open')}
        </button>
      </div>
      <div className="truncate font-semibold text-[var(--ov-fg)]" title={payload.title || payload.url}>
        {payload.title || payload.url || t('notes.link_title_placeholder')}
      </div>
      <div className="truncate text-[11px] text-[var(--ov-muted)]" title={payload.url}>
        {payload.url}
      </div>
      {payload.note && (
        <div className="min-h-0 flex-1 overflow-auto text-[11px] wrap-anywhere text-[var(--ov-muted)]">
          {payload.note}
        </div>
      )}
      {urlError && (
        <div data-testid="canvas-link-url-error" className="shrink-0 text-[10px] text-[var(--ov-danger)]">
          {t('notes.link_invalid_url')}
        </div>
      )}
    </div>
  );
}
