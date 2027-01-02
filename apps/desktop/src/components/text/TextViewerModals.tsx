import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  AnchorCoordinate,
  DocOpenResponse,
  TextDocumentInfo,
  TextExportExcerptResponse,
  TextLineSlice,
} from '../../types/engine';
import { lineByteRange } from '../../utils/textAnchor';
import { textLineAnchor } from '../../utils/viewerJumpBus';
import { DocumentPropertiesModal } from '../DocumentPropertiesModal';
import type { ViewerFileContextActions } from '../FileContextMenuActions';
import { ExportExcerptDialog, type ExcerptExportRequest } from './ExportExcerptDialog';
import { GoToDialog } from './GoToDialog';
import type { LogBookmarkItem } from './LogBookmarksPanel';
import { TextContextMenu } from './TextContextMenu';
import { TextDiffPicker, type DiffTarget } from './TextDiffView';
import { TextPrintModal } from './TextPrintModal';
import type { TextContextMenuState } from './useTextLineInteractions';

export interface TextViewerModalsProps {
  tab: DocOpenResponse;
  info: TextDocumentInfo | null;
  totalLines: number;
  isIndexingComplete: boolean;
  lines: TextLineSlice[];
  contextMenu: TextContextMenuState | null;
  contextMenuRef: RefObject<HTMLDivElement | null>;
  logToolbar: boolean;
  wrap: boolean;
  showLineNumbers: boolean;
  isFilterActive: boolean;
  sourceSelectable: boolean;
  incompleteGzip: string | null;
  bookmarks: LogBookmarkItem[];
  bookmarksAvailable: boolean;
  filteredMatchedLines?: number;
  filteredScopePartial: boolean;
  filteredStale: boolean;
  filterPreviewVersion: symbol;
  bookmarkPreviewVersion: symbol;
  bookmarksNeedReview: number;
  exportOpen: boolean;
  exportStatusMsg: string | null;
  diffPickerOpen: boolean;
  diffTabTargets: DiffTarget[];
  gotoOpen: boolean;
  gotoError: string | null;
  propertiesOpen: boolean;
  printOpen: boolean;
  printSelectedText: string;
  fileContextActions: ViewerFileContextActions;
  onToggleLineNumbers?: () => void;
  onToggleWrap: () => void;
  onFindText: (text: string) => void;
  onToggleBookmark: (line?: TextLineSlice) => void;
  onSelectAll: () => boolean;
  onCopySelection: () => boolean;
  onHighlightSelection: (token: string, structured?: boolean) => void;
  onQuickFilter: (kind: 'include' | 'exclude', token: string, structured?: boolean) => void;
  onInspectLine: (line: TextLineSlice) => void;
  onSendExcerpt: (excerpt: string, line: number | null, anchor: AnchorCoordinate | null) => void;
  onCloseContextMenu: () => void;
  onPickDiffTab: (target: DiffTarget) => void;
  onPickDiffFile: () => void;
  onCloseDiffPicker: () => void;
  onSubmitGoTo: (query: string) => void;
  onCloseGoTo: () => void;
  onPreviewExcerpt: (req: ExcerptExportRequest) => Promise<TextExportExcerptResponse | null>;
  onCopyExcerpt: (req: ExcerptExportRequest) => Promise<void>;
  onSaveExcerpt: (req: ExcerptExportRequest) => Promise<void>;
  onCloseExport: () => void;
  onCloseProperties: () => void;
  onClosePrint: () => void;
}

