import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  EpubBuiltInFontFamily,
  EpubFontFamily,
  EpubFontWeight,
  EpubFootnoteDisplay,
  EpubLayoutMode,
  EpubMeasureWidth,
  EpubParagraphIndent,
  EpubParagraphSpacing,
  EpubStyleMode,
  EpubTextAlign,
  EpubVerticalStepMode,
  EpubWritingMode,
} from '../../types/epub';
import {
  detectAvailableSystemReadingFonts,
  LETTER_SPACINGS,
  sanitizeSystemFontName,
  WORD_SPACINGS,
} from './epubPagination';
import { formatDecimal, formatInteger } from './epubFormat';

export const LAYOUT_OPTIONS: { id: EpubLayoutMode; key: string }[] = [
  { id: 'scroll', key: 'epub_viewer.layout_scroll' },
  { id: 'single', key: 'epub_viewer.layout_single' },
  { id: 'spread', key: 'epub_viewer.layout_spread' },
];

interface EpubTypographyPopoverProps {
  isFixedLayout: boolean;
  layout: EpubLayoutMode;
  fxlSpreadEnabled: boolean;
  lineHeight: number;
  marginPx: number;
  letterSpacing?: number;
  wordSpacing?: number;
  paragraphIndent?: EpubParagraphIndent;
  fontFamily: EpubFontFamily;
  styleMode: EpubStyleMode;
  textAlign: EpubTextAlign;
  hyphens: boolean;
  orphanTighten: boolean;
  measureWidth: EpubMeasureWidth;
  paragraphSpacing?: EpubParagraphSpacing;
  fontWeight?: EpubFontWeight;
  codeLineNumbers?: boolean;
  footnoteDisplay?: EpubFootnoteDisplay;
  showRuby?: boolean;
  writingMode: EpubWritingMode;
  verticalStepMode: EpubVerticalStepMode;
  onChangeLayout: (next: EpubLayoutMode) => void;
  onToggleFxlSpread: () => void;
  onStepLineHeight: (dir: 1 | -1) => void;
  onStepMargin: (dir: 1 | -1) => void;
  onChangeLetterSpacing?: (next: number) => void;
  onChangeWordSpacing?: (next: number) => void;
  onChangeParagraphIndent?: (next: EpubParagraphIndent) => void;
  onChangeFontFamily: (next: EpubFontFamily) => void;
  onChangeStyleMode: (next: EpubStyleMode) => void;
  onChangeTextAlign: (next: EpubTextAlign) => void;
  onToggleHyphens: () => void;
  onToggleOrphanTighten: () => void;
  onChangeMeasureWidth: (next: EpubMeasureWidth) => void;
  onChangeParagraphSpacing?: (next: EpubParagraphSpacing) => void;
  onChangeFontWeight?: (next: EpubFontWeight) => void;
  onToggleCodeLineNumbers?: () => void;
  onChangeFootnoteDisplay?: (next: EpubFootnoteDisplay) => void;
  onToggleShowRuby?: () => void;
  onChangeWritingMode: (next: EpubWritingMode) => void;
  onChangeVerticalStepMode: (next: EpubVerticalStepMode) => void;
  defaultsSaved?: boolean;
  onSaveAsDefault?: () => void;
  onResetTypography?: () => void;
}

const FONT_PRESET_OPTIONS: { id: EpubBuiltInFontFamily; key: string }[] = [
  { id: 'publisher', key: 'epub_viewer.font_publisher' },
  { id: 'serif', key: 'epub_viewer.font_serif' },
  { id: 'sans', key: 'epub_viewer.font_sans' },
  { id: 'system_sans', key: 'epub_viewer.font_system_sans' },
  { id: 'mono', key: 'epub_viewer.font_mono' },
];

