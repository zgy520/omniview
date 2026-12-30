import type { AppError, ErrorCode } from '../generated/core';
import type { AppErrorPayload } from '../types/core';

const ERROR_CODE_SET: Record<ErrorCode, true> = {
  FILE_NOT_FOUND: true,
  PERMISSION_DENIED: true,
  INVALID_RESOURCE_URI: true,
  UNSUPPORTED_URI_SCHEME: true,
  UNSUPPORTED_FORMAT: true,
  CORRUPTED_DOCUMENT: true,
  ENCODING_DETECTION_FAILED: true,
  PLUGIN_NOT_INSTALLED: true,
  PLUGIN_VERIFICATION_FAILED: true,
  ENTITLEMENT_REQUIRED: true,
  INTERNAL_ERROR: true,
};

/** Runtime guard bound to Rust-generated `ErrorCode`. */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ERROR_CODE_SET, value);
}

/** Type guard distinguishing structured Rust `AppError` payloads from JS/transport errors. */
export function isAppError(err: unknown): err is AppError {
  if (err === null || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; recoverable?: unknown; params?: unknown };
  return (
    isErrorCode(candidate.code) &&
    typeof candidate.recoverable === 'boolean' &&
    'params' in candidate
  );
}

function sanitizeParamValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (key === 'uri' || key === 'path' || key === 'local_uri') {
    // Never render directory components in the UI.
    const leaf = value.split(/[?#]/)[0].replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? '';
    try {
      return decodeURIComponent(leaf).slice(0, 80) || 'resource';
    } catch {
      return leaf.slice(0, 80) || 'resource';
    }
  }
  if (key === 'detail') {
    const suspicious =
      value.includes('/') ||
      value.includes('\\') ||
      /token|password|secret|api[_-]?key|authorization|bearer /i.test(value);
    return suspicious ? 'internal' : value.slice(0, 160);
  }
  return value.slice(0, 128);
}

function normalizeParams(params: unknown): Record<string, unknown> {
  if (params !== null && typeof params === 'object' && !Array.isArray(params)) {
    return Object.fromEntries(
      Object.entries(params as Record<string, unknown>).map(([k, v]) => [
        k,
        sanitizeParamValue(k, v),
      ]),
    );
  }
  if (params === null || params === undefined) {
    return {};
  }
  return { detail: sanitizeParamValue('detail', String(params)) };
}

/**
 * Normalizes either a structured Rust `AppError` or an arbitrary JS/transport exception into a
 * safe UI error payload whose `code` is guaranteed to belong to Rust's closed `ErrorCode` union.
 */
export function normalizeAppError(
  err: unknown,
  fallbackCode: ErrorCode = 'INTERNAL_ERROR',
): AppErrorPayload {
  if (isAppError(err)) {
    return {
      code: err.code,
      params: normalizeParams(err.params),
      recoverable: err.recoverable,
    };
  }
  if (err instanceof Error) {
    if (isErrorCode(err.message)) {
      return {
        code: err.message,
        params: {},
        recoverable: true,
      };
    }
    return {
      code: fallbackCode,
      params: { detail: sanitizeParamValue('detail', err.message) },
      recoverable: true,
    };
  }
  if (err !== null && typeof err === 'object') {
    const partial = err as { code?: unknown; params?: unknown; recoverable?: unknown };
    if (isErrorCode(partial.code)) {
      return {
        code: partial.code,
        params: normalizeParams(partial.params),
        recoverable: typeof partial.recoverable === 'boolean' ? partial.recoverable : true,
      };
    }
  }
  return {
    code: fallbackCode,
    params: {
      detail: sanitizeParamValue('detail', err === undefined || err === null ? '' : String(err)),
    },
    recoverable: true,
  };
}

/**
 * Parameters safe to interpolate into a user-facing error message. Raw
 * exception text (`detail`) is never shown: it can carry paths, tokens or
 * backend internals, so it collapses to a fixed token. Path-like values are
 * reduced to their leaf name. Applied at render time as a second line of
 * defence, whatever produced the payload.
 */
export function sanitizeErrorParamsForDisplay(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (key === 'detail') {
      out[key] = 'internal';
    } else if (key === 'uri' || key === 'path' || key === 'local_uri') {
      out[key] = sanitizeParamValue(key, value);
    } else if (typeof value === 'string') {
      out[key] = value.slice(0, 80);
    } else {
      out[key] = value;
    }
  }
  if (!('detail' in out)) out.detail = 'internal';
  return out;
}

/** Maps a structured error payload to its user-facing locale key, preserving specific hints. */
export function appErrorI18nKey(err: AppErrorPayload): string {
  if (err.code === 'UNSUPPORTED_FORMAT' && err.params.reason === 'epub_drm_protected') {
    return 'errors.EPUB_DRM_PROTECTED';
  }
  if (err.params.reason === 'unsupported_editor_encoding') {
    return 'editor.unsupported_encoding';
  }
  if (err.params.reason === 'editor_save_too_large') {
    return 'editor.save_too_large';
  }
  if (err.params.reason === 'file_too_large') {
    return 'editor.file_too_large';
  }
  if (err.params.reason === 'editor_save_conflict') {
    return 'editor.conflict_desc';
  }
  if (err.params.reason === 'conflict_disk_unreadable') {
    return 'editor.conflict_disk_unreadable';
  }
  return `errors.${err.code}`;
}
