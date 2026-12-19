import { isSafeDriveUploadUrl, isValidFileId, type StartUploadRequest } from '../../core/books';
import type { GoogleToken } from '../../core/types';

const origin = 'https://www.googleapis.com';
const folderMime = 'application/vnd.google-apps.folder';
const timeoutMs = 30_000;

export type FileMetadata = { id: string; size: number };
export type DownloadResult =
  | {
    status: 200 | 206;
    body: ReadableStream<Uint8Array>;
    contentType: string;
    contentLength: number | null;
    contentRange: string | null;
    acceptRanges: string | null;
  }
  | { status: 404 | 416 };

export class DriveBooksFailure extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'DriveBooksFailure';
  }
}

/** Google Drive v3 adapter for book files and covers. */
export class GoogleBooksDrive {
  constructor(private readonly request: typeof fetch = (input, init) => fetch(input, init)) {}

  async ensureBooksFolder(token: GoogleToken, cachedId?: string | null): Promise<string> {
    if (cachedId && isValidFileId(cachedId)) return cachedId;
    const searchUrl = new URL('/drive/v3/files', origin);
    searchUrl.search = new URLSearchParams({
      q: `mimeType = '${folderMime}' and name = 'Iqra' and trashed = false`,
      fields: 'files(id)',
      pageSize: '1',
    }).toString();
    const searchRes = await this.call(searchUrl, token);
    if (!searchRes.ok) {
      void searchRes.body?.cancel().catch(() => undefined);
      throw new DriveBooksFailure(searchRes.status, 'Drive folder search failed');
    }
    const found = await searchRes.json<{ files?: { id?: unknown }[] }>();
    const existing = found.files?.[0]?.id;
    if (typeof existing === 'string' && isValidFileId(existing)) return existing;

    const createRes = await this.call(new URL('/drive/v3/files?fields=id', origin), token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Iqra', mimeType: folderMime }),
    });
    if (!createRes.ok) {
      void createRes.body?.cancel().catch(() => undefined);
      throw new DriveBooksFailure(createRes.status, 'Drive folder creation failed');
    }
    const created = await createRes.json<{ id?: unknown }>();
    if (typeof created.id !== 'string' || !isValidFileId(created.id)) {
      throw new DriveBooksFailure(502, 'Invalid Drive folder ID returned');
    }
    return created.id;
  }

  async startResumableUpload(
    token: GoogleToken,
    input: StartUploadRequest & { folderId?: string; origin?: string },
  ): Promise<{ uploadUrl: string }> {
    const parent = input.kind === 'cover' ? 'appDataFolder' : input.folderId;
    const url = new URL('/upload/drive/v3/files?uploadType=resumable', origin);
    const res = await this.call(url, token, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': input.mimeType,
        'X-Upload-Content-Length': String(input.sizeBytes),
        ...(input.origin ? { Origin: input.origin } : {}),
      },
      body: JSON.stringify({
        name: input.name,
        mimeType: input.mimeType,
        ...(parent ? { parents: [parent] } : {}),
        appProperties: { iqraSha256: input.sha256, iqraKind: input.kind },
      }),
    });
    void res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new DriveBooksFailure(res.status, 'Drive upload session failed');
    const location = res.headers.get('Location');
    if (!location || !isSafeDriveUploadUrl(location)) {
      throw new DriveBooksFailure(502, 'Unrecognized Drive upload session URL');
    }
    return { uploadUrl: location };
  }

  async getFileMetadata(token: GoogleToken, fileId: string): Promise<FileMetadata | null> {
    if (!isValidFileId(fileId)) throw new DriveBooksFailure(400, 'Invalid file ID');
    const url = new URL(`/drive/v3/files/${fileId}?fields=id,size,trashed`, origin);
    const res = await this.call(url, token);
    if (res.status === 404) {
      void res.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new DriveBooksFailure(res.status, 'Drive metadata lookup failed');
    }
    const data = await res.json<{ id?: unknown; size?: unknown; trashed?: unknown }>();
    if (data.trashed === true || typeof data.id !== 'string' || !isValidFileId(data.id)) return null;
    const size = typeof data.size === 'string' || typeof data.size === 'number' ? Number(data.size) : 0;
    return { id: data.id, size: Number.isSafeInteger(size) && size >= 0 ? size : 0 };
  }

  async downloadFile(token: GoogleToken, fileId: string, rangeHeader?: string | null): Promise<DownloadResult> {
    if (!isValidFileId(fileId)) throw new DriveBooksFailure(400, 'Invalid file ID');
    const url = new URL(`/drive/v3/files/${fileId}?alt=media`, origin);
    const headers: Record<string, string> = {};
    if (rangeHeader) headers['Range'] = rangeHeader;
    const res = await this.call(url, token, { headers });
    if (res.status === 404 || res.status === 416) {
      void res.body?.cancel().catch(() => undefined);
      return { status: res.status };
    }
    if (res.status !== 200 && res.status !== 206) {
      void res.body?.cancel().catch(() => undefined);
      throw new DriveBooksFailure(res.status, 'Drive download failed');
    }
    if (!res.body) throw new DriveBooksFailure(502, 'Missing Drive download stream');
    const rawLen = res.headers.get('Content-Length');
    const parsedLen = rawLen !== null ? Number(rawLen) : NaN;
    return {
      status: res.status,
      body: res.body,
      contentType: res.headers.get('Content-Type') ?? 'application/octet-stream',
      contentLength: Number.isSafeInteger(parsedLen) && parsedLen >= 0 ? parsedLen : null,
      contentRange: res.headers.get('Content-Range'),
      acceptRanges: res.headers.get('Accept-Ranges') ?? 'bytes',
    };
  }

  async deleteFile(token: GoogleToken, fileId: string): Promise<'deleted' | 'not_found'> {
    if (!isValidFileId(fileId)) throw new DriveBooksFailure(400, 'Invalid file ID');
    const url = new URL(`/drive/v3/files/${fileId}`, origin);
    const res = await this.call(url, token, { method: 'DELETE' });
    void res.body?.cancel().catch(() => undefined);
    if (res.status === 404) return 'not_found';
    if (!res.ok) throw new DriveBooksFailure(res.status, 'Drive delete failed');
    return 'deleted';
  }

  private call(url: URL, token: GoogleToken, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', 'Bearer ' + token.accessToken);
    return this.request(url, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  }
}
