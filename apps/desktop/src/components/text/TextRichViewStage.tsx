import type { MutableRefObject } from 'react';
import type { MarkdownWidthMode, TextViewMode } from '../../types/text';
import { deferPanel } from '../DeferredPanel';
import type { ViewerFileContextActions } from '../FileContextMenuActions';
import type { ConfigFormat } from './utils/configParser';
import type { MarkdownReaderAnchor, MarkdownReaderTarget } from './utils/markdownPosition';
import { ConfigStructuredView } from './ConfigStructuredView';
import { IgnoreRulesView } from './IgnoreRulesView';
import { ProseReaderView } from './ProseReaderView';
import { XmlTreeView } from './XmlTreeView';

const JsonTreeView = deferPanel(() => import('./JsonTreeView').then(m => m.JsonTreeView));
const MarkdownViewerPane = deferPanel(() => import('./MarkdownViewerPane').then(m => m.MarkdownViewerPane));

export interface TextRichViewStageProps {
  viewMode: TextViewMode;
  viewId?: string;
  docId: number;
  fileSize: number;
  fontSize: number;
  markdownHtml: string;
  markdownRevision?: number;
  jsonContentRevision?: number;
  mdWidthMode: MarkdownWidthMode;
  mdTocOpen: boolean;
  mdChunkedMode?: boolean;
  onMdChunkedModeChange?: (chunked: boolean) => void;
  mdPrintRef?: MutableRefObject<(() => void) | null>;
  mdRestoreTarget: MarkdownReaderTarget | null;
  mdRestoreKey: number;
  mdReaderProbeRef: MutableRefObject<(() => MarkdownReaderAnchor | null) | null>;
  mdBookmarkLineRef?: MutableRefObject<(() => number | null) | null>;
  onMdReaderAnchorChange: (anchor: MarkdownReaderAnchor) => void;
  onMdReaderScroll: () => void;
  /** Resource URI of the document; relative Markdown links resolve against it. */
  docUri: string;
  onOpenUri?: (uri: string, options?: { fragment?: string | null }) => void;
  onRevealUri?: (uri: string) => void;
  onFindText?: (text: string) => void;
  mdReaderHitIdx: number;
  findSearchQuery: string;
  caseSensitive: boolean;
  useRegex: boolean;
  jsonRawText: string | null;
  jsonLoading: boolean;
  jsonTooLarge: boolean;
  ignoreRawText: string | null;
  ignoreLoading: boolean;
  ignoreTooLarge: boolean;
  configFormat: ConfigFormat | null;
  richRawText: string | null;
  richLoading: boolean;
  richTooLarge: boolean;
  onMdTocChange: (open: boolean) => void;
  onAdjustFontSize: (step: -1 | 1) => void;
  onMdReaderSearchCountChange: (count: number) => void;
  onMdReaderSearchInvalidChange?: (invalid: boolean) => void;
  onSwitchToSource: () => void;
  onJumpToSourceLine: (lineNum: number) => void;
  fileActions?: ViewerFileContextActions;
}

export function isRichTextViewMode(
  viewMode: TextViewMode,
  configFormat: ConfigFormat | null,
): boolean {
  return (
    viewMode === 'markdown' ||
    viewMode === 'json_tree' ||
    viewMode === 'ignore_rules' ||
    (viewMode === 'config_view' && configFormat !== null) ||
    viewMode === 'xml_tree' ||
    viewMode === 'prose_reader'
  );
}

/**
 * Renders document-level structured/rich text views (Markdown, JSON Tree, Ignore Rules,
 * Config, XML Tree, Prose Reader) via a unified dispatch stage.
 *
 * The stage is a column flex container with `min-w-0 overflow-hidden`: it sits in the
 * TextViewer's horizontal content row, so without `min-w-0` wide view content (long JSON
 * strings, Markdown code blocks, tables) would inflate it past the window and push the
 * bookmarks panel off-screen. As a column container it stretches every view to its width,
 * keeping each view's own scroll area responsible for overflow.
 */
export function TextRichViewStage(props: TextRichViewStageProps) {
  const view = renderRichView(props);
  if (!view) return null;
  return (
    <div
      data-testid="text-rich-stage"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {view}
    </div>
  );
}