export function TextViewerModals({
  tab,
  info,
  totalLines,
  isIndexingComplete,
  lines,
  contextMenu,
  contextMenuRef,
  logToolbar,
  wrap,
  showLineNumbers,
  isFilterActive,
  sourceSelectable,
  incompleteGzip,
  bookmarks,
  bookmarksAvailable,
  filteredMatchedLines,
  filteredScopePartial,
  filteredStale,
  filterPreviewVersion,
  bookmarkPreviewVersion,
  bookmarksNeedReview,
  exportOpen,
  exportStatusMsg,
  diffPickerOpen,
  diffTabTargets,
  gotoOpen,
  gotoError,
  propertiesOpen,
  printOpen,
  printSelectedText,
  fileContextActions,
  onToggleLineNumbers,
  onToggleWrap,
  onFindText,
  onToggleBookmark,
  onSelectAll,
  onCopySelection,
  onHighlightSelection,
  onQuickFilter,
  onInspectLine,
  onSendExcerpt,
  onCloseContextMenu,
  onPickDiffTab,
  onPickDiffFile,
  onCloseDiffPicker,
  onSubmitGoTo,
  onCloseGoTo,
  onPreviewExcerpt,
  onCopyExcerpt,
  onSaveExcerpt,
  onCloseExport,
  onCloseProperties,
  onClosePrint,
}: TextViewerModalsProps) {
  const { t } = useTranslation('common');

  return (
    <>
      {/* Selection / Line Right-Click Quick Context Menu */}
      <TextContextMenu
        key={contextMenu?.line.line_number}
        menu={contextMenu}
        menuRef={contextMenuRef}
        log={logToolbar}
        wrap={wrap}
        showNumbers={showLineNumbers}
        onToggleNumbers={isFilterActive ? undefined : onToggleLineNumbers}
        onToggleWrap={onToggleWrap}
        onFind={onFindText}
        onBookmark={bookmarksAvailable ? onToggleBookmark : undefined}
        onSelectAll={sourceSelectable && totalLines > 0 && !incompleteGzip ? onSelectAll : undefined}
        onCopySelection={onCopySelection}
        onHighlightSelection={onHighlightSelection}
        onQuickFilter={onQuickFilter}
        onInspectLine={onInspectLine}
        onExcerptToCanvas={(txt, line) => {
          const clean = txt.slice(0, 2000);
          if (!clean.trim()) return;
          const selection = contextMenu?.selection;
          const point = (end: NonNullable<typeof selection>['start']) => {
            const row = lines.find((r) => r.line_number === Number(end.row.dataset.sourceContent));
            if (!row || row.text !== end.row.textContent) return null;
            const bytes = lineByteRange(row, info?.encoding ?? '', end.offset, end.offset);
            return bytes && { line: row.line_number, byte: bytes.start_byte };
          };
          const start = selection && point(selection.start);
          const end = selection && point(selection.end);
          const at = line.text.indexOf(txt);
          const range = start && end && end.byte > start.byte
            ? { start_byte: start.byte, end_byte: end.byte }
            : lineByteRange(line, info?.encoding ?? '', at, at + txt.length);
          const line0 = start?.line ?? line.line_number;
          onSendExcerpt(
            clean,
            line0,
            range ? { kind: 'text_byte_range', ...range, line_hint: line0 } : textLineAnchor(line0),
          );
        }}
        fileActions={fileContextActions}
        onClose={onCloseContextMenu}
      />

      {diffPickerOpen && (
        <TextDiffPicker
          tabs={diffTabTargets}
          onPick={onPickDiffTab}
          onPickFile={onPickDiffFile}
          onClose={onCloseDiffPicker}
        />
      )}

      <GoToDialog
        open={gotoOpen}
        error={gotoError}
        onSubmit={onSubmitGoTo}
        onClose={onCloseGoTo}
      />

      <ExportExcerptDialog
        open={exportOpen}
        defaultSource={
          bookmarks.length > 0 && !isFilterActive
            ? 'bookmarks'
            : 'filtered'
        }
        bookmarkCount={bookmarks.length}
        bookmarkLines={bookmarks.map((b) => b.lineNumber)}
        bookmarksStale={bookmarks.some((b) => b.stale)}
        bookmarksNeedReview={bookmarksNeedReview}
        totalLines={totalLines}
        indexingComplete={isIndexingComplete}
        isFilterActive={isFilterActive}
        filteredLineCount={filteredMatchedLines}
        filteredScopePartial={filteredScopePartial}
        filterPreviewVersion={filterPreviewVersion}
        bookmarkPreviewVersion={bookmarkPreviewVersion}
        onPreview={onPreviewExcerpt}
        bookmarkSpanRange={
          bookmarks.length >= 2
            ? `#${bookmarks[0].lineNumber + 1} ~ #${bookmarks[bookmarks.length - 1].lineNumber + 1}`
            : null
        }
        bookmarkSpanLines={
          bookmarks.length >= 2
            ? bookmarks[bookmarks.length - 1].lineNumber -
              bookmarks[0].lineNumber +
              1
            : 0
        }
        statusMessage={exportStatusMsg}
        filteredStale={filteredStale}
        onCopy={(req) => void onCopyExcerpt(req)}
        onSave={(req) => void onSaveExcerpt(req)}
        onClose={onCloseExport}
      />

      <DocumentPropertiesModal
        open={propertiesOpen}
        tab={tab}
        encoding={info?.encoding ?? null}
        extraRows={
          info?.total_lines !== undefined
            ? [{ label: t('properties.extra_lines'), value: info.total_lines.toLocaleString() }]
            : []
        }
        onClose={onCloseProperties}
      />

      <TextPrintModal
        open={printOpen}
        onClose={onClosePrint}
        docId={tab.doc_id}
        title={tab.metadata.title}
        totalLines={totalLines}
        selectedText={printSelectedText}
      />
    </>
  );
}
