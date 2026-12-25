import i18next, { type i18n as I18nInstance } from 'i18next';
import ICU from 'i18next-icu';
import { initReactI18next } from 'react-i18next';
import manifestJson from '../../../../locales/manifest.json';

export interface LocaleDescriptor {
  code: string;
  native_name: string;
  direction: 'ltr' | 'rtl';
  fallback_chain: string[];
  font_stack: string[];
}

export interface LocaleManifest {
  default_locale: string;
  locales: LocaleDescriptor[];
}

export type LocaleDictionaries = Record<string, Record<string, unknown>>;

const localeGlob = import.meta.glob<{ default: Record<string, unknown> }>(
  '../../../../locales/*/common.json',
);

const localeLoaders: Record<string, () => Promise<Record<string, unknown>>> = {};
for (const [path, loader] of Object.entries(localeGlob)) {
  const match = /locales\/([^/]+)\/common\.json$/.exec(path.replace(/\\/g, '/'));
  if (match?.[1]) {
    localeLoaders[match[1]] = async () => {
      const mod = await loader();
      return mod.default ?? (mod as unknown as Record<string, unknown>);
    };
  }
}

const loadedDictCache: LocaleDictionaries = {};
const inFlightDictLoads = new Map<string, Promise<Record<string, unknown> | undefined>>();

export async function loadLocaleDictionary(
  code: string,
): Promise<Record<string, unknown> | undefined> {
  if (loadedDictCache[code]) {
    return loadedDictCache[code];
  }
  const existing = inFlightDictLoads.get(code);
  if (existing) {
    return existing;
  }
  const loader = localeLoaders[code];
  if (!loader) {
    return undefined;
  }
  const promise = loader()
    .then((dict) => {
      loadedDictCache[code] = dict;
      return dict;
    })
    .finally(() => {
      inFlightDictLoads.delete(code);
    });
  inFlightDictLoads.set(code, promise);
  return promise;
}

export async function loadDefaultDictionaries(): Promise<LocaleDictionaries> {
  const entries = await Promise.all(
    Object.keys(localeLoaders).map(async (code) => [code, await loadLocaleDictionary(code)] as const),
  );
  const dicts: LocaleDictionaries = {};
  for (const [code, dict] of entries) {
    if (dict) {
      dicts[code] = dict;
    }
  }
  return dicts;
}

export const defaultManifest: LocaleManifest = manifestJson as LocaleManifest;

export function detectInitialLocale(manifest: LocaleManifest): string {
  const supported = new Set(manifest.locales.map((l) => l.code));
  const navLangs = typeof navigator !== 'undefined' ? navigator.languages : [];
  for (const candidate of navLangs) {
    if (supported.has(candidate)) return candidate;
    const base = candidate.split('-')[0];
    const prefixMatch = manifest.locales.find(
      (l) => l.code === base || l.code.startsWith(`${base}-`),
    );
    if (prefixMatch) return prefixMatch.code;
  }
  return manifest.default_locale;
}

export function applyLocaleToDocument(manifest: LocaleManifest, code: string): void {
  if (typeof document === 'undefined') return;
  const entry =
    manifest.locales.find((l) => l.code === code) ??
    manifest.locales.find((l) => l.code === manifest.default_locale);
  if (!entry) return;
  document.documentElement.lang = entry.code;
  document.documentElement.dir = entry.direction;
  document.body.style.fontFamily = entry.font_stack.join(', ');
}

export async function initI18nWithManifest(
  manifest: LocaleManifest = defaultManifest,
  dictionaries?: LocaleDictionaries,
  initialLocale?: string,
): Promise<I18nInstance> {
  const instance = i18next.createInstance();
  const fallbackLng: Record<string, string[]> = {
    default: [manifest.default_locale],
  };

  for (const loc of manifest.locales) {
    if (loc.fallback_chain.length > 0) {
      fallbackLng[loc.code] = loc.fallback_chain;
    }
  }

  const startLang = initialLocale ?? detectInitialLocale(manifest);
  if (dictionaries) {
    const resources: Record<string, { common: Record<string, unknown> }> = {};
    for (const loc of manifest.locales) {
      const dict = dictionaries[loc.code];
      if (dict) {
        resources[loc.code] = { common: dict };
      }
    }
    await instance
      .use(ICU)
      .use(initReactI18next)
      .init({
        lng: startLang,
        fallbackLng,
        load: 'currentOnly',
        ns: ['common'],
        defaultNS: 'common',
        resources,
        interpolation: {
          escapeValue: false,
        },
      });
  } else {
    const lazyBackend = {
      type: 'backend' as const,
      init() {},
      read(
        language: string,
        _namespace: string,
        callback: (error: Error | null, data: Record<string, unknown> | false) => void,
      ) {
        void loadLocaleDictionary(language)
          .then((dict) => callback(null, dict ?? false))
          .catch((err) => callback(err instanceof Error ? err : new Error(String(err)), false));
      },
    };
    await instance
      .use(lazyBackend)
      .use(ICU)
      .use(initReactI18next)
      .init({
        // Start the async dictionary import alongside the shell, without a timer turn.
        initAsync: false,
        lng: startLang,
        fallbackLng,
        load: 'currentOnly',
        ns: ['common'],
        defaultNS: 'common',
        interpolation: {
          escapeValue: false,
        },
      });
  }

  applyLocaleToDocument(manifest, instance.language);
  return instance;
}
