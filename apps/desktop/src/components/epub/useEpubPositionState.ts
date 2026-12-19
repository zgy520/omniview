import { useRef, useState } from 'react';
import type { EpubTabViewState, EpubVerticalStepMode } from '../../types/engine';
import type { VerticalLineAnchor } from './epubPagination';

/**
 * Where the reader is in the current chapter, plus the pending intents chapter loads hand to the
 * layout pass. Shared by the loader, layout and navigation hooks. State and refs only.
 */
export function useEpubPositionState(
  savedView: EpubTabViewState | null,
  initialAnchorSpine: number,
) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);

  const pendingBlockRef = useRef<number | null>(null);
  const pendingCharOffsetRef = useRef<number | null>(null);
  const pendingFragmentRef = useRef<string | null>(null);
  const pendingPageEdgeRef = useRef<'start' | 'end' | null>(null);
  const pendingRatioRef = useRef<number | null>(null);
  // Spine the pending block/fragment/page-edge intents belong to; a re-layout of the
  // outgoing chapter (asset load, resize) must not consume them mid-load.
  const pendingTargetSpineRef = useRef<number | null>(null);

  const [spineIndex, setSpineIndex] = useState<number>(
    savedView?.spineIndex ?? initialAnchorSpine,
  );
  const [activeFragment, setActiveFragment] = useState<string | null>(null);
  const [blockIndex, setBlockIndex] = useState<number>(savedView?.blockIndex ?? 0);
  const [charOffset, setCharOffset] = useState<number>(savedView?.charOffset ?? 0);
  const [pageIndex, setPageIndex] = useState<number>(savedView?.pageIndex ?? 0);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [trackWidth, setTrackWidth] = useState<number | null>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 820, h: 620 });
  const [layoutTick, setLayoutTick] = useState<number>(0);
  const [scrollRatio, setScrollRatio] = useState<number>(0);
  // Set by the layout pass when a fragment target is missing from the chapter.
  const [missingAnchorToast, setMissingAnchorToast] = useState<boolean>(false);
  // Set when opening a book or selecting a bookmark whose CFI anchor is invalid or out of range.
  const [staleAnchorToast, setStaleAnchorToast] = useState<boolean>(false);

  const scrollAtBottomSinceRef = useRef<number | null>(null);
  const stableAnchorRef = useRef<{ spineIndex: number; blockIndex: number; charOffset: number }>({
    spineIndex: initialAnchorSpine,
    blockIndex: savedView?.blockIndex ?? 0,
    charOffset: savedView?.charOffset ?? 0,
  });

  const pageIndexRef = useRef<number>(pageIndex);
  pageIndexRef.current = pageIndex;
  const blockIndexRef = useRef<number>(blockIndex);
  blockIndexRef.current = blockIndex;
  const charOffsetRef = useRef<number>(charOffset);
  charOffsetRef.current = charOffset;

  const preservedVerticalAnchorRef = useRef<{
    spineIndex: number;
    anchor: VerticalLineAnchor;
  } | null>(null);
  const pendingVerticalRestoreRef = useRef<{
    spineIndex: number;
    anchor: VerticalLineAnchor;
    targetStepMode: EpubVerticalStepMode;
  } | null>(null);

  return {
    stageRef,
    contentRef,
    pendingBlockRef,
    pendingCharOffsetRef,
    pendingFragmentRef,
    pendingPageEdgeRef,
    pendingRatioRef,
    pendingTargetSpineRef,
    spineIndex,
    setSpineIndex,
    activeFragment,
    setActiveFragment,
    blockIndex,
    setBlockIndex,
    charOffset,
    setCharOffset,
    pageIndex,
    setPageIndex,
    totalPages,
    setTotalPages,
    trackWidth,
    setTrackWidth,
    stageSize,
    setStageSize,
    layoutTick,
    setLayoutTick,
    scrollRatio,
    setScrollRatio,
    missingAnchorToast,
    setMissingAnchorToast,
    staleAnchorToast,
    setStaleAnchorToast,
    scrollAtBottomSinceRef,
    stableAnchorRef,
    pageIndexRef,
    blockIndexRef,
    charOffsetRef,
    preservedVerticalAnchorRef,
    pendingVerticalRestoreRef,
  };
}

export type EpubPositionState = ReturnType<typeof useEpubPositionState>;
