import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { HomeFavoriteEntry } from '../../utils/favorites';
import { FileTypeBadgeIcon, IconClose, IconFolderOpen, IconPin } from '../Icons';

interface HomeFavoritesProps {
  favorites: HomeFavoriteEntry[];
  unavailableUris: ReadonlySet<string>;
  onOpen: (uri: string) => void;
  onTogglePin: (uri: string) => void;
  onReveal: (uri: string) => void;
  onRemove: (uri: string) => void;
  onContextMenu: (event: MouseEvent, uri: string) => void;
}

const rowActionClass =
  'shrink-0 cursor-pointer rounded p-1 text-[var(--ov-muted)] opacity-0 transition-opacity hover:bg-[var(--ov-surface-hover)] hover:text-[var(--ov-fg)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100';

/**
 * Long-lived home favorites & pinned shortcuts, independent from session tab pins
 * and passive recent history. Renders leaf display names only (never raw OS paths).
 */
export function HomeFavorites({
  favorites,
  unavailableUris,
  onOpen,
  onTogglePin,
  onReveal,
  onRemove,
  onContextMenu,
}: HomeFavoritesProps) {
  const { t } = useTranslation('common');
  if (favorites.length === 0) return null;

  return (
    <section data-testid="home-favorites-section" className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-2">
        <h2 className="min-w-0 wrap-anywhere text-[11px] font-medium text-[var(--ov-muted)]">
          {t('home.favorites_heading')}
        </h2>
      </div>
      <ul className="flex max-h-[30vh] flex-col gap-0.5 overflow-y-auto">
        {favorites.map((item) => {
          const unavailable = unavailableUris.has(item.uri);
          const isLocal = item.uri.toLowerCase().startsWith('file://');
          return (
            <li
              key={item.uri}
              data-testid="home-favorite-row"
              data-pinned={item.pinned ? 'true' : 'false'}
              data-unavailable={unavailable ? 'true' : 'false'}
              className="group flex min-w-0 shrink-0 items-center rounded-md transition-colors hover:bg-[var(--ov-surface)]"
            >
              <button
                type="button"
                onClick={() => onOpen(item.uri)}
                onContextMenu={(event) => onContextMenu(event, item.uri)}
                className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-start"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <FileTypeBadgeIcon ext={item.ext} size={15} />
                  {item.pinned && (
                    <IconPin size={11} className="shrink-0 text-[var(--ov-accent)]" />
                  )}
                  <span
                    className={`min-w-0 truncate text-[13px] ${
                      unavailable ? 'text-[var(--ov-muted)] line-through' : 'text-[var(--ov-fg)]'
                    }`}
                  >
                    {item.displayName}
                  </span>
                </span>
                {unavailable && (
                  <span
                    data-testid="home-favorite-unavailable"
                    className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                  >
                    {t('home.favorite_unavailable')}
                  </span>
                )}
              </button>
              <button
                type="button"
                data-testid="home-favorite-pin-btn"
                aria-label={t(item.pinned ? 'home.favorite_unpin' : 'home.favorite_pin')}
                title={t(item.pinned ? 'home.favorite_unpin' : 'home.favorite_pin')}
                onClick={() => onTogglePin(item.uri)}
                className={`${rowActionClass} ${
                  item.pinned ? 'text-[var(--ov-accent)] opacity-100' : ''
                }`}
              >
                <IconPin size={12} />
              </button>
              {isLocal && (
                <button
                  type="button"
                  title={t('app_shell.reveal_in_folder')}
                  aria-label={t('app_shell.reveal_in_folder')}
                  onClick={() => onReveal(item.uri)}
                  className={rowActionClass}
                >
                  <IconFolderOpen size={12} />
                </button>
              )}
              <button
                type="button"
                data-testid="home-favorite-remove-btn"
                title={t('home.favorite_remove')}
                aria-label={t('home.favorite_remove')}
                onClick={() => onRemove(item.uri)}
                className={`${rowActionClass} me-1.5`}
              >
                <IconClose size={12} />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
