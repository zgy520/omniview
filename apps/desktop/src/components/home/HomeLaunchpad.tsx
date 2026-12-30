import type { MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { HomeFavorites } from './HomeFavorites';
import { HomeRecentFiles } from './HomeRecentFiles';
import {
  IconBrand,
  IconClose,
  IconCommand,
  IconFileOpen,
  IconFilePlus,
  IconFolderOpen,
  IconNotebook,
} from '../Icons';
import type { RecentFileSummary } from '../../types/core';
import { getEffectiveShortcut, type ShortcutOverrides } from '../../utils/customShortcuts';
import type { HomeFavoriteEntry } from '../../utils/favorites';
import type { getAvailableUpdate } from '../../utils/updateCheck';

export interface HomeLaunchpadProps {
  shortcutOverrides: ShortcutOverrides;
  availableUpdate: ReturnType<typeof getAvailableUpdate>;
  homeUpdateDismissed: boolean;
  pasteNotice: 'too_large' | 'unsupported' | 'failed' | null;
  favorites: HomeFavoriteEntry[];
  unavailableFavoriteSet: ReadonlySet<string>;
  recordRecentFiles: boolean;
  recentFiles: RecentFileSummary[];
  favoriteUriSet: ReadonlySet<string>;
  locale: string;
  showHomeAd: boolean;
  onPickFiles: () => void;
  onPickDirectory: () => void;
  onOpenPalette: () => void;
  onNewDraft: () => void;
  onOpenNotesCanvas: () => void;
  onDownloadUpdate: (releaseUrl: string, version: string) => void;
  onIgnoreUpdateVersion: (version: string) => void;
  onDismissUpdateBanner: () => void;
  onDismissPasteNotice: () => void;
  onOpenUri: (uri: string) => void;
  onToggleFavoritePin: (uri: string) => void;
  onRevealInFolder: (uri: string) => void;
  onRemoveFavorite: (uri: string) => void;
  onToggleFavoriteByInput: (input: { uri: string; displayName: string; ext: string }) => void;
  onOpenContextMenu: (event: ReactMouseEvent, uri: string, docId: number | null) => void;
  onRemoveRecent: (uri: string) => void;
  onClearRecentFiles: () => void;
}

export function HomeLaunchpad({
  shortcutOverrides,
  availableUpdate,
  homeUpdateDismissed,
  pasteNotice,
  favorites,
  unavailableFavoriteSet,
  recordRecentFiles,
  recentFiles,
  favoriteUriSet,
  locale,
  showHomeAd,
  onPickFiles,
  onPickDirectory,
  onOpenPalette,
  onNewDraft,
  onOpenNotesCanvas,
  onDownloadUpdate,
  onIgnoreUpdateVersion,
  onDismissUpdateBanner,
  onDismissPasteNotice,
  onOpenUri,
  onToggleFavoritePin,
  onRevealInFolder,
  onRemoveFavorite,
  onToggleFavoriteByInput,
  onOpenContextMenu,
  onRemoveRecent,
  onClearRecentFiles,
}: HomeLaunchpadProps) {
  const { t } = useTranslation('common');

  return (
    <div className="flex flex-1 flex-col overflow-auto px-6 py-10">
      <section className="mx-auto my-auto flex w-full max-w-lg flex-col gap-9">
        {/* Ultra-Calm Monochrome Launchpad Header */}
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2.5">
            <IconBrand size={26} className="shrink-0" />
            <h1 className="text-2xl font-light tracking-tight text-[var(--ov-fg)]">
              {t('app.name')}
            </h1>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onPickFiles}
                className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md bg-[var(--ov-surface)] px-3 text-xs font-medium text-[var(--ov-fg)] transition-colors hover:bg-[var(--ov-surface-hover)]"
              >
                <IconFileOpen size={14} />
                <span>{t('app_shell.open_multi_cta')}</span>
                <kbd className="ov-kbd">{getEffectiveShortcut('open_file', shortcutOverrides)}</kbd>
              </button>
              <button
                type="button"
                onClick={onPickDirectory}
                className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md bg-[var(--ov-surface)] px-3 text-xs font-medium text-[var(--ov-fg)] transition-colors hover:bg-[var(--ov-surface-hover)]"
              >
                <IconFolderOpen size={14} />
                <span>{t('explorer.open_folder')}</span>
              </button>
              <button
                type="button"
                onClick={onOpenPalette}
                className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md px-2.5 text-xs text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
              >
                <IconCommand size={13} />
                <kbd className="ov-kbd">{getEffectiveShortcut('command_palette', shortcutOverrides)}</kbd>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="home-new-draft-btn"
                onClick={onNewDraft}
                className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--ov-border-subtle)] bg-transparent px-2.5 text-[11px] text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
              >
                <IconFilePlus size={13} />
                <span>{t('editor.new_draft')}</span>
                <kbd className="ov-kbd">Ctrl+N</kbd>
              </button>
              <button
                type="button"
                data-testid="home-open-notes-btn"
                onClick={onOpenNotesCanvas}
                className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--ov-border-subtle)] bg-transparent px-2.5 text-[11px] text-[var(--ov-muted)] transition-colors hover:bg-[var(--ov-surface)] hover:text-[var(--ov-fg)]"
              >
                <IconNotebook size={13} />
                <span>{t('notes.open_canvas')}</span>
                <kbd className="ov-kbd">Ctrl+Shift+N</kbd>
              </button>
            </div>
          </div>
        </div>

        {availableUpdate && !homeUpdateDismissed && (
          <div
            role="status"
            data-testid="home-update-banner"
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--ov-border)] bg-[var(--ov-surface)] px-3 py-2 text-xs"
          >
            <span className="min-w-0 flex-1 font-medium text-[var(--ov-fg)] wrap-anywhere">
              {t('update.available_title', { version: availableUpdate.version })}
            </span>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="home-update-download-btn"
                onClick={() => onDownloadUpdate(availableUpdate.releaseUrl, availableUpdate.version)}
                className="rounded bg-[var(--ov-fg)] px-2.5 py-1 text-[11px] font-medium text-[var(--ov-bg)] transition-opacity hover:opacity-85"
              >
                {t('update.download_btn')}
              </button>
              <button
                type="button"
                data-testid="home-update-ignore-btn"
                onClick={() => onIgnoreUpdateVersion(availableUpdate.version)}
                className="rounded border border-[var(--ov-border)] px-2 py-1 text-[11px] text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-fg)]"
              >
                {t('update.ignore_btn')}
              </button>
              <button
                type="button"
                data-testid="home-update-later-btn"
                aria-label={t('update.later_btn')}
                onClick={onDismissUpdateBanner}
                className="rounded px-1.5 py-0.5 text-[var(--ov-muted)] hover:bg-[var(--ov-popover-hover)] hover:text-[var(--ov-fg)]"
              >
                <IconClose size={12} />
              </button>
            </div>
          </div>
        )}

        {pasteNotice && (
          <div
            role="status"
            data-testid="home-paste-notice"
            className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-amber-400/50 bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-100"
          >
            <span className="min-w-0 wrap-anywhere">{t(`home.paste_${pasteNotice}`)}</span>
            <button
              type="button"
              aria-label={t('entitlement.close')}
              onClick={onDismissPasteNotice}
              className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 hover:bg-black/5 dark:hover:bg-white/10"
            >
              <IconClose size={12} />
            </button>
          </div>
        )}

        {favorites.length > 0 && (
          <HomeFavorites
            favorites={favorites}
            unavailableUris={unavailableFavoriteSet}
            onOpen={onOpenUri}
            onTogglePin={onToggleFavoritePin}
            onReveal={onRevealInFolder}
            onRemove={onRemoveFavorite}
            onContextMenu={(event, uri) => onOpenContextMenu(event, uri, null)}
          />
        )}

        {recordRecentFiles && recentFiles.length > 0 && (
          <HomeRecentFiles
            files={recentFiles}
            favoriteUris={favoriteUriSet}
            locale={locale}
            onOpen={onOpenUri}
            onReveal={onRevealInFolder}
            onToggleFavorite={(file) =>
              onToggleFavoriteByInput({
                uri: file.local_uri,
                displayName: file.display_name,
                ext: file.mime_or_ext,
              })
            }
            onContextMenu={(event, uri) => onOpenContextMenu(event, uri, null)}
            onRemove={onRemoveRecent}
            onClear={onClearRecentFiles}
          />
        )}

        {showHomeAd && (
          <aside
            data-testid="home-ad-slot"
            className="pt-4 text-[11px] text-[var(--ov-muted)]"
          >
            <span>{t('ad.sponsored_badge')} · </span>
            <span>{t('ad.placeholder_title')}</span>
          </aside>
        )}
      </section>
    </div>
  );
}
