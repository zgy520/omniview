import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconCheckSquare, IconGrid, IconLink } from '../Icons';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import {
  isSafeEditorLinkUrl,
  type ActiveMarkdownFormat,
  type ActiveMarkdownLink,
  type MarkdownBlockStyle,
  type MarkdownListKind,
} from './markdownHelpers';

export interface EditorFormatBarProps {
  activeFormat: ActiveMarkdownFormat;
  /** A table cell holds inline formatting only, no paragraphs, lists or tables. */
  inTableCell?: boolean;
  linkOpenRequest?: number;
  getSelectedText?: () => string;
  getActiveLink?: () => ActiveMarkdownLink | null;
  onBlockStyle: (style: MarkdownBlockStyle) => void;
  onList: (kind: MarkdownListKind) => void;
  onIndent: () => void;
  onOutdent: () => void;
  onBold: () => void;
  onItalic: () => void;
  onStrike: () => void;
  onInsertLink: (text: string, url: string, existingRange?: { from: number; to: number } | null) => void;
  onRemoveLink?: (range: { from: number; to: number }) => void;
  onInsertTable: (cols: number, rows: number) => void;
  onClearFormatting: () => void;
}

const TABLE_COL_OPTIONS = [2, 3, 4, 5, 6] as const;
const TABLE_ROW_OPTIONS = [1, 2, 3, 4, 5, 6] as const;

