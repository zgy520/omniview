import type { UpdateCheckResult } from '../generated/desktop/system';

export const UPDATE_CHECK_PREF_KEY = 'update_check_prefs';
export const UPDATE_CHECK_INITIAL_DELAY_MS = 2_000;
export const UPDATE_CHECK_DAILY_HOUR = 10;
export const UPDATE_CHECK_RELEASES_FALLBACK_URL =
  'https://github.com/zgy520/omniview/releases/latest';
const UPDATE_CHECK_ALLOWED_URL_PREFIX = 'https://github.com/zgy520/omniview/releases/';
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface UpdateCheckCachedLatest {
  version: string;
  releaseUrl: string;
  publishedAt: string | null;
  notesExcerpt: string | null;
}

export interface UpdateCheckPrefs {
  enabled: boolean;
  lastCheckedDate: string | null;
  ignoredVersion: string | null;
  notifiedVersion: string | null;
  cachedLatest: UpdateCheckCachedLatest | null;
}

export const DEFAULT_UPDATE_CHECK_PREFS: UpdateCheckPrefs = {
  enabled: true,
  lastCheckedDate: null,
  ignoredVersion: null,
  notifiedVersion: null,
  cachedLatest: null,
};

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
}

function parseNumericSegment(segment: string): number | null {
  if (!segment || !/^\d+$/.test(segment)) return null;
  const num = Number(segment);
  return Number.isSafeInteger(num) ? num : null;
}

function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const withoutV = trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed.slice(1) : trimmed;
  const withoutBuild = withoutV.split('+', 1)[0] ?? '';
  const dashIndex = withoutBuild.indexOf('-');
  let core = withoutBuild;
  let prerelease = false;
  if (dashIndex >= 0) {
    const pre = withoutBuild.slice(dashIndex + 1);
    if (!pre) return null;
    core = withoutBuild.slice(0, dashIndex);
    prerelease = true;
  }
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const major = parseNumericSegment(parts[0]);
  const minor = parseNumericSegment(parts[1]);
  const patch = parseNumericSegment(parts[2]);
  if (major === null || minor === null || patch === null) return null;
  return { major, minor, patch, prerelease };
}

/**
 * Compares two strict SemVer strings (optional leading `v`/`V`, `+build`, `-prerelease`).
 * Returns negative if `a < b`, `0` if equal, positive if `a > b`, or `null` if invalid.
 */
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease ? -1 : 1;
}

export function isVersionNewer(current: string, remote: string): boolean {
  const pr = parseSemver(remote);
  if (!pr || pr.prerelease) return false;
  const cmp = compareSemver(current, remote);
  return cmp !== null && cmp < 0;
}

export function normalizeVersionLabel(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed.slice(1) : trimmed;
}

export function sanitizeReleaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') return UPDATE_CHECK_RELEASES_FALLBACK_URL;
  const trimmed = raw.trim();
  if (!trimmed) return UPDATE_CHECK_RELEASES_FALLBACK_URL;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'github.com' ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      return UPDATE_CHECK_RELEASES_FALLBACK_URL;
    }
    return parsed.href.startsWith(UPDATE_CHECK_ALLOWED_URL_PREFIX)
      ? parsed.href
      : UPDATE_CHECK_RELEASES_FALLBACK_URL;
  } catch {
    return UPDATE_CHECK_RELEASES_FALLBACK_URL;
  }
}

