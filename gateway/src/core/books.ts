export const driveFileIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const sha256Pattern = /^[a-fA-F0-9]{64}$/;
const rangePattern = /^bytes=(\d+)-(\d*)$/;

export type StartUploadRequest = {
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  kind: 'book' | 'cover';
};

export function isValidFileId(value: string): boolean {
  return driveFileIdPattern.test(value);
}

export function parseStartUpload(value: unknown): StartUploadRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 5) return null;
  const { name, mimeType, sizeBytes, sha256, kind } = obj;
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > 512) return null;
  if (typeof mimeType !== 'string' || mimeType.trim().length === 0 || mimeType.length > 128) return null;
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1) return null;
  if (typeof sha256 !== 'string' || !sha256Pattern.test(sha256)) return null;
  if (kind !== 'book' && kind !== 'cover') return null;
  return { name, mimeType, sizeBytes, sha256: sha256.toLowerCase(), kind };
}

export function parseCompleteUpload(value: unknown): { sizeBytes: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (Object.keys(obj).length !== 1) return null;
  const { sizeBytes } = obj;
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1) return null;
  return { sizeBytes };
}

export function parseRangeHeader(value: string | null): { start: number; end: number | null } | null | 'invalid' {
  if (value === null || value.trim() === '') return null;
  const match = rangePattern.exec(value.trim());
  if (!match) return 'invalid';
  const start = Number(match[1]);
  const end = match[2] === '' ? null : Number(match[2]);
  if (!Number.isSafeInteger(start) || start < 0) return 'invalid';
  if (end !== null && (!Number.isSafeInteger(end) || end < start)) return 'invalid';
  return { start, end };
}

/** Validates that a resumable Drive upload session URL points strictly to Google Drive uploads. */
export function isSafeDriveUploadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === 'https://www.googleapis.com'
      && parsed.pathname === '/upload/drive/v3/files'
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
}
