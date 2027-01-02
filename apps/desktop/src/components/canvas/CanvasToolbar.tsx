import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { CanvasEdgeDto } from '../../generated/core';
import { DISMISS_PRIORITY, registerDismissible } from '../../utils/shortcut';
import {
  IconBraces,
  IconCheck,
  IconCheckSquare,
  IconExport,
  IconRedo,
  IconSaveAs,
  IconSearch,
  IconSidebar,
  IconTrash,
  IconUndo,
} from '../Icons';
import { ViewerMoreMenu } from '../ViewerMoreMenu';
import {
  isHexColor,
  parseEdgeStyle,
  TEXT_ALIGN_KINDS,
  TEXT_FONT_FAMILIES,
  TEXT_FONT_SIZES,
  TEXT_FONT_STACKS,
  TEXT_VERTICAL_ALIGN_KINDS,
  type EdgeCurveKind,
  type TextAlignKind,
  type TextCardBg,
  type TextCardBgPreset,
  type TextFontFamily,
  type TextVerticalAlignKind,
} from './blockSchemas';
import type { ActiveTextFormats } from './blocks/RichTextBlock';
import { ColorSpectrumPicker, resolveTextColorCss } from './ColorSpectrumPicker';

export type PaperStyle = 'blank' | 'dots' | 'lines' | 'grid';

export interface CanvasTextFormatActions {
  bg: TextCardBg;
  fontFamily: TextFontFamily;
  fontSize: number;
  textAlign: TextAlignKind;
  verticalAlign: TextVerticalAlignKind;
  activeFormats?: ActiveTextFormats;
  onHeading: () => void;
  onBold: () => void;
  onItalic: () => void;
  onUnderline?: () => void;
  onStrike?: () => void;
  onHighlight: () => void;
  onTodo: () => void;
  onBullet: () => void;
  onOrderedList: () => void;
  onQuote: () => void;
  onDivider: () => void;
  onCode: () => void;
  onCodeBlock?: () => void;
  onSetBg: (bg: TextCardBg) => void;
  /** Goes on writing after the focus was in a field of the toolbar. */
  onResume: () => void;
  onPreviewBg: (bg: TextCardBg | null) => void;
  onSetTextColor: (color: string, commit?: boolean) => void;
  onSetFontFamily: (family: TextFontFamily) => void;
  onSetFontSize: (size: number) => void;
  onSetTextAlign: (align: TextAlignKind) => void;
  onSetVerticalAlign: (vAlign: TextVerticalAlignKind) => void;
  onExportToFile: () => void;
}

function renderHAlignIcon(align: TextAlignKind) {
  if (align === 'center') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <path d="M2.5 3.5h11M4.5 6.8h7M2.5 10h11M4.5 13.2h7" />
      </svg>
    );
  }
  if (align === 'right') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <path d="M2.5 3.5h11M6 6.8h7.5M2.5 10h11M6 13.2h7.5" />
      </svg>
    );
  }
  if (align === 'justify') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <path d="M2.5 3.5h11M2.5 6.8h11M2.5 10h11M2.5 13.2h11" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <path d="M2.5 3.5h11M2.5 6.8h7.5M2.5 10h11M2.5 13.2h7.5" />
    </svg>
  );
}

function renderVAlignIcon(vAlign: TextVerticalAlignKind) {
  if (vAlign === 'middle') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <path d="M2.5 8h11" />
        <path d="M5.5 4.2h5M6.5 11.8h3" />
      </svg>
    );
  }
  if (vAlign === 'bottom') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <path d="M2.5 13h11" />
        <path d="M5 6h6M6.5 9.5h3" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <path d="M2.5 3h11" />
      <path d="M5 6.5h6M6.5 10h3" />
    </svg>
  );
}

const BG_SWATCHES: Record<TextCardBgPreset, string> = {
  default: '--ov-surface',
  yellow: '--ov-hl-0-bg',
  blue: '--ov-hl-1-bg',
  green: '--ov-hl-3-bg',
  rose: '--ov-hl-2-bg',
};