function FormatSvg({ children }: { children: React.ReactNode }) {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export function EditorFormatBar({
  activeFormat,
  inTableCell = false,
  linkOpenRequest = 0,
  getSelectedText,
  getActiveLink,
  onBlockStyle,
  onList,
  onIndent,
  onOutdent,
  onBold,
  onItalic,
  onStrike,
  onInsertLink,
  onRemoveLink,
  onInsertTable,
  onClearFormatting,
}: EditorFormatBarProps) {
  const { t } = useTranslation('common');
  const [tableOpen, setTableOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkText, setLinkText] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [linkError, setLinkError] = useState(false);
  const [editingLinkRange, setEditingLinkRange] = useState<{ from: number; to: number } | null>(null);
  const [linkShiftX, setLinkShiftX] = useState(0);
  const [tableShiftX, setTableShiftX] = useState(0);
  const [hoverCols, setHoverCols] = useState(3);
  const [hoverRows, setHoverRows] = useState(2);
  const tableWrapRef = useRef<HTMLDivElement | null>(null);
  const tablePopoverRef = useRef<HTMLDivElement | null>(null);
  const linkWrapRef = useRef<HTMLDivElement | null>(null);
  const linkPopoverRef = useRef<HTMLFormElement | null>(null);
  const linkTextRef = useRef<HTMLInputElement | null>(null);
  const linkUrlRef = useRef<HTMLInputElement | null>(null);
  const lastLinkReqRef = useRef(linkOpenRequest);

  const openLinkPopover = useCallback(() => {
    setTableOpen(false);
    setLinkError(false);
    setLinkShiftX(0);
    const activeLink = getActiveLink?.() ?? null;
    if (activeLink) {
      setEditingLinkRange({ from: activeLink.from, to: activeLink.to });
      setLinkText(activeLink.text);
      setLinkUrl(activeLink.url);
    } else {
      setEditingLinkRange(null);
      setLinkText(getSelectedText?.() ?? '');
      setLinkUrl('https://');
    }
    setLinkOpen(true);
  }, [getActiveLink, getSelectedText]);

  useEffect(() => {
    if (linkOpenRequest > 0 && linkOpenRequest !== lastLinkReqRef.current) {
      lastLinkReqRef.current = linkOpenRequest;
      openLinkPopover();
    }
  }, [linkOpenRequest, openLinkPopover]);

  useLayoutEffect(() => {
    if (!linkOpen || !linkPopoverRef.current) return;
    const pop = linkPopoverRef.current;
    const rect = pop.getBoundingClientRect();
    const margin = 8;
    const container = pop.closest<HTMLElement>('[data-testid="lightweight-text-editor"]');
    const bounds = container
      ? container.getBoundingClientRect()
      : { left: 0, right: window.innerWidth };
    const maxRight = Math.min(bounds.right, window.innerWidth) - margin;
    const minLeft = Math.max(bounds.left, 0) + margin;
    let delta = 0;
    if (rect.right > maxRight) {
      delta = maxRight - rect.right;
    }
    if (rect.left + delta < minLeft) {
      delta = minLeft - rect.left;
    }
    if (Math.abs(delta) > 0.5) {
      setLinkShiftX(Math.round(delta));
    }
  }, [linkOpen]);

  useLayoutEffect(() => {
    if (!tableOpen || !tablePopoverRef.current) return;
    const pop = tablePopoverRef.current;
    const rect = pop.getBoundingClientRect();
    const margin = 8;
    const container = pop.closest<HTMLElement>('[data-testid="lightweight-text-editor"]');
    const bounds = container
      ? container.getBoundingClientRect()
      : { left: 0, right: window.innerWidth };
    const maxRight = Math.min(bounds.right, window.innerWidth) - margin;
    const minLeft = Math.max(bounds.left, 0) + margin;
    let delta = 0;
    if (rect.right > maxRight) {
      delta = maxRight - rect.right;
    }
    if (rect.left + delta < minLeft) {
      delta = minLeft - rect.left;
    }
    if (Math.abs(delta) > 0.5) {
      setTableShiftX(Math.round(delta));
    }
  }, [tableOpen]);

  useEffect(() => {
    if (!tableOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (!tableWrapRef.current?.contains(ev.target as Node)) setTableOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    const unregDismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setTableOpen(false);
      return true;
    });
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      unregDismiss();
    };
  }, [tableOpen]);

  useEffect(() => {
    if (!linkOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (!linkWrapRef.current?.contains(ev.target as Node)) setLinkOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    const unregDismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setLinkOpen(false);
      return true;
    });
    window.setTimeout(() => {
      if (linkText.trim()) {
        linkUrlRef.current?.focus();
        linkUrlRef.current?.select();
      } else {
        linkTextRef.current?.focus();
      }
    }, 0);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      unregDismiss();
    };
    // Focus only on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkOpen]);

  const submitLink = (e: React.FormEvent) => {
    e.preventDefault();
    const url = linkUrl.trim();
    if (!isSafeEditorLinkUrl(url)) {
      setLinkError(true);
      linkUrlRef.current?.focus();
      return;
    }
    setLinkError(false);
    setLinkOpen(false);
    onInsertLink(linkText, url, editingLinkRange);
  };

  return (
    <div
      role="group"
      aria-label={t('editor.format_bar')}
      data-testid="editor-format-bar"
      className="flex min-w-0 flex-wrap items-center gap-0.5"
    >
      <select
        aria-label={t('editor.fmt_style')}
        data-testid="editor-fmt-heading-select"
        value={activeFormat.blockStyle}
        disabled={inTableCell}
        onMouseDown={(e) => e.stopPropagation()}
        onChange={(e) => onBlockStyle(e.target.value as MarkdownBlockStyle)}
        className="disabled:opacity-40 h-6 min-w-0 max-w-36 shrink-0 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1.5 text-[11px] text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
      >
        <option value="body">{t('editor.fmt_body')}</option>
        <option value="h1">{t('editor.fmt_title')}</option>
        <option value="h2">{t('editor.fmt_subtitle')}</option>
        <option value="h3">{t('editor.fmt_heading3')}</option>
      </select>

      <span className="ov-divider" aria-hidden="true" />

      <div
        className="flex min-w-0 flex-wrap items-center gap-0.5"
        onMouseDown={(e) => e.preventDefault()}
      >
          <button
            type="button"
            data-testid="editor-fmt-bullet-btn"
            aria-label={t('editor.fmt_bullet_list')}
            title={t('editor.fmt_bullet_list')}
            aria-pressed={activeFormat.listKind === 'bullet'}
            disabled={inTableCell}
            onClick={() => onList('bullet')}
            className={`disabled:opacity-40 ov-btn-ghost ov-md-tool shrink-0 ${activeFormat.listKind === 'bullet' ? 'ov-btn-ghost-active' : ''}`}
          >
            <FormatSvg>
              <circle cx="3" cy="4.2" r="1" fill="currentColor" stroke="none" />
              <circle cx="3" cy="8" r="1" fill="currentColor" stroke="none" />
              <circle cx="3" cy="11.8" r="1" fill="currentColor" stroke="none" />
              <path d="M6 4.2h7.5M6 8h7.5M6 11.8h7.5" />
            </FormatSvg>
          </button>
          <button
            type="button"
            data-testid="editor-fmt-ordered-btn"
            aria-label={t('editor.fmt_ordered_list')}
            title={t('editor.fmt_ordered_list')}
            aria-pressed={activeFormat.listKind === 'ordered'}
            disabled={inTableCell}
            onClick={() => onList('ordered')}
            className={`disabled:opacity-40 ov-btn-ghost ov-md-tool shrink-0 ${activeFormat.listKind === 'ordered' ? 'ov-btn-ghost-active' : ''}`}
          >
            <FormatSvg>
              <path
                d="M2.2 3.2h1.2v2.4M2.2 5.6h2.2M2.2 8.2c0-.6.5-1 1.1-1s1.1.4 1.1.9c0 .4-.2.7-.7 1l-1.5 1.1h2.2"
                strokeWidth={1.1}
              />
              <path d="M6.5 4.2h7M6.5 8h7M6.5 11.8h7" />
            </FormatSvg>
          </button>
          <button
            type="button"
            data-testid="editor-fmt-task-btn"
            aria-label={t('editor.fmt_task_list')}
            title={t('editor.fmt_task_list')}
            aria-pressed={activeFormat.listKind === 'task'}
            disabled={inTableCell}
            onClick={() => onList('task')}
            className={`disabled:opacity-40 ov-btn-ghost ov-md-tool shrink-0 ${activeFormat.listKind === 'task' ? 'ov-btn-ghost-active' : ''}`}
          >
            <IconCheckSquare size={14} />
          </button>

          <button
            type="button"
            data-testid="editor-fmt-outdent-btn"
            aria-label={`${t('editor.fmt_outdent')} (Shift+Tab)`}
            title={`${t('editor.fmt_outdent')} (Shift+Tab)`}
            disabled={inTableCell}
            onClick={onOutdent}
            className="disabled:opacity-40 ov-btn-ghost ov-md-tool shrink-0"
          >
            <FormatSvg>
              <path d="M2.5 4h11M6.5 8h7M2.5 12h11M4.8 6.2 2.5 8l2.3 1.8" />
            </FormatSvg>
          </button>
          <button
            type="button"
            data-testid="editor-fmt-indent-btn"
            aria-label={`${t('editor.fmt_indent')} (Tab)`}
            title={`${t('editor.fmt_indent')} (Tab)`}
            disabled={inTableCell}
            onClick={onIndent}
            className="disabled:opacity-40 ov-btn-ghost ov-md-tool shrink-0"
          >
            <FormatSvg>
              <path d="M2.5 4h11M6.5 8h7M2.5 12h11M2.5 6.2 4.8 8l-2.3 1.8" />
            </FormatSvg>
          </button>

          <span className="ov-divider" aria-hidden="true" />

          <button
            type="button"
            data-testid="editor-fmt-bold-btn"
            aria-label={`${t('editor.fmt_bold')} (Ctrl+B)`}
            title={`${t('editor.fmt_bold')} (Ctrl+B)`}
            aria-pressed={activeFormat.bold}
            onClick={onBold}
            className={`ov-btn-ghost ov-md-tool shrink-0 ${activeFormat.bold ? 'ov-btn-ghost-active' : ''}`}
          >
            <FormatSvg>
              <path
                d="M4.5 3h4a2.3 2.3 0 0 1 0 4.6h-4V3Zm0 4.6h4.6a2.5 2.5 0 0 1 0 5.1H4.5V7.6Z"
                strokeWidth={1.8}
              />
            </FormatSvg>
          </button>
          <button
            type="button"
            data-testid="editor-fmt-italic-btn"
            aria-label={`${t('editor.fmt_italic')} (Ctrl+I)`}
            title={`${t('editor.fmt_italic')} (Ctrl+I)`}
            aria-pressed={activeFormat.italic}
            onClick={onItalic}
            className={`ov-btn-ghost ov-md-tool shrink-0 ${activeFormat.italic ? 'ov-btn-ghost-active' : ''}`}
          >
            <FormatSvg>
              <path d="M6.5 3h5M4.5 13h5M9.5 3 6.5 13" />
            </FormatSvg>
          </button>
          <button
            type="button"
            data-testid="editor-fmt-strike-btn"
            aria-label={`${t('editor.fmt_strike')} (Ctrl+Shift+X)`}
            title={`${t('editor.fmt_strike')} (Ctrl+Shift+X)`}
            aria-pressed={activeFormat.strike}
            onClick={onStrike}
            className={`ov-btn-ghost ov-md-tool shrink-0 ${activeFormat.strike ? 'ov-btn-ghost-active' : ''}`}
          >
            <FormatSvg>
              <path d="M2.5 8h11M11 5.2c0-1.3-1.2-2.2-3-2.2-1.7 0-2.9.8-2.9 2 0 .7.4 1.3 1.2 1.6M5 10.8c.2 1.3 1.3 2.2 3.1 2.2 1.8 0 3-.9 3-2.1 0-.7-.4-1.3-1.1-1.6" />
            </FormatSvg>
          </button>

          <span className="ov-divider" aria-hidden="true" />

          <div ref={linkWrapRef} className="relative" onMouseDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              data-testid="editor-fmt-link-btn"
              aria-label={`${t('editor.fmt_link')} (Ctrl+K)`}
              title={`${t('editor.fmt_link')} (Ctrl+K)`}
              aria-expanded={linkOpen}
              aria-haspopup="dialog"
              aria-pressed={Boolean(activeFormat.link)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (linkOpen) {
                  setLinkOpen(false);
                } else {
                  openLinkPopover();
                }
              }}
              className={`ov-btn-ghost ov-md-tool shrink-0 ${linkOpen || activeFormat.link ? 'ov-btn-ghost-active' : ''}`}
            >
              <IconLink size={14} />
            </button>

            {linkOpen && (
              <form
                ref={linkPopoverRef}
                role="dialog"
                aria-label={t('editor.fmt_link')}
                data-testid="editor-fmt-link-popover"
                onSubmit={submitLink}
                style={linkShiftX !== 0 ? { transform: `translateX(${linkShiftX}px)` } : undefined}
                className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-64 max-w-[90vw] flex-col gap-2 rounded-lg p-2.5 text-xs shadow-lg"
              >
                <label className="flex min-w-0 flex-col gap-1">
                  <span className="text-[11px] text-[var(--ov-muted)]">
                    {t('editor.fmt_link_text')}
                  </span>
                  <input
                    ref={linkTextRef}
                    type="text"
                    data-testid="editor-fmt-link-text"
                    value={linkText}
                    onChange={(e) => setLinkText(e.target.value)}
                    className="min-w-0 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none focus:border-[var(--ov-accent)]"
                  />
                </label>
                <label className="flex min-w-0 flex-col gap-1">
                  <span className="text-[11px] text-[var(--ov-muted)]">
                    {t('editor.fmt_link_url')}
                  </span>
                  <input
                    ref={linkUrlRef}
                    type="text"
                    data-testid="editor-fmt-link-url"
                    aria-invalid={linkError ? 'true' : undefined}
                    value={linkUrl}
                    onChange={(e) => {
                      setLinkUrl(e.target.value);
                      if (linkError) setLinkError(false);
                    }}
                    placeholder="https://example.com"
                    className={`min-w-0 rounded border bg-[var(--ov-bg)] px-2 py-1 text-xs text-[var(--ov-fg)] outline-none ${
                      linkError
                        ? 'border-[var(--ov-danger)]'
                        : 'border-[var(--ov-border)] focus:border-[var(--ov-accent)]'
                    }`}
                  />
                  {linkError && (
                    <span
                      role="alert"
                      data-testid="editor-fmt-link-error"
                      className="text-[11px] text-[var(--ov-danger)]"
                    >
                      {t('editor.fmt_link_invalid_url')}
                    </span>
                  )}
                </label>
                <div className="flex items-center justify-between gap-1.5">
                  <div>
                    {editingLinkRange && onRemoveLink && (
                      <button
                        type="button"
                        data-testid="editor-fmt-link-remove"
                        onClick={() => {
                          setLinkOpen(false);
                          onRemoveLink(editingLinkRange);
                        }}
                        className="ov-btn-ghost h-6 px-2 text-[var(--ov-danger)]"
                      >
                        {t('editor.fmt_link_remove')}
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setLinkOpen(false)}
                      className="ov-btn-ghost h-6 px-2"
                    >
                      {t('entitlement.close')}
                    </button>
                    <button
                      type="submit"
                      data-testid="editor-fmt-link-confirm"
                      className="ov-btn-primary h-6 px-2.5"
                    >
                      {t('editor.fmt_link_insert')}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>

          <div ref={tableWrapRef} className="relative">
            <button
              type="button"
              data-testid="editor-fmt-table-btn"
              aria-label={t('editor.fmt_table')}
              title={t('editor.fmt_table')}
              aria-expanded={tableOpen}
              aria-haspopup="dialog"
              disabled={inTableCell}
              onClick={() => {
                setLinkOpen(false);
                setHoverCols(3);
                setHoverRows(2);
                setTableShiftX(0);
                setTableOpen((prev) => !prev);
              }}
              className={`disabled:opacity-40 ov-btn-ghost ov-md-tool shrink-0 ${tableOpen ? 'ov-btn-ghost-active' : ''}`}
            >
              <IconGrid size={14} />
            </button>

            {tableOpen && (
              <div
                ref={tablePopoverRef}
                role="dialog"
                aria-label={t('editor.fmt_table')}
                data-testid="editor-fmt-table-popover"
                style={tableShiftX !== 0 ? { transform: `translateX(${tableShiftX}px)` } : undefined}
                className="ov-popover absolute start-0 top-full z-40 mt-1 flex flex-col gap-1.5 rounded-lg p-2 text-xs shadow-lg"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--ov-muted)]">
                  <span>{t('editor.fmt_table')}</span>
                  <span
                    className="ov-num font-medium text-[var(--ov-fg)]"
                    data-testid="editor-fmt-table-dim"
                  >
                    {t('editor.fmt_table_size', { cols: hoverCols, rows: hoverRows })}
                  </span>
                </div>
                <div
                  className="grid gap-1"
                  style={{ gridTemplateColumns: `repeat(${TABLE_COL_OPTIONS.length}, 1.125rem)` }}
                >
                  {TABLE_ROW_OPTIONS.map((rows) =>
                    TABLE_COL_OPTIONS.map((cols) => {
                      const active = cols <= hoverCols && rows <= hoverRows;
                      return (
                        <button
                          key={`${cols}-${rows}`}
                          type="button"
                          data-testid={`editor-fmt-table-cell-${cols}x${rows}`}
                          aria-label={t('editor.fmt_table_size', { cols, rows })}
                          onMouseEnter={() => {
                            setHoverCols(cols);
                            setHoverRows(rows);
                          }}
                          onFocus={() => {
                            setHoverCols(cols);
                            setHoverRows(rows);
                          }}
                          onClick={() => {
                            setTableOpen(false);
                            onInsertTable(cols, rows);
                          }}
                          className={`h-4.5 w-4.5 rounded-xs border transition-colors ${
                            active
                              ? 'border-[var(--ov-accent)] bg-[var(--ov-accent-soft)]'
                              : 'border-[var(--ov-border)] bg-[var(--ov-bg)] hover:border-[var(--ov-accent)]'
                          }`}
                        />
                      );
                    }),
                  )}
                </div>
              </div>
            )}
          </div>

          <span className="ov-divider" aria-hidden="true" />

          <button
            type="button"
            data-testid="editor-fmt-clear-btn"
            aria-label={t('editor.fmt_clear')}
            title={t('editor.fmt_clear')}
            onClick={onClearFormatting}
            className="ov-btn-ghost ov-md-tool shrink-0"
          >
            <FormatSvg>
              <path d="M3 3.5h8.5M7.2 3.5 5 12.5M9.5 8.5l4 4M13.5 8.5l-4 4" />
            </FormatSvg>
          </button>
      </div>
    </div>
  );
}