function renderRichView({
  viewMode,
  viewId,
  docId,
  fileSize,
  fontSize,
  markdownHtml,
  markdownRevision,
  jsonContentRevision,
  mdWidthMode,
  mdTocOpen,
  mdChunkedMode,
  onMdChunkedModeChange,
  mdPrintRef,
  mdRestoreTarget,
  mdRestoreKey,
  mdReaderProbeRef,
  mdBookmarkLineRef,
  onMdReaderAnchorChange,
  onMdReaderScroll,
  docUri,
  onOpenUri,
  onRevealUri,
  onFindText,
  mdReaderHitIdx,
  findSearchQuery,
  caseSensitive,
  useRegex,
  jsonRawText,
  jsonLoading,
  jsonTooLarge,
  ignoreRawText,
  ignoreLoading,
  ignoreTooLarge,
  configFormat,
  richRawText,
  richLoading,
  richTooLarge,
  onMdTocChange,
  onAdjustFontSize,
  onMdReaderSearchCountChange,
  onMdReaderSearchInvalidChange,
  onSwitchToSource,
  onJumpToSourceLine,
  fileActions,
}: TextRichViewStageProps) {
  switch (viewMode) {
    case 'markdown':
      return (
        <MarkdownViewerPane
          docId={docId}
          viewId={viewId}
          html={markdownHtml}
          contentRevision={markdownRevision}
          fontSize={fontSize}
          widthMode={mdWidthMode}
          tocOpen={mdTocOpen}
          chunkedMode={mdChunkedMode}
          onChunkedModeChange={onMdChunkedModeChange}
          printRef={mdPrintRef}
          restoreTarget={mdRestoreTarget}
          restoreKey={mdRestoreKey}
          readerProbeRef={mdReaderProbeRef}
          bookmarkLineRef={mdBookmarkLineRef}
          onReaderAnchorChange={onMdReaderAnchorChange}
          onReaderScroll={onMdReaderScroll}
          docUri={docUri}
          onOpenUri={onOpenUri}
          onRevealUri={onRevealUri}
          onFindText={onFindText}
          searchQuery={findSearchQuery}
          caseSensitive={caseSensitive}
          useRegex={useRegex}
          readerHitIndex={mdReaderHitIdx}
          onTocChange={onMdTocChange}
          onAdjustFontSize={onAdjustFontSize}
          onSwitchToSource={onSwitchToSource}
          onReaderSearchCountChange={onMdReaderSearchCountChange}
          onReaderSearchInvalidChange={onMdReaderSearchInvalidChange}
        />
      );
    case 'json_tree':
      return (
        <JsonTreeView
          docId={docId}
          fileSize={fileSize}
          rawJson={jsonRawText}
          loading={jsonLoading}
          tooLarge={jsonTooLarge}
          fontSize={fontSize}
          contentRevision={jsonContentRevision ?? markdownRevision}
          onSwitchToSource={onSwitchToSource}
          onJumpToSourceLine={onJumpToSourceLine}
          fileActions={fileActions}
        />
      );
    case 'ignore_rules':
      return (
        <IgnoreRulesView
          rawText={ignoreRawText}
          loading={ignoreLoading}
          tooLarge={ignoreTooLarge}
          fontSize={fontSize}
          onSwitchToSource={onSwitchToSource}
          onJumpToSourceLine={onJumpToSourceLine}
        />
      );
    case 'config_view':
      if (!configFormat) return null;
      return (
        <ConfigStructuredView
          format={configFormat}
          rawText={richRawText}
          loading={richLoading}
          tooLarge={richTooLarge}
          fontSize={fontSize}
          onSwitchToSource={onSwitchToSource}
          onJumpToSourceLine={onJumpToSourceLine}
        />
      );
    case 'xml_tree':
      return (
        <XmlTreeView
          rawText={richRawText}
          loading={richLoading}
          tooLarge={richTooLarge}
          fontSize={fontSize}
          onSwitchToSource={onSwitchToSource}
          onJumpToSourceLine={onJumpToSourceLine}
        />
      );
    case 'prose_reader':
      return (
        <ProseReaderView
          docId={docId}
          rawText={richRawText}
          loading={richLoading}
          tooLarge={richTooLarge}
          fontSize={fontSize}
          searchQuery={findSearchQuery}
          caseSensitive={caseSensitive}
          useRegex={useRegex}
          onSwitchToSource={onSwitchToSource}
          onJumpToSourceLine={onJumpToSourceLine}
        />
      );
    default:
      return null;
  }
}