function BackgroundPicker({ format, close }: { format: CanvasTextFormatActions; close: () => void }) {
  const { t } = useTranslation('common');
  const panelRef = useRef<HTMLDivElement>(null);
  const [presetHex, setPresetHex] = useState<string>();
  const preview = useRef(format.onPreviewBg);
  preview.current = format.onPreviewBg;
  const resume = useRef(format.onResume);
  resume.current = format.onResume;

  useLayoutEffect(() => {
    const { bg } = format;
    if (isHexColor(bg)) return;
    const value = getComputedStyle(panelRef.current!).getPropertyValue(BG_SWATCHES[bg]).trim();
    setPresetHex(isHexColor(value) ? value : undefined);
  }, [format.bg]);

  useLayoutEffect(() => {
    const panel = panelRef.current!;
    const toolbar = panel.closest<HTMLElement>('[role="toolbar"]')!;
    const canvas = toolbar.closest<HTMLElement>('.ov-canvas-stage-root');
    const trigger = panel.previousElementSibling as HTMLElement;
    // The swatches may wrap to the beginning of a new row in a narrow pane.
    const place = () => {
      const rtl = getComputedStyle(toolbar).direction === 'rtl';
      const end = rtl ? toolbar.clientWidth - trigger.offsetLeft : trigger.offsetLeft + trigger.offsetWidth;
      panel.style.insetInlineStart = `${Math.max(0, Math.min(end, toolbar.clientWidth) - panel.offsetWidth)}px`;
      if (canvas) panel.style.maxBlockSize = `${Math.max(0, canvas.clientHeight - toolbar.offsetHeight - 8)}px`;
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(toolbar);
    if (canvas) observer?.observe(canvas);
    const restoreEditor = () => {
      if (panel.contains(document.activeElement)) resume.current();
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.target instanceof HTMLInputElement && panel.contains(event.target)) return;
      restoreEditor();
      if (!panel.contains(event.target as Node) && !trigger.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', pointerDown, true);
    const dismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      close();
      return true;
    });
    return () => {
      observer?.disconnect();
      document.removeEventListener('pointerdown', pointerDown, true);
      dismiss();
      restoreEditor();
      preview.current(null);
    };
  }, [close]);

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={t('notes.color_custom')}
      data-ov-bg-picker="true"
      data-testid="richtext-bg-menu"
      className="ov-popover absolute top-full z-40 mt-1 w-56 max-w-full overflow-y-auto rounded-xl shadow-xl"
    >
      <ColorSpectrumPicker
        background
        value={isHexColor(format.bg) ? format.bg : presetHex}
        onChange={(color, commit) => {
          if (color !== 'default' && !isHexColor(color)) return;
          if (commit) format.onSetBg(color);
          else format.onPreviewBg(color);
        }}
        onCancelPreview={() => format.onPreviewBg(null)}
        onClose={close}
      />
    </div>
  );
}

export interface CanvasToolbarProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  notebookTitle?: string;
  sectionTitle?: string;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  canDelete: boolean;
  onDeleteSelection: () => void;
  selectedEdge: CanvasEdgeDto | null;
  onUpdateSelectedEdge: (patch: { curve?: EdgeCurveKind; label?: string }) => void;
  textFormat?: CanvasTextFormatActions | null;
  searchOpen: boolean;
  onToggleSearch: () => void;
  moreMenuWrapRef: RefObject<HTMLDivElement | null>;
  moreMenuOpen: boolean;
  onToggleMoreMenu: () => void;
  onCloseMoreMenu: () => void;
  paperStyle: PaperStyle;
  onChangePaperStyle: (style: PaperStyle) => void;
  onExportOvnote: () => void;
  onExportMarkdownDir: () => void;
  onExportPng: () => void;
  canExportSelection?: boolean;
  onExportSelectionPng?: () => void;
  onExportSelectionMarkdown?: () => void;
  onPrint: () => void;
}

const PAPER_STYLES: readonly PaperStyle[] = ['blank', 'dots', 'lines', 'grid'];

