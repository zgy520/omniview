import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../store/appStore';
import { DISMISS_PRIORITY, registerDismissible } from '../utils/shortcut';
import {
  getViewportFitController,
  subscribeViewportFitRegistry,
} from '../utils/viewportFitRegistry';
import {
  findCapability,
  subscribeFindCapability,
} from '../viewers/findCapability';
import {
  printCapability,
  subscribePrintCapability,
} from '../viewers/printCapability';
import {
  subscribeZoomFitCapability,
  zoomFitCapability,
  type ViewportFitAction,
} from '../viewers/zoomFitCapability';
import { IconInfo, IconPrint, IconSearch } from './Icons';
import { ViewerZoomCapsule, type ZoomFitOption } from './ViewerZoomCapsule';

export interface ViewerDocumentBarProps {
  /**
   * Optional document ID used to surface common document-level actions (Find, Zoom/Fit,
   * Print, Properties) registered on `ViewportFitController` on the left side of the bar.
   */
  docId?: number;
  /** Optional custom left-side content (e.g. XLSX formula preview strip) rendered beside common tools. */
  leading?: ReactNode;
  /** Format-specific controls rendered on the trailing (right) side of the document bar. */
  children?: ReactNode;
  /** Extra CSS classes for the outer bar container. */
  className?: string;
}

/**
 * Document-scoped toolbar rendered inside each opened viewer (below the tab strip).
 *
 * Strictly separates document-specific actions from the application-level top menu bar:
 * - Leading side: common document-instance capabilities (Find, Zoom/Fit capsule, Print, Properties)
 *   plus optional viewer-provided leading content (such as the spreadsheet formula strip).
 * - Trailing side: format-specific controls (PDF layout/paper tone, EPUB Aa, Image tune, etc.).
 * - Automatically hidden in Zen Mode and excluded from print media via `.ov-docbar`.
 */
