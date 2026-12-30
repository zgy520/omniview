export interface FormattedResourceLocation {
  fileName: string;
  directory: string;
  fullPath: string;
  isLocalFile: boolean;
}

/** `decodeURIComponent` that returns the input unchanged on malformed escapes (e.g. a lone `%`). */
export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeDisplayPath(raw: string): string {
  return safeDecodeURIComponent(raw);
}

/**
 * Formats a normalized `ResourceUri` strictly for UI display (title bar & tooltips)
 * without ever storing bare OS paths in state, IPC, or SQLite.
 */
export function formatResourceUriLocation(
  uri: string,
  fallbackTitle = '',
): FormattedResourceLocation {
  const trimmed = uri.trim();
  if (!trimmed) {
    return {
      fileName: fallbackTitle,
      directory: '',
      fullPath: fallbackTitle,
      isLocalFile: false,
    };
  }

  if (trimmed.toLowerCase().startsWith('file://')) {
    const afterScheme = trimmed.slice('file://'.length);
    const decoded = normalizeDisplayPath(afterScheme);

    // Windows drive URI: file:///D:/docs/report.pdf -> /D:/docs/report.pdf
    const winDriveMatch = /^\/([A-Za-z]:)(\/.*)?$/.exec(decoded);
    if (winDriveMatch) {
      const drive = winDriveMatch[1];
      const rest = (winDriveMatch[2] ?? '').replace(/\//g, '\\');
      const fullPath = `${drive}${rest || '\\'}`;
      const trimmedTail = fullPath.replace(/\\+$/, '');
      const lastSep = trimmedTail.lastIndexOf('\\');
      const fileName =
        lastSep > 2 ? trimmedTail.slice(lastSep + 1) : fallbackTitle || trimmedTail;
      const directory =
        lastSep > 2 ? trimmedTail.slice(0, lastSep) : `${drive}\\`;
      return {
        fileName,
        directory,
        fullPath,
        isLocalFile: true,
      };
    }

    // Windows UNC URI: file://server/share/folder/file.txt
    if (!decoded.startsWith('/')) {
      const uncPath = `\\\\${decoded.replace(/\//g, '\\')}`;
      const lastSep = uncPath.lastIndexOf('\\');
      const fileName =
        lastSep >= 2 ? uncPath.slice(lastSep + 1) : fallbackTitle || uncPath;
      const directory = lastSep > 2 ? uncPath.slice(0, lastSep) : uncPath;
      return {
        fileName,
        directory,
        fullPath: uncPath,
        isLocalFile: true,
      };
    }

    // POSIX file URI: file:///Users/alice/docs/readme.md
    const posixFull = decoded;
    const cleanPosix = posixFull.length > 1 ? posixFull.replace(/\/+$/, '') : posixFull;
    const lastSlash = cleanPosix.lastIndexOf('/');
    const fileName =
      lastSlash >= 0 ? cleanPosix.slice(lastSlash + 1) || fallbackTitle : fallbackTitle;
    const directory =
      lastSlash > 0 ? cleanPosix.slice(0, lastSlash) : lastSlash === 0 ? '/' : '';
    return {
      fileName: fileName || fallbackTitle,
      directory,
      fullPath: posixFull,
      isLocalFile: true,
    };
  }

  // Non-file schemes (https://, archive://, disk://, content://, etc.)
  const qIdx = trimmed.search(/[?#]/);
  const withoutQuery = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  const decodedNonFile = normalizeDisplayPath(withoutQuery);
  const lastSlash = decodedNonFile.lastIndexOf('/');
  const schemeSep = decodedNonFile.indexOf('://');
  const minSplit = schemeSep >= 0 ? schemeSep + 2 : -1;

  if (lastSlash > minSplit) {
    const parsedName = decodedNonFile.slice(lastSlash + 1);
    const dir = decodedNonFile.slice(0, lastSlash);
    return {
      fileName: parsedName || fallbackTitle || trimmed,
      directory: dir,
      // Location display never exposes query/fragment (may carry tokens).
      fullPath: decodedNonFile,
      isLocalFile: false,
    };
  }

  // Hide internal ephemeral/draft/canvas scheme URIs from visible directory paths.
  const lowerNonFile = decodedNonFile.toLowerCase();
  if (
    lowerNonFile.startsWith('draft://') ||
    lowerNonFile.startsWith('note://') ||
    lowerNonFile.startsWith('memory://')
  ) {
    return {
      fileName: fallbackTitle || decodedNonFile,
      directory: '',
      fullPath: fallbackTitle || decodedNonFile,
      isLocalFile: false,
    };
  }

  return {
    fileName: fallbackTitle || decodedNonFile,
    directory: decodedNonFile,
    fullPath: decodedNonFile,
    isLocalFile: false,
  };
}