export function EpubTypographyPopover({
  isFixedLayout,
  layout,
  fxlSpreadEnabled,
  lineHeight,
  marginPx,
  letterSpacing = 0,
  wordSpacing = 0,
  paragraphIndent = 'publisher',
  fontFamily,
  styleMode,
  textAlign,
  hyphens,
  orphanTighten,
  measureWidth,
  paragraphSpacing = 'normal',
  fontWeight = 'normal',
  codeLineNumbers = false,
  footnoteDisplay = 'popup',
  showRuby = true,
  writingMode,
  verticalStepMode,
  onChangeLayout,
  onToggleFxlSpread,
  onStepLineHeight,
  onStepMargin,
  onChangeLetterSpacing,
  onChangeWordSpacing,
  onChangeParagraphIndent,
  onChangeFontFamily,
  onChangeStyleMode,
  onChangeTextAlign,
  onToggleHyphens,
  onToggleOrphanTighten,
  onChangeMeasureWidth,
  onChangeParagraphSpacing,
  onChangeFontWeight,
  onToggleCodeLineNumbers,
  onChangeFootnoteDisplay,
  onToggleShowRuby,
  onChangeWritingMode,
  onChangeVerticalStepMode,
  defaultsSaved = false,
  onSaveAsDefault,
  onResetTypography,
}: EpubTypographyPopoverProps) {
  const { t, i18n } = useTranslation('common');
  const locale = i18n.language;

  const systemFonts = useMemo(() => {
    const detected = detectAvailableSystemReadingFonts();
    const names = detected.map((f) => f.name);
    if (fontFamily.startsWith('system:')) {
      const current = sanitizeSystemFontName(fontFamily.slice('system:'.length));
      if (current && !names.includes(current)) {
        return [current, ...names];
      }
    }
    return names;
  }, [fontFamily]);

  return (
    <div
      data-testid="epub-typography-popover"
      role="dialog"
      aria-label={t('epub_viewer.typography_toggle')}
      className="ov-popover absolute end-0 top-full z-40 mt-1.5 flex max-h-[calc(100vh-6rem)] w-72 flex-col gap-2.5 overflow-y-auto rounded-xl p-3 text-xs text-[var(--ov-popover-fg)]"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[var(--ov-muted)]">{t('epub_viewer.section_layout')}</span>
        {isFixedLayout ? (
          <button
            type="button"
            data-testid="epub-fxl-spread-btn"
            aria-pressed={fxlSpreadEnabled}
            onClick={onToggleFxlSpread}
            className={`rounded-md border px-2.5 py-1 transition-colors ${
              fxlSpreadEnabled
                ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] font-medium text-[var(--ov-popover-fg)]'
                : 'border-[var(--ov-border)] bg-[var(--ov-surface)] hover:bg-[var(--ov-popover-hover)]'
            }`}
          >
            {t('epub_viewer.fxl_spread_toggle')}
          </button>
        ) : (
          <div className="ov-segmented">
            {LAYOUT_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={layout === opt.id}
                onClick={() => onChangeLayout(opt.id)}
                className={`ov-seg-item ${layout === opt.id ? 'ov-seg-item-active' : ''}`}
              >
                {t(opt.key)}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-[var(--ov-border-subtle)] pt-2">
        <span className="text-[var(--ov-muted)]">{t('epub_viewer.style_mode')}</span>
        <div className="ov-segmented">
          <button
            type="button"
            aria-pressed={styleMode === 'publisher'}
            onClick={() => onChangeStyleMode('publisher')}
            className={`ov-seg-item ${styleMode === 'publisher' ? 'ov-seg-item-active' : ''}`}
          >
            {t('epub_viewer.style_publisher')}
          </button>
          <button
            type="button"
            aria-pressed={styleMode === 'clean'}
            onClick={() => onChangeStyleMode('clean')}
            className={`ov-seg-item ${styleMode === 'clean' ? 'ov-seg-item-active' : ''}`}
          >
            {t('epub_viewer.style_clean')}
          </button>
        </div>
      </div>

      {!isFixedLayout && (
        <>
      <div className="grid grid-cols-2 gap-1.5 border-t border-[var(--ov-border-subtle)] pt-2">
        {([
          {
            testId: 'epub-line-height',
            label: t('epub_viewer.line_height'),
            value: formatDecimal(locale, lineHeight),
            onStep: onStepLineHeight,
          },
          {
            testId: 'epub-margin',
            label: t('epub_viewer.margin'),
            value: t('epub_viewer.value_px', { value: formatInteger(locale, marginPx) }),
            onStep: onStepMargin,
          },
        ] as const).map((row) => (
          <div
            key={row.testId}
            className="flex items-center justify-between gap-1 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-1 py-1"
          >
            <button
              type="button"
              data-testid={`${row.testId}-dec`}
              aria-label={t('epub_viewer.setting_value', { label: row.label, value: '−' })}
              onClick={() => row.onStep(-1)}
              className="rounded px-1.5 py-0.5 hover:bg-[var(--ov-popover-hover)]"
            >
              −
            </button>
            <span className="min-w-0 truncate text-center">
              {t('epub_viewer.setting_value', { label: row.label, value: row.value })}
            </span>
            <button
              type="button"
              data-testid={`${row.testId}-inc`}
              aria-label={t('epub_viewer.setting_value', { label: row.label, value: '+' })}
              onClick={() => row.onStep(1)}
              className="rounded px-1.5 py-0.5 hover:bg-[var(--ov-popover-hover)]"
            >
              +
            </button>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <select
          data-testid="epub-font-select"
          aria-label={t('epub_viewer.font_select_label')}
          value={fontFamily}
          onChange={(e) => onChangeFontFamily(e.target.value as EpubFontFamily)}
          className="min-w-0 w-full truncate rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 py-1.5 text-xs text-[var(--ov-popover-fg)] transition-colors hover:bg-[var(--ov-popover-hover)] focus:border-[var(--ov-accent)] focus:outline-none"
        >
          <optgroup label={t('epub_viewer.font_group_presets')}>
            {FONT_PRESET_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {t(opt.key)}
              </option>
            ))}
          </optgroup>
          {systemFonts.length > 0 && (
            <optgroup label={t('epub_viewer.font_group_system')}>
              {systemFonts.map((name) => (
                <option key={name} value={`system:${name}`}>
                  {name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <div className="ov-segmented">
          <button
            type="button"
            data-testid="epub-writing-horizontal"
            aria-pressed={writingMode === 'horizontal'}
            onClick={() => onChangeWritingMode('horizontal')}
            className={`ov-seg-item flex-1 ${
              writingMode === 'horizontal' ? 'ov-seg-item-active' : ''
            }`}
          >
            {t('epub_viewer.writing_horizontal')}
          </button>
          <button
            type="button"
            data-testid="epub-writing-vertical"
            aria-pressed={writingMode === 'vertical'}
            onClick={() => onChangeWritingMode('vertical')}
            className={`ov-seg-item flex-1 ${
              writingMode === 'vertical' ? 'ov-seg-item-active' : ''
            }`}
          >
            {t('epub_viewer.writing_vertical')}
          </button>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-[var(--ov-border-subtle)] pt-2">
        <span className="text-[var(--ov-muted)]">{t('epub_viewer.text_align')}</span>
        <div className="ov-segmented">
          {(
            [
              ['auto', 'epub_viewer.align_auto'],
              ['justify', 'epub_viewer.align_justify'],
              ['start', 'epub_viewer.align_start'],
            ] as const
          ).map(([id, key]) => (
            <button
              key={id}
              type="button"
              data-testid={`epub-align-${id}`}
              aria-pressed={textAlign === id}
              onClick={() => onChangeTextAlign(id)}
              className={`ov-seg-item ${textAlign === id ? 'ov-seg-item-active' : ''}`}
            >
              {t(key)}
            </button>
          ))}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="text-[var(--ov-muted)]">{t('epub_viewer.measure_width')}</span>
        <div className="ov-segmented">
          {(
            [
              ['narrow', 'epub_viewer.measure_narrow'],
              ['normal', 'epub_viewer.measure_normal'],
              ['wide', 'epub_viewer.measure_wide'],
            ] as const
          ).map(([id, key]) => (
            <button
              key={id}
              type="button"
              data-testid={`epub-measure-${id}`}
              aria-pressed={measureWidth === id}
              onClick={() => onChangeMeasureWidth(id)}
              className={`ov-seg-item ${measureWidth === id ? 'ov-seg-item-active' : ''}`}
            >
              {t(key)}
            </button>
          ))}
        </div>
      </div>

      {onChangeParagraphSpacing && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--ov-muted)]">{t('epub_viewer.para_spacing')}</span>
          <div className="ov-segmented">
            {(
              [
                ['compact', 'epub_viewer.spacing_compact'],
                ['normal', 'epub_viewer.spacing_normal'],
                ['relaxed', 'epub_viewer.spacing_relaxed'],
              ] as const
            ).map(([id, key]) => (
              <button
                key={id}
                type="button"
                data-testid={`epub-spacing-${id}`}
                aria-pressed={paragraphSpacing === id}
                onClick={() => onChangeParagraphSpacing(id)}
                className={`ov-seg-item ${paragraphSpacing === id ? 'ov-seg-item-active' : ''}`}
              >
                {t(key)}
              </button>
            ))}
          </div>
        </div>
      )}

      {(onChangeLetterSpacing || onChangeWordSpacing) && (
        <>
          {([
            {
              testId: 'epub-letter-spacing',
              label: t('epub_viewer.letter_spacing'),
              values: LETTER_SPACINGS,
              current: letterSpacing,
              onChange: onChangeLetterSpacing,
            },
            {
              testId: 'epub-word-spacing',
              label: t('epub_viewer.word_spacing'),
              values: WORD_SPACINGS,
              current: wordSpacing,
              onChange: onChangeWordSpacing,
            },
          ] as const).map(
            (row) =>
              row.onChange && (
                <div key={row.testId} className="flex items-center justify-between gap-2">
                  <span className="text-[var(--ov-muted)]">{row.label}</span>
                  <div className="ov-segmented">
                    {row.values.map((v) => (
                      <button
                        key={v}
                        type="button"
                        data-testid={`${row.testId}-${v}`}
                        aria-pressed={row.current === v}
                        onClick={() => row.onChange?.(v)}
                        className={`ov-seg-item ${row.current === v ? 'ov-seg-item-active' : ''}`}
                      >
                        {v === 0 ? '0' : `+${formatDecimal(locale, v)}`}
                      </button>
                    ))}
                  </div>
                </div>
              ),
          )}
        </>
      )}

      {onChangeParagraphIndent && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--ov-muted)]">{t('epub_viewer.para_indent')}</span>
          <div className="ov-segmented">
            {(
              [
                ['publisher', 'epub_viewer.indent_publisher'],
                ['none', 'epub_viewer.indent_none'],
                ['indent', 'epub_viewer.indent_first'],
              ] as const
            ).map(([id, key]) => (
              <button
                key={id}
                type="button"
                data-testid={`epub-indent-${id}`}
                aria-pressed={paragraphIndent === id}
                onClick={() => onChangeParagraphIndent(id)}
                className={`ov-seg-item ${paragraphIndent === id ? 'ov-seg-item-active' : ''}`}
              >
                {t(key)}
              </button>
            ))}
          </div>
        </div>
      )}

      {onChangeFontWeight && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--ov-muted)]">{t('epub_viewer.font_weight')}</span>
          <div className="ov-segmented">
            {(
              [
                ['normal', 'epub_viewer.weight_normal'],
                ['medium', 'epub_viewer.weight_medium'],
              ] as const
            ).map(([id, key]) => (
              <button
                key={id}
                type="button"
                data-testid={`epub-weight-${id}`}
                aria-pressed={fontWeight === id}
                onClick={() => onChangeFontWeight(id)}
                className={`ov-seg-item ${fontWeight === id ? 'ov-seg-item-active' : ''}`}
              >
                {t(key)}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="epub-hyphens-toggle"
          aria-pressed={hyphens}
          onClick={onToggleHyphens}
          className={`rounded-md border px-2 py-1 text-center transition-colors ${
            hyphens
              ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] text-[var(--ov-popover-fg)]'
              : 'border-[var(--ov-border)] bg-[var(--ov-surface)] hover:bg-[var(--ov-popover-hover)]'
          }`}
        >
          {t('epub_viewer.hyphens_auto')}
        </button>
        <button
          type="button"
          data-testid="epub-orphan-tighten-toggle"
          aria-pressed={orphanTighten}
          onClick={onToggleOrphanTighten}
          className={`rounded-md border px-2 py-1 text-center transition-colors ${
            orphanTighten
              ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] text-[var(--ov-popover-fg)]'
              : 'border-[var(--ov-border)] bg-[var(--ov-surface)] hover:bg-[var(--ov-popover-hover)]'
          }`}
        >
          {t('epub_viewer.orphan_tighten')}
        </button>
      </div>

      {(onToggleCodeLineNumbers || onToggleShowRuby) && (
        <div className="grid grid-cols-2 gap-1.5">
          {onToggleCodeLineNumbers && (
            <button
              type="button"
              data-testid="epub-code-linenums-toggle"
              aria-pressed={codeLineNumbers}
              onClick={onToggleCodeLineNumbers}
              className={`rounded-md border px-2 py-1 text-center transition-colors ${
                codeLineNumbers
                  ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] text-[var(--ov-popover-fg)]'
                  : 'border-[var(--ov-border)] bg-[var(--ov-surface)] hover:bg-[var(--ov-popover-hover)]'
              }`}
            >
              {t('epub_viewer.code_line_numbers')}
            </button>
          )}
          {onToggleShowRuby && (
            <button
              type="button"
              data-testid="epub-ruby-toggle"
              aria-pressed={showRuby}
              onClick={onToggleShowRuby}
              className={`rounded-md border px-2 py-1 text-center transition-colors ${
                showRuby
                  ? 'border-[var(--ov-fg)] bg-[var(--ov-accent-soft)] text-[var(--ov-popover-fg)]'
                  : 'border-[var(--ov-border)] bg-[var(--ov-surface)] hover:bg-[var(--ov-popover-hover)]'
              }`}
            >
              {t('epub_viewer.show_ruby')}
            </button>
          )}
        </div>
      )}

      {onChangeFootnoteDisplay && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-[var(--ov-muted)]">{t('epub_viewer.footnote_display')}</span>
          <div className="ov-segmented">
            {(
              [
                ['popup', 'epub_viewer.footnote_popup'],
                ['inline', 'epub_viewer.footnote_inline'],
              ] as const
            ).map(([id, key]) => (
              <button
                key={id}
                type="button"
                data-testid={`epub-footnotes-${id}`}
                aria-pressed={footnoteDisplay === id}
                onClick={() => onChangeFootnoteDisplay(id)}
                className={`ov-seg-item ${footnoteDisplay === id ? 'ov-seg-item-active' : ''}`}
              >
                {t(key)}
              </button>
            ))}
          </div>
        </div>
      )}

      {writingMode === 'vertical' && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--ov-border-subtle)] pt-2">
          <span className="text-[var(--ov-muted)]">{t('epub_viewer.vertical_step_mode')}</span>
          <div className="ov-segmented">
            <button
              type="button"
              data-testid="epub-vertical-step-page"
              aria-pressed={verticalStepMode === 'page'}
              onClick={() => onChangeVerticalStepMode('page')}
              className={`ov-seg-item ${verticalStepMode === 'page' ? 'ov-seg-item-active' : ''}`}
            >
              {t('epub_viewer.step_by_page')}
            </button>
            <button
              type="button"
              data-testid="epub-vertical-step-line"
              aria-pressed={verticalStepMode === 'line'}
              onClick={() => onChangeVerticalStepMode('line')}
              className={`ov-seg-item ${verticalStepMode === 'line' ? 'ov-seg-item-active' : ''}`}
            >
              {t('epub_viewer.step_by_line')}
            </button>
          </div>
        </div>
      )}

        </>
      )}

      {(onSaveAsDefault || onResetTypography) && (
        <div className="grid grid-cols-2 gap-1.5 border-t border-[var(--ov-border-subtle)] pt-2">
          {onSaveAsDefault && (
            <button
              type="button"
              data-testid="epub-save-defaults-btn"
              onClick={onSaveAsDefault}
              className="rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 py-1 text-center transition-colors hover:bg-[var(--ov-popover-hover)]"
            >
              {t(defaultsSaved ? 'epub_viewer.saved_as_default' : 'epub_viewer.save_as_default')}
            </button>
          )}
          {onResetTypography && (
            <button
              type="button"
              data-testid="epub-reset-typography-btn"
              onClick={onResetTypography}
              className="rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 py-1 text-center transition-colors hover:bg-[var(--ov-popover-hover)]"
            >
              {t('epub_viewer.reset_typography')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
