export interface ParsedDriveFileUri {
  readonly kind: 'win32' | 'wsl';
  readonly drive: string;
  readonly rest: string;
}

const WINDOWS_DRIVE_URI = /^file:\/\/\/([A-Za-z])(?::|%3[Aa])(?:\/(.*))?$/;
const WSL_MOUNT_URI = /^file:\/\/\/mnt\/([A-Za-z])(?:\/(.*))?$/;

function decodeUriSegmentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseDriveFileUri(uri: string): ParsedDriveFileUri | undefined {
  const winMatch = WINDOWS_DRIVE_URI.exec(uri);
  if (winMatch) {
    return {
      kind: 'win32',
      drive: winMatch[1]!.toLowerCase(),
      rest: (winMatch[2] ?? '').replace(/\/+$/, ''),
    };
  }
  const wslMatch = WSL_MOUNT_URI.exec(uri);
  if (wslMatch) {
    return {
      kind: 'wsl',
      drive: wslMatch[1]!.toLowerCase(),
      rest: (wslMatch[2] ?? '').replace(/\/+$/, ''),
    };
  }
  return undefined;
}

/**
 * Compares two workspace `file://` root URIs, treating Windows drive URIs
 * (`file:///D:/path`) and their WSL DrvFs mount equivalents (`file:///mnt/d/path`)
 * as the same workspace root.
 */
export function sameWorkspaceRootUri(a: string, b: string): boolean {
  if (a === b) return true;
  const pa = parseDriveFileUri(a);
  const pb = parseDriveFileUri(b);
  if (!pa || !pb) return false;
  // Do not perform case-insensitive folding when both URIs are POSIX `/mnt/...`
  // paths, since native Linux mounts under `/mnt` may be case-sensitive.
  if (pa.kind === 'wsl' && pb.kind === 'wsl') return false;
  if (pa.drive !== pb.drive) return false;
  return decodeUriSegmentSafe(pa.rest).toLowerCase() === decodeUriSegmentSafe(pb.rest).toLowerCase();
}

/**
 * Normalizes a persisted `file://` URI so it can be resolved to a local path
 * when a workspace created on Windows is opened in WSL (or vice versa).
 */
export function normalizeFileUriForPlatform(uri: string, platform: string): string {
  const parsed = parseDriveFileUri(uri);
  if (!parsed) return uri;
  if (platform !== 'win32' && parsed.kind === 'win32') {
    return `file:///mnt/${parsed.drive}${parsed.rest ? `/${parsed.rest}` : ''}`;
  }
  if (platform === 'win32' && parsed.kind === 'wsl') {
    return `file:///${parsed.drive.toUpperCase()}:/${parsed.rest}`;
  }
  return uri;
}