export function ViewerDocumentBar({
  docId,
  leading,
  children,
  className = '',
}: ViewerDocumentBarProps) {
  const { t } = useTranslation('common');
  const zenMode = useAppStore((s) => s.zenMode);
  const viewId = useAppStore((s) =>
    docId !== undefined ? (s.viewBindings[docId]?.viewId ?? `document:${docId}`) : null,
  );
  const [registryVersion, setRegistryVersion] = useState(0);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const [zoomTick, setZoomTick] = useState(0);
  const zoomWrapRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (docId === undefined && !viewId) return;
    const bump = () => setRegistryVersion((v) => v + 1);
    const unsubFit = subscribeViewportFitRegistry(bump);
    const unsubZoomFit = subscribeZoomFitCapability(bump);
    const unsubFind = subscribeFindCapability(bump);
    const unsubPrint = subscribePrintCapability(bump);
    bump();
    return () => {
      unsubFit();
      unsubZoomFit();
      unsubFind();
      unsubPrint();
    };
  }, [docId, viewId]);

  useEffect(() => {
    if (!zoomMenuOpen) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      if (zoomWrapRef.current && !zoomWrapRef.current.contains(e.target as Node)) {
        setZoomMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    const unregisterDismiss = registerDismissible(DISMISS_PRIORITY.POPOVER, () => {
      setZoomMenuOpen(false);
      return true;
    });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      unregisterDismiss();
    };
  }, [zoomMenuOpen]);

  void registryVersion;
  void zoomTick;
  const ctrl = docId !== undefined ? getViewportFitController(docId) : null;
  const zoomFitCap = zoomFitCapability(viewId);
  const findCap = findCapability(viewId);
  const printCap = printCapability(viewId);
  const onFind = findCap ? () => findCap.toggle() : undefined;
  const findOpen = Boolean(findCap?.isOpen?.());

  const hasFind = Boolean(onFind);
  // Capability remains registered even when this viewer prefers the app menus.
  const inMenu = Boolean(zoomFitCap?.documentActionsInMenu);
  const hasZoom = !inMenu && Boolean(zoomFitCap?.zoomIn && zoomFitCap?.zoomOut);
  const hasFit =
    !inMenu && Boolean(zoomFitCap?.fitWidth || zoomFitCap?.fitPage || zoomFitCap?.actualSize);
  const hasPrint = !inMenu && Boolean(printCap);
  const hasProperties = !inMenu && Boolean(ctrl?.openProperties);
  const hasCommonTools = hasFind || hasZoom || hasFit || hasPrint || hasProperties;

  const activeFitMode: ViewportFitAction | 'custom' = zoomFitCap?.getActiveMode?.() ?? 'custom';
  const zoomLabel = zoomFitCap?.getZoomLabel?.() ?? '100%';

  const fitOptions: ZoomFitOption[] = [];
  if (zoomFitCap?.fitWidth) {
    fitOptions.push({
      id: 'fit_width',
      label: t(zoomFitCap.fitLabelKeys?.fit_width ?? 'viewport_fit.fit_width'),
      active: activeFitMode === 'fit_width',
      testId: 'docbar-fit-width',
      onSelect: () => {
        zoomFitCap.fitWidth?.();
        setZoomTick((v) => v + 1);
      },
    });
  }
  if (zoomFitCap?.fitPage) {
    fitOptions.push({
      id: 'fit_page',
      label: t(zoomFitCap.fitLabelKeys?.fit_page ?? 'viewport_fit.fit_page'),
      active: activeFitMode === 'fit_page',
      testId: 'docbar-fit-page',
      onSelect: () => {
        zoomFitCap.fitPage?.();
        setZoomTick((v) => v + 1);
      },
    });
  }
  if (zoomFitCap?.actualSize) {
    fitOptions.push({
      id: 'actual_size',
      label: t(zoomFitCap.fitLabelKeys?.actual_size ?? 'viewport_fit.actual_size'),
      active: activeFitMode === 'actual_size',
      testId: 'docbar-actual-size',
      onSelect: () => {
        zoomFitCap.actualSize?.();
        setZoomTick((v) => v + 1);
      },
    });
  }
  if (zoomFitCap?.resetZoom) {
    fitOptions.push({
      id: 'reset_zoom',
      label: t('menu.zoom_reset'),
      shortcut: 'Ctrl+0',
      testId: 'docbar-zoom-reset',
      onSelect: () => {
        zoomFitCap.resetZoom?.();
        setZoomTick((v) => v + 1);
      },
    });
  }

  if (zenMode) return null;

  return (
    <div
      data-testid="viewer-document-bar"
      role="toolbar"
      aria-label={t('menu.doc_group')}
      className={`ov-docbar ${className}`.trim()}
    >
      <div
        data-testid="docbar-common-group"
        className={`flex min-w-0 items-center gap-1 ${leading ? 'flex-[1_1_20rem] flex-wrap' : 'shrink-0'}`}
      >
        {hasFind && (
          <button
            type="button"
            data-testid="docbar-find-btn"
            aria-label={t('menu.find')}
            aria-expanded={findOpen}
            onClick={() => onFind?.()}
            className="ov-btn-ghost ov-md-tool shrink-0"
          >
            <IconSearch size={13} />
          </button>
        )}

        {hasZoom && (
          <ViewerZoomCapsule
            wrapRef={zoomWrapRef}
            open={zoomMenuOpen}
            onToggle={() => setZoomMenuOpen((v) => !v)}
            onClose={() => setZoomMenuOpen(false)}
            zoomLabel={zoomLabel}
            zoomInLabel={t('menu.zoom_in')}
            zoomOutLabel={t('menu.zoom_out')}
            zoomPresetsLabel={t('menu.zoom')}
            zoomInTitle={`${t('menu.zoom_in')} (Ctrl++)`}
            zoomOutTitle={`${t('menu.zoom_out')} (Ctrl+-)`}
            onZoomIn={() => {
              zoomFitCap?.zoomIn?.();
              setZoomTick((v) => v + 1);
            }}
            onZoomOut={() => {
              zoomFitCap?.zoomOut?.();
              setZoomTick((v) => v + 1);
            }}
            fitOptions={fitOptions}
            presets={[]}
            triggerTestId="docbar-zoom-trigger"
            zoomInTestId="docbar-zoom-in"
            zoomOutTestId="docbar-zoom-out"
            menuTestId="docbar-zoom-menu"
            menuAlign="start"
          />
        )}

        {!hasZoom && hasFit && (
          <div className="flex shrink-0 items-center gap-0.5">
            {zoomFitCap?.fitWidth && (
              <button
                type="button"
                data-testid="docbar-fit-width"
                onClick={() => {
                  zoomFitCap.fitWidth?.();
                  setZoomTick((v) => v + 1);
                }}
                className={`ov-btn-ghost ${activeFitMode === 'fit_width' ? 'ov-btn-ghost-active' : ''}`}
              >
                {t(zoomFitCap.fitLabelKeys?.fit_width ?? 'viewport_fit.fit_width')}
              </button>
            )}
            {zoomFitCap?.fitPage && (
              <button
                type="button"
                data-testid="docbar-fit-page"
                onClick={() => {
                  zoomFitCap.fitPage?.();
                  setZoomTick((v) => v + 1);
                }}
                className={`ov-btn-ghost ${activeFitMode === 'fit_page' ? 'ov-btn-ghost-active' : ''}`}
              >
                {t(zoomFitCap.fitLabelKeys?.fit_page ?? 'viewport_fit.fit_page')}
              </button>
            )}
            {zoomFitCap?.actualSize && (
              <button
                type="button"
                data-testid="docbar-actual-size"
                onClick={() => {
                  zoomFitCap.actualSize?.();
                  setZoomTick((v) => v + 1);
                }}
                className={`ov-btn-ghost ${activeFitMode === 'actual_size' ? 'ov-btn-ghost-active' : ''}`}
              >
                {t(zoomFitCap.fitLabelKeys?.actual_size ?? 'viewport_fit.actual_size')}
              </button>
            )}
          </div>
        )}

        {hasPrint && (
          <button
            type="button"
            data-testid="docbar-print-btn"
            aria-label={t('menu.print')}
            disabled={printCap?.isPrinting?.() ?? false}
            onClick={() => printCap?.print()}
            className="ov-btn-ghost ov-md-tool shrink-0"
          >
            <IconPrint size={13} />
          </button>
        )}

        {hasProperties && (
          <button
            type="button"
            data-testid="docbar-properties-btn"
            aria-label={t(ctrl?.propertiesLabelKey ?? 'menu.document_properties')}
            onClick={() => ctrl?.openProperties?.()}
            className="ov-btn-ghost ov-md-tool shrink-0"
          >
            <IconInfo size={13} />
          </button>
        )}

        {leading && (
          <>
            {hasCommonTools && <div className="ov-divider shrink-0" />}
            <div className="flex min-w-0 flex-[1_1_7rem] items-center gap-2">{leading}</div>
          </>
        )}
      </div>

      {children && (
        <div
          data-testid="docbar-specific-group"
          className={`ms-auto flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-1 ${leading ? 'max-w-full' : ''}`}
        >
          {children}
        </div>
      )}
    </div>
  );
}