export function CanvasToolbar({
  sidebarOpen,
  onToggleSidebar,
  notebookTitle,
  sectionTitle,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  canDelete,
  onDeleteSelection,
  selectedEdge,
  onUpdateSelectedEdge,
  textFormat,
  searchOpen,
  onToggleSearch,
  moreMenuWrapRef,
  moreMenuOpen,
  onToggleMoreMenu,
  onCloseMoreMenu,
  paperStyle,
  onChangePaperStyle,
  onExportOvnote,
  onExportMarkdownDir,
  onExportPng,
  canExportSelection = false,
  onExportSelectionPng,
  onExportSelectionMarkdown,
  onPrint,
}: CanvasToolbarProps) {
  const { t } = useTranslation('common');
  const [openFmtPopover, setOpenFmtPopover] = useState<'font' | 'size' | 'color' | 'align' | 'bg' | null>(null);
  const closeFmtPopover = useCallback(() => setOpenFmtPopover(null), []);
  const fmtPopWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!textFormat) setOpenFmtPopover(null);
  }, [textFormat]);

  useEffect(() => {
    if (!openFmtPopover || openFmtPopover === 'bg') return;
    const onPointerDown = (ev: PointerEvent) => {
      if (!fmtPopWrapRef.current?.contains(ev.target as Node)) {
        setOpenFmtPopover(null);
      }
    };
    const dismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setOpenFmtPopover(null);
      return true;
    });
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      dismiss();
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [openFmtPopover]);

  return (
    <div
      role="toolbar"
      aria-label={t('shortcuts.group_canvas')}
      className="ov-docbar flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 bg-[var(--ov-bg)]/95 px-2.5 py-1 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-0.5">
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label={t('notes.sidebar_toggle')}
          aria-pressed={sidebarOpen}
          className={`ov-btn-ghost ov-md-tool ov-md-tool-start shrink-0 ${sidebarOpen ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconSidebar size={14} />
        </button>

        {!textFormat && (notebookTitle || sectionTitle) && (
          <div className="ms-1 hidden min-w-0 max-w-[220px] items-center gap-1 text-[11px] text-[var(--ov-muted)] sm:flex">
            {notebookTitle && <span className="min-w-0 truncate">{notebookTitle}</span>}
            {notebookTitle && sectionTitle && <span aria-hidden="true">›</span>}
            {sectionTitle && <span className="min-w-0 truncate font-medium text-[var(--ov-fg)]/80">{sectionTitle}</span>}
          </div>
        )}

        <span className="ov-divider" aria-hidden="true" />
        <button
          type="button"
          data-testid="canvas-undo-btn"
          aria-label={`${t('notes.undo')} (Ctrl+Z)`}
          disabled={!canUndo}
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={onUndo}
          className="ov-btn-ghost ov-md-tool shrink-0 disabled:opacity-40"
        >
          <IconUndo size={14} />
        </button>
        <button
          type="button"
          data-testid="canvas-redo-btn"
          aria-label={`${t('notes.redo')} (Ctrl+Y)`}
          disabled={!canRedo}
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={onRedo}
          className="ov-btn-ghost ov-md-tool shrink-0 disabled:opacity-40"
        >
          <IconRedo size={14} />
        </button>
        <button
          type="button"
          data-testid="canvas-delete-btn"
          aria-label={`${t('notes.delete_selected')} (Del)`}
          disabled={!canDelete}
          onClick={onDeleteSelection}
          className="ov-btn-ghost ov-md-tool shrink-0 text-[var(--ov-danger)] disabled:opacity-40"
        >
          <IconTrash size={14} />
        </button>

        {textFormat && (
          <div
            ref={fmtPopWrapRef}
            data-testid="canvas-text-format-bar"
            onMouseDown={(ev) => ev.preventDefault()}
            className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-0.5"
          >
            <span className="ov-divider" aria-hidden="true" />
            <div className="relative shrink-0">
              <button
                type="button"
                data-testid="richtext-font-family-btn"
                aria-label={t('notes.fmt_font_family')}
                aria-haspopup="menu"
                aria-expanded={openFmtPopover === 'font'}
                onClick={() => setOpenFmtPopover((p) => (p === 'font' ? null : 'font'))}
                className={`ov-btn-ghost ov-md-tool shrink-0 px-1.5 text-[11px] ${
                  openFmtPopover === 'font' ? 'ov-btn-ghost-active' : ''
                }`}
              >
                <span style={{ fontFamily: TEXT_FONT_STACKS[textFormat.fontFamily] }}>
                  {t(`notes.font_${textFormat.fontFamily}`)}
                </span>
              </button>
              {openFmtPopover === 'font' && (
                <div
                  role="menu"
                  data-testid="richtext-font-family-menu"
                  className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-32 flex-col rounded-xl p-1 text-xs shadow-xl"
                >
                  {TEXT_FONT_FAMILIES.map((family) => (
                    <button
                      key={family}
                      type="button"
                      role="menuitemradio"
                      aria-checked={textFormat.fontFamily === family}
                      data-testid={`richtext-font-family-${family}`}
                      onClick={() => {
                        textFormat.onSetFontFamily(family);
                        setOpenFmtPopover(null);
                      }}
                      className={`ov-menu-item justify-between gap-2 rounded-lg py-1 ${
                        textFormat.fontFamily === family ? 'ov-menu-item-active' : ''
                      }`}
                    >
                      <span style={{ fontFamily: TEXT_FONT_STACKS[family] }}>
                        {t(`notes.font_${family}`)}
                      </span>
                      {textFormat.fontFamily === family && <IconCheck size={12} className="shrink-0" />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="relative shrink-0">
              <button
                type="button"
                data-testid="richtext-font-size-btn"
                aria-label={t('notes.fmt_font_size')}
                aria-haspopup="menu"
                aria-expanded={openFmtPopover === 'size'}
                onClick={() => setOpenFmtPopover((p) => (p === 'size' ? null : 'size'))}
                className={`ov-btn-ghost ov-md-tool ov-num shrink-0 px-1.5 text-[11px] ${
                  openFmtPopover === 'size' ? 'ov-btn-ghost-active' : ''
                }`}
              >
                {textFormat.fontSize}
              </button>
              {openFmtPopover === 'size' && (
                <div
                  role="menu"
                  data-testid="richtext-font-size-menu"
                  className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-20 flex-col rounded-xl p-1 text-xs shadow-xl"
                >
                  {TEXT_FONT_SIZES.map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      role="menuitemradio"
                      aria-checked={textFormat.fontSize === sz}
                      data-testid={`richtext-font-size-${sz}`}
                      onClick={() => {
                        textFormat.onSetFontSize(sz);
                        setOpenFmtPopover(null);
                      }}
                      className={`ov-menu-item ov-num justify-between gap-1 rounded-lg py-1 ${
                        textFormat.fontSize === sz ? 'ov-menu-item-active' : ''
                      }`}
                    >
                      <span>{sz}</span>
                      {textFormat.fontSize === sz && <IconCheck size={12} className="shrink-0" />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="relative shrink-0">
              <button
                type="button"
                data-testid="richtext-text-color-btn"
                aria-label={t('notes.fmt_text_color')}
                aria-haspopup="menu"
                aria-expanded={openFmtPopover === 'color'}
                onClick={() => setOpenFmtPopover((p) => (p === 'color' ? null : 'color'))}
                className={`ov-btn-ghost ov-md-tool shrink-0 ${
                  openFmtPopover === 'color' ? 'ov-btn-ghost-active' : ''
                }`}
              >
                <span className="flex flex-col items-center justify-center leading-none">
                  <span className="text-[11px] font-semibold">A</span>
                  <span
                    aria-hidden="true"
                    className="mt-[1px] h-[2px] w-3 rounded-full"
                    style={{
                      backgroundColor: resolveTextColorCss(textFormat.activeFormats?.textColor),
                    }}
                  />
                </span>
              </button>
              {openFmtPopover === 'color' && (
                <div
                  role="menu"
                  data-testid="richtext-text-color-menu"
                  className="ov-popover absolute start-0 top-full z-40 mt-1 w-56 rounded-xl shadow-xl"
                >
                  <ColorSpectrumPicker
                    value={textFormat.activeFormats?.textColor}
                    onChange={(color, commit) => textFormat.onSetTextColor(color, commit)}
                    onClose={() => setOpenFmtPopover(null)}
                  />
                </div>
              )}
            </div>

            <div className="relative shrink-0">
              <button
                type="button"
                data-testid="richtext-align-btn"
                aria-label={t('notes.fmt_align')}
                aria-haspopup="menu"
                aria-expanded={openFmtPopover === 'align'}
                onClick={() => setOpenFmtPopover((p) => (p === 'align' ? null : 'align'))}
                className={`ov-btn-ghost ov-md-tool shrink-0 ${
                  openFmtPopover === 'align' ? 'ov-btn-ghost-active' : ''
                }`}
              >
                {renderHAlignIcon(textFormat.textAlign)}
              </button>
              {openFmtPopover === 'align' && (
                <div
                  role="menu"
                  data-testid="richtext-align-menu"
                  className="ov-popover absolute start-0 top-full z-40 mt-1 flex w-44 flex-col gap-1.5 rounded-xl p-2 shadow-xl"
                >
                  <div className="flex items-center justify-between gap-1">
                    {TEXT_ALIGN_KINDS.map((align) => {
                      const active = textFormat.textAlign === align;
                      const labelKey =
                        align === 'left'
                          ? 'notes.align_left'
                          : align === 'center'
                            ? 'notes.align_center'
                            : align === 'right'
                              ? 'notes.align_right'
                              : 'notes.align_justify';
                      return (
                        <button
                          key={align}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          aria-label={t(labelKey)}
                          title={t(labelKey)}
                          data-testid={`richtext-align-${align}`}
                          onClick={() => {
                            textFormat.onSetTextAlign(align);
                            setOpenFmtPopover(null);
                          }}
                          className={`ov-btn-ghost h-7 w-8 shrink-0 px-0! ${
                            active ? 'ov-btn-ghost-active' : ''
                          }`}
                        >
                          {renderHAlignIcon(align)}
                        </button>
                      );
                    })}
                  </div>
                  <div className="h-px w-full bg-[var(--ov-border-subtle)]" aria-hidden="true" />
                  <div className="flex items-center justify-between gap-1">
                    {TEXT_VERTICAL_ALIGN_KINDS.map((vAlign) => {
                      const active = textFormat.verticalAlign === vAlign;
                      const labelKey =
                        vAlign === 'top'
                          ? 'notes.align_top'
                          : vAlign === 'middle'
                            ? 'notes.align_middle'
                            : 'notes.align_bottom';
                      return (
                        <button
                          key={vAlign}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          aria-label={t(labelKey)}
                          title={t(labelKey)}
                          data-testid={`richtext-valign-${vAlign}`}
                          onClick={() => {
                            textFormat.onSetVerticalAlign(vAlign);
                            setOpenFmtPopover(null);
                          }}
                          className={`ov-btn-ghost h-7 flex-1 px-0! ${
                            active ? 'ov-btn-ghost-active' : ''
                          }`}
                        >
                          {renderVAlignIcon(vAlign)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <span className="ov-divider" aria-hidden="true" />
            <button
              type="button"
              data-testid="richtext-fmt-heading"
              aria-label={t('notes.fmt_heading')}
              aria-pressed={Boolean(textFormat.activeFormats?.h1 || textFormat.activeFormats?.h2)}
              onClick={textFormat.onHeading}
              className={`ov-btn-ghost ov-md-tool shrink-0 text-[12px] font-semibold ${
                textFormat.activeFormats?.h1 || textFormat.activeFormats?.h2
                  ? 'ov-btn-ghost-active'
                  : ''
              }`}
            >
              H
            </button>
            <button
              type="button"
              data-testid="richtext-fmt-bold"
              aria-label={`${t('notes.fmt_bold')} (Ctrl+B)`}
              aria-pressed={Boolean(textFormat.activeFormats?.bold)}
              onClick={textFormat.onBold}
              className={`ov-btn-ghost ov-md-tool shrink-0 text-[12px] font-bold ${
                textFormat.activeFormats?.bold ? 'ov-btn-ghost-active' : ''
              }`}
            >
              B
            </button>
            <button
              type="button"
              aria-label={`${t('notes.fmt_italic')} (Ctrl+I)`}
              aria-pressed={Boolean(textFormat.activeFormats?.italic)}
              onClick={textFormat.onItalic}
              className={`ov-btn-ghost ov-md-tool shrink-0 text-[12px] italic ${
                textFormat.activeFormats?.italic ? 'ov-btn-ghost-active' : ''
              }`}
            >
              I
            </button>
            {textFormat.onUnderline && (
              <button
                type="button"
                aria-label={`${t('notes.fmt_underline')} (Ctrl+U)`}
                aria-pressed={Boolean(textFormat.activeFormats?.underline)}
                onClick={textFormat.onUnderline}
                className={`ov-btn-ghost ov-md-tool shrink-0 text-[12px] underline ${
                  textFormat.activeFormats?.underline ? 'ov-btn-ghost-active' : ''
                }`}
              >
                U
              </button>
            )}
            {textFormat.onStrike && (
              <button
                type="button"
                aria-label={t('notes.fmt_strike')}
                aria-pressed={Boolean(textFormat.activeFormats?.strike)}
                onClick={textFormat.onStrike}
                className={`ov-btn-ghost ov-md-tool shrink-0 text-[12px] line-through ${
                  textFormat.activeFormats?.strike ? 'ov-btn-ghost-active' : ''
                }`}
              >
                S
              </button>
            )}
            <button
              type="button"
              data-testid="richtext-fmt-highlight"
              aria-label={t('notes.fmt_highlight')}
              aria-pressed={Boolean(textFormat.activeFormats?.highlight)}
              onClick={textFormat.onHighlight}
              className={`ov-btn-ghost ov-md-tool shrink-0 ${
                textFormat.activeFormats?.highlight ? 'ov-btn-ghost-active' : ''
              }`}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m9.5 3.5 3 3-6.2 6.2H3.3v-3L9.5 3.5Z" />
                <path d="M2.5 14h11" />
              </svg>
            </button>
            <button
              type="button"
              data-testid="richtext-fmt-todo"
              aria-label={t('notes.fmt_todo')}
              aria-pressed={Boolean(textFormat.activeFormats?.todo)}
              onClick={textFormat.onTodo}
              className={`ov-btn-ghost ov-md-tool shrink-0 ${
                textFormat.activeFormats?.todo ? 'ov-btn-ghost-active' : ''
              }`}
            >
              <IconCheckSquare size={14} />
            </button>
            <button
              type="button"
              data-testid="richtext-fmt-bullet"
              aria-label={t('notes.fmt_bullet')}
              aria-pressed={Boolean(textFormat.activeFormats?.ul)}
              onClick={textFormat.onBullet}
              className={`ov-btn-ghost ov-md-tool shrink-0 ${
                textFormat.activeFormats?.ul ? 'ov-btn-ghost-active' : ''
              }`}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
                <circle cx="3" cy="4" r="1" fill="currentColor" stroke="none" />
                <circle cx="3" cy="8" r="1" fill="currentColor" stroke="none" />
                <circle cx="3" cy="12" r="1" fill="currentColor" stroke="none" />
                <path d="M6 4h7.5M6 8h7.5M6 12h7.5" />
              </svg>
            </button>
            <button
              type="button"
              data-testid="richtext-fmt-ordered"
              aria-label={t('notes.fmt_numbered')}
              aria-pressed={Boolean(textFormat.activeFormats?.ol)}
              onClick={textFormat.onOrderedList}
              className={`ov-btn-ghost ov-md-tool shrink-0 ${
                textFormat.activeFormats?.ol ? 'ov-btn-ghost-active' : ''
              }`}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.2 3.2 3.2 2.4v3.2" strokeWidth="1.2" />
                <path d="M2.1 8.1c0-.6.5-1 1.1-1 .5 0 1 .4 1 .9 0 .4-.3.7-.7 1l-1.4 1h2.2" strokeWidth="1.15" />
                <path d="M2.1 12.2c.2-.3.6-.5 1-.5.6 0 1 .3 1 .8s-.4.7-.8.7c.4 0 .9.3.9.8s-.4.9-1.1.9c-.4 0-.8-.2-1-.5" strokeWidth="1.1" />
                <path d="M6.5 4h7M6.5 8h7M6.5 12h7" />
              </svg>
            </button>
            <button
              type="button"
              data-testid="richtext-fmt-quote"
              aria-label={t('notes.fmt_quote')}
              aria-pressed={Boolean(textFormat.activeFormats?.quote)}
              onClick={textFormat.onQuote}
              className={`ov-btn-ghost ov-md-tool shrink-0 ${
                textFormat.activeFormats?.quote ? 'ov-btn-ghost-active' : ''
              }`}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 4v8" />
                <path d="M6.5 5.5h6.5M6.5 8.5h5M6.5 11.5h3.5" />
              </svg>
            </button>
            <button
              type="button"
              data-testid="richtext-fmt-divider"
              aria-label={t('notes.fmt_divider')}
              onClick={textFormat.onDivider}
              className="ov-btn-ghost ov-md-tool shrink-0"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M2.5 8h11" />
              </svg>
            </button>
            <button
              type="button"
              data-testid="richtext-fmt-code"
              aria-label={t('notes.fmt_code')}
              title={t('notes.fmt_code')}
              aria-pressed={Boolean(textFormat.activeFormats?.code)}
              onClick={textFormat.onCode}
              className={`ov-btn-ghost ov-md-tool shrink-0 ${
                textFormat.activeFormats?.code ? 'ov-btn-ghost-active' : ''
              }`}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9.2 3.2 6.8 12.8" />
              </svg>
            </button>
            {textFormat.onCodeBlock && (
              <button
                type="button"
                data-testid="richtext-fmt-code-block"
                aria-label={t('notes.fmt_code_block')}
                title={t('notes.fmt_code_block')}
                aria-pressed={Boolean(textFormat.activeFormats?.codeBlock)}
                onClick={textFormat.onCodeBlock}
                className={`ov-btn-ghost ov-md-tool shrink-0 ${
                  textFormat.activeFormats?.codeBlock ? 'ov-btn-ghost-active' : ''
                }`}
              >
                <IconBraces size={14} />
              </button>
            )}
            <button
              type="button"
              data-testid="richtext-export-file-btn"
              aria-label={t('notes.export_to_file')}
              onClick={textFormat.onExportToFile}
              className="ov-btn-ghost ov-md-tool shrink-0"
            >
              <IconSaveAs size={14} />
            </button>
            <div className="ms-1 flex shrink-0 items-center gap-1 border-s border-[var(--ov-border-subtle)] ps-1.5">
              {(Object.keys(BG_SWATCHES) as TextCardBgPreset[]).map(bg => (
                <button
                  key={bg}
                  type="button"
                  data-testid={`richtext-bg-${bg}`}
                  aria-label={t(`notes.color_${bg}`)}
                  title={t(`notes.color_${bg}`)}
                  aria-pressed={textFormat.bg === bg}
                  onClick={() => textFormat.onSetBg(bg)}
                  style={{ backgroundColor: `var(${BG_SWATCHES[bg]})` }}
                  className={`h-3.5 w-3.5 rounded-full border ${
                    textFormat.bg === bg
                      ? 'border-[var(--ov-fg)] ring-1 ring-[var(--ov-fg)]/40'
                      : 'border-[var(--ov-border)]'
                  }`}
                />
              ))}
              <button
                type="button"
                data-testid="richtext-bg-custom"
                title={t('notes.color_custom')}
                aria-label={t('notes.color_custom')}
                aria-haspopup="dialog"
                aria-expanded={openFmtPopover === 'bg'}
                aria-pressed={isHexColor(textFormat.bg)}
                onClick={() => setOpenFmtPopover(p => p === 'bg' ? null : 'bg')}
                className="h-3.5 w-3.5 rounded-full border border-[var(--ov-border)] aria-pressed:border-[var(--ov-fg)] aria-pressed:ring-1 aria-pressed:ring-[var(--ov-fg)]/40"
                style={{ background: isHexColor(textFormat.bg) ? textFormat.bg : 'conic-gradient(#f44,#fd4,#4d8,#4df,#75f,#f5b,#f44)' }}
              />
              {openFmtPopover === 'bg' && <BackgroundPicker format={textFormat} close={closeFmtPopover} />}
            </div>
          </div>
        )}

        {selectedEdge && (
          <div className="ms-1 flex shrink-0 items-center gap-1 rounded-lg border border-[var(--ov-border-subtle)] bg-[var(--ov-surface)] px-1.5 py-0.5">
            {(['bezier', 'straight', 'step'] as EdgeCurveKind[]).map((curve) => {
              const active = (parseEdgeStyle(selectedEdge.style_json).curve ?? 'bezier') === curve;
              return (
                <button
                  key={curve}
                  type="button"
                  data-testid={`canvas-edge-curve-${curve}`}
                  onClick={() => onUpdateSelectedEdge({ curve })}
                  className={`h-5 rounded px-1.5 text-[10px] ${
                    active ? 'bg-[var(--ov-accent-soft)] font-medium' : 'text-[var(--ov-muted)]'
                  }`}
                >
                  {t(`notes.edge_${curve}`)}
                </button>
              );
            })}
            <input
              type="text"
              aria-label={t('notes.edge_label_placeholder')}
              data-testid="canvas-edge-label-input"
              value={selectedEdge.label ?? ''}
              placeholder={t('notes.edge_label_placeholder')}
              onChange={(ev) => onUpdateSelectedEdge({ label: ev.target.value })}
              className="h-5 w-24 rounded border border-[var(--ov-border)] bg-[var(--ov-bg)] px-1 text-[10px] outline-none"
            />
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          data-testid="canvas-search-btn"
          aria-label={`${t('notes.search_canvas')} (Ctrl+F)`}
          aria-pressed={searchOpen}
          onClick={onToggleSearch}
          className={`ov-btn-ghost ov-md-tool shrink-0 ${searchOpen ? 'ov-btn-ghost-active' : ''}`}
        >
          <IconSearch size={14} />
        </button>

        <ViewerMoreMenu
          wrapRef={moreMenuWrapRef}
          open={moreMenuOpen}
          label={t('notes.more_actions')}
          onToggle={onToggleMoreMenu}
          buttonTestId="canvas-more-menu-btn"
          menuTestId="canvas-more-menu"
          menuClassName="w-56"
        >
          <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--ov-muted)]">
            {t('notes.paper_style')}
          </div>
          {PAPER_STYLES.map((style) => (
            <button
              key={style}
              type="button"
              role="menuitemradio"
              aria-checked={paperStyle === style}
              data-testid={`canvas-paper-${style}`}
              onClick={() => {
                onChangePaperStyle(style);
                onCloseMoreMenu();
              }}
              className={`ov-menu-item justify-between gap-2 ${paperStyle === style ? 'ov-menu-item-active' : ''}`}
            >
              <span className="truncate">{t(`notes.paper_${style}`)}</span>
              {paperStyle === style && <IconCheck size={12} className="shrink-0" />}
            </button>
          ))}
          <div className="ov-menu-separator" />
          <button
            type="button"
            role="menuitem"
            data-testid="canvas-export-png-btn"
            onClick={() => {
              onCloseMoreMenu();
              onExportPng();
            }}
            className="ov-menu-item gap-2"
          >
            <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
            <span className="truncate">{t('notes.export_png')}</span>
          </button>
          {canExportSelection && onExportSelectionPng && (
            <button
              type="button"
              role="menuitem"
              data-testid="canvas-export-selection-png-btn"
              onClick={() => {
                onCloseMoreMenu();
                onExportSelectionPng();
              }}
              className="ov-menu-item gap-2"
            >
              <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('notes.export_selection_png')}</span>
            </button>
          )}
          {canExportSelection && onExportSelectionMarkdown && (
            <button
              type="button"
              role="menuitem"
              data-testid="canvas-export-selection-md-btn"
              onClick={() => {
                onCloseMoreMenu();
                onExportSelectionMarkdown();
              }}
              className="ov-menu-item gap-2"
            >
              <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
              <span className="truncate">{t('notes.export_selection_markdown')}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            data-testid="canvas-print-btn"
            onClick={() => {
              onCloseMoreMenu();
              onPrint();
            }}
            className="ov-menu-item gap-2"
          >
            <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
            <span className="truncate">{t('notes.print_page')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="canvas-export-ovnote-btn"
            onClick={() => {
              onCloseMoreMenu();
              onExportOvnote();
            }}
            className="ov-menu-item gap-2"
          >
            <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
            <span className="truncate">{t('notes.export_ovnote')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="canvas-export-markdown-btn"
            onClick={() => {
              onCloseMoreMenu();
              onExportMarkdownDir();
            }}
            className="ov-menu-item gap-2"
          >
            <IconExport size={14} className="shrink-0 text-[var(--ov-muted)]" />
            <span className="truncate">{t('notes.export_markdown')}</span>
          </button>
        </ViewerMoreMenu>
      </div>
    </div>
  );
}
