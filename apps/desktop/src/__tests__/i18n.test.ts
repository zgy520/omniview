import { describe, expect, it } from 'vitest';
import {
  defaultManifest,
  initI18nWithManifest,
  loadDefaultDictionaries,
  type LocaleManifest,
} from '../i18n';

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('Data-driven i18n manifest and zero-code dynamic locale support', () => {
  it('loads all 7 registered locales with identical key sets', async () => {
    const dicts = await loadDefaultDictionaries();
    const expectedCodes = defaultManifest.locales.map((l) => l.code);
    expect(expectedCodes).toEqual(['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'de', 'fr']);

    const baselineKeys = flattenKeys(dicts['en']);
    for (const code of expectedCodes) {
      expect(dicts[code]).toBeDefined();
      expect(flattenKeys(dicts[code])).toEqual(baselineKeys);
    }
  });

  it('lazy-loads only active locale and fallback chain on startup, loading others on demand', async () => {
    const i18n = await initI18nWithManifest(defaultManifest, undefined, 'ja');
    expect(i18n.hasResourceBundle('ja', 'common')).toBe(true);
    expect(i18n.hasResourceBundle('en', 'common')).toBe(true);
    expect(i18n.hasResourceBundle('de', 'common')).toBe(false);
    expect(i18n.hasResourceBundle('fr', 'common')).toBe(false);
    expect(i18n.hasResourceBundle('zh-CN', 'common')).toBe(false);

    await i18n.changeLanguage('de');
    expect(i18n.hasResourceBundle('de', 'common')).toBe(true);
    expect(i18n.t('app.name')).toBe('OmniView');
  });

  it('supports adding an 8th locale via manifest alone with zero code changes', async () => {
    const dicts = await loadDefaultDictionaries();
    const extendedManifest: LocaleManifest = {
      default_locale: defaultManifest.default_locale,
      locales: [
        ...defaultManifest.locales,
        {
          code: 'ar',
          native_name: 'العربية',
          direction: 'rtl',
          fallback_chain: ['en'],
          font_stack: ['Tahoma', 'Arial', 'sans-serif'],
        },
      ],
    };
    const extendedDicts = {
      ...dicts,
      ar: {
        ...dicts['en'],
        app: {
          name: 'OmniView-AR',
          tagline: 'Dynamic locale verified',
        },
        home: {
          ...(dicts['en'].home as Record<string, unknown>),
          recent_count: '{count, plural, =0 {AR-zero} other {AR-#}}',
        },
      },
    };

    const i18n = await initI18nWithManifest(extendedManifest, extendedDicts, 'ar');
    expect(i18n.t('app.name')).toBe('OmniView-AR');
    expect(i18n.t('home.recent_count', { count: 3 })).toBe('AR-3');
    expect(document.documentElement.lang).toBe('ar');
    expect(document.documentElement.dir).toBe('rtl');
  });
});
