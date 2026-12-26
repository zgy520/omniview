import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

export interface SettingsPage {
  id: 'appearance' | 'editor_canvas' | 'desktop' | 'shortcuts' | 'privacy' | 'subscription' | 'about';
  available?: boolean;
  render: () => ReactNode;
}

interface SettingsCategoriesProps {
  pages: SettingsPage[];
  initialPage: SettingsPage['id'];
}

export function SettingsCategories({ pages, initialPage }: SettingsCategoriesProps) {
  const { t } = useTranslation('common');
  const [selected, setSelected] = useState(initialPage);
  const available = pages.filter(page => page.available !== false);
  const current = available.find(page => page.id === selected) ?? available[0];
  const label = (page: SettingsPage) => t(`settings.categories.${page.id}`);

  return (
    <div className="ov-settings-body min-h-0 min-w-0 flex-1">
      <nav
        aria-label={t('settings.category_label')}
        className="ov-settings-sidebar min-h-0 min-w-0 overflow-y-auto border-e border-[var(--ov-border)] bg-[var(--ov-surface)] p-2"
      >
        {available.map(page => (
          <button
            key={page.id}
            type="button"
            data-testid={`settings-category-${page.id}`}
            aria-current={page === current ? 'page' : undefined}
            onClick={() => setSelected(page.id)}
            className="w-full cursor-pointer rounded-md border-s-2 border-transparent px-3 py-2 text-start text-sm text-[var(--ov-muted)] wrap-anywhere hover:bg-[var(--ov-popover-hover)] aria-[current=page]:border-[var(--ov-accent)] aria-[current=page]:bg-[var(--ov-accent-soft)] aria-[current=page]:font-semibold aria-[current=page]:text-[var(--ov-fg)]"
          >
            {label(page)}
          </button>
        ))}
      </nav>
      <div className="ov-settings-picker border-b border-[var(--ov-border)] px-4 py-2">
        <select
          aria-label={t('settings.category_label')}
          data-testid="settings-category-select"
          value={current.id}
          onChange={event => setSelected(available[event.currentTarget.selectedIndex].id)}
          className="w-full min-w-0 rounded border border-[var(--ov-border)] bg-[var(--ov-surface)] px-2 py-1.5 text-sm"
        >
          {available.map(page => <option key={page.id} value={page.id}>{label(page)}</option>)}
        </select>
      </div>
      <section
        key={current.id}
        aria-label={label(current)}
        tabIndex={0}
        data-testid="settings-content"
        className="min-h-0 min-w-0 overflow-y-auto overscroll-contain p-4 wrap-anywhere"
      >
        <div className="flex min-w-0 flex-col gap-3">
          {current.render()}
        </div>
      </section>
    </div>
  );
}