export function formatLocalCalendarDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function parseUpdateCheckPrefs(raw: unknown): UpdateCheckPrefs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_UPDATE_CHECK_PREFS };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true;
  const dateRaw = asNonEmptyString(obj.lastCheckedDate);
  const lastCheckedDate = dateRaw && /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : null;
  const ignoredRaw = asNonEmptyString(obj.ignoredVersion);
  const ignoredVersion = ignoredRaw ? normalizeVersionLabel(ignoredRaw) : null;
  const notifiedRaw = asNonEmptyString(obj.notifiedVersion);
  const notifiedVersion = notifiedRaw ? normalizeVersionLabel(notifiedRaw) : null;

  let cachedLatest: UpdateCheckCachedLatest | null = null;
  if (obj.cachedLatest && typeof obj.cachedLatest === 'object' && !Array.isArray(obj.cachedLatest)) {
    const entry = obj.cachedLatest as Record<string, unknown>;
    const versionRaw = asNonEmptyString(entry.version);
    if (versionRaw && parseSemver(versionRaw)) {
      cachedLatest = {
        version: normalizeVersionLabel(versionRaw),
        releaseUrl: sanitizeReleaseUrl(entry.releaseUrl),
        publishedAt: asNonEmptyString(entry.publishedAt),
        notesExcerpt: asNonEmptyString(entry.notesExcerpt),
      };
    }
  }

  return {
    enabled,
    lastCheckedDate,
    ignoredVersion,
    notifiedVersion,
    cachedLatest,
  };
}

export function applyUpdateCheckResult(
  prefs: UpdateCheckPrefs,
  result: UpdateCheckResult,
  now: Date,
): UpdateCheckPrefs {
  if (result.status === 'unsupported') {
    return prefs;
  }
  const today = formatLocalCalendarDate(now);
  if (result.status === 'update_available' && result.latest_version) {
    const version = normalizeVersionLabel(result.latest_version);
    if (!parseSemver(version)) {
      return { ...prefs, lastCheckedDate: today };
    }
    return {
      ...prefs,
      lastCheckedDate: today,
      cachedLatest: {
        version,
        releaseUrl: sanitizeReleaseUrl(result.release_url),
        publishedAt: asNonEmptyString(result.published_at),
        notesExcerpt: asNonEmptyString(result.notes_excerpt),
      },
    };
  }
  return {
    ...prefs,
    lastCheckedDate: today,
    cachedLatest: null,
  };
}

export function getAvailableUpdate(
  prefs: UpdateCheckPrefs,
  currentVersion: string,
  options?: { includeIgnored?: boolean },
): UpdateCheckCachedLatest | null {
  const cached = prefs.cachedLatest;
  if (!cached) return null;
  if (!isVersionNewer(currentVersion, cached.version)) return null;
  if (!options?.includeIgnored && prefs.ignoredVersion === cached.version) {
    return null;
  }
  return cached;
}

export function shouldShowUpdateToast(
  prefs: UpdateCheckPrefs,
  currentVersion: string,
  opts: { isPrimaryWindow: boolean; zenMode: boolean; dismissedThisSession: boolean },
): boolean {
  if (!opts.isPrimaryWindow || opts.zenMode || opts.dismissedThisSession) {
    return false;
  }
  const available = getAvailableUpdate(prefs, currentVersion);
  if (!available) return false;
  return prefs.notifiedVersion !== available.version;
}

export function shouldRunStartupCheck(prefs: UpdateCheckPrefs, now: Date): boolean {
  if (!prefs.enabled) return false;
  return prefs.lastCheckedDate !== formatLocalCalendarDate(now);
}

/**
 * Computes milliseconds until the next due daily check at `fixedHour:00` local time.
 * - If today has already been checked, targets tomorrow at `fixedHour:00`.
 * - If today has not been checked yet, targets today at `fixedHour:00` (or `0` if past).
 * Clamped to `[0, 2_147_483_647]` for safe `setTimeout` scheduling.
 */
export function msUntilNextDailyCheck(
  prefs: UpdateCheckPrefs,
  now: Date,
  fixedHour = UPDATE_CHECK_DAILY_HOUR,
): number {
  const today = formatLocalCalendarDate(now);
  const target = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + (prefs.lastCheckedDate === today ? 1 : 0),
    fixedHour,
    0,
    0,
    0,
  );
  const diff = target.getTime() - now.getTime();
  return Math.min(Math.max(0, diff), MAX_TIMEOUT_MS);
}

export function formatReleaseDate(iso: string | null | undefined, locale: string): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(parsed);
  } catch {
    return iso.slice(0, 10);
  }
}
