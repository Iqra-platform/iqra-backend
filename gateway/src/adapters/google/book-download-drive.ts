import type { GoogleToken } from '../../core/types';
import type { BookDownloadDrive, BookRange, DriveReadFailure } from '../../ports/book-download';

export class GoogleBookDownloadDrive implements BookDownloadDrive {
  constructor(private readonly request: typeof fetch = (input, options) => fetch(input, options)) {}

  async metadata(token: GoogleToken, fileId: string): ReturnType<BookDownloadDrive['metadata']> {
    const url = fileUrl(fileId);
    url.searchParams.set('fields', 'size,mimeType,capabilities(canDownload)');
    const result = await this.request(url, {
      headers: { Authorization: 'Bearer ' + token.accessToken },
      redirect: 'manual', signal: AbortSignal.timeout(5_000),
    });
    if (!result.ok) return providerFailure(result);
    const data = await result.json<{ size?: unknown; mimeType?: unknown; capabilities?: { canDownload?: unknown } }>();
    if (data.capabilities?.canDownload !== true
      || (data.mimeType !== 'application/pdf' && data.mimeType !== 'application/epub+zip')) return { status: 404 };
    const size = typeof data.size === 'string' && /^\d{1,20}$/.test(data.size) ? Number(data.size) : NaN;
    if (!Number.isSafeInteger(size)) return { status: 502 };
    return { size, mediaType: data.mimeType };
  }

  async media(token: GoogleToken, fileId: string, range?: BookRange) {
    const url = fileUrl(fileId);
    url.searchParams.set('alt', 'media');
    const headers: Record<string, string> = { Authorization: 'Bearer ' + token.accessToken, 'Accept-Encoding': 'identity' };
    if (range) headers.Range = 'bytes=' + range.start + '-' + range.end;
    const result = await this.request(url, { headers, redirect: 'manual' });
    if (!result.ok || !result.body) return providerFailure(result);
    return { body: result.body, status: result.status, contentRange: result.headers.get('Content-Range'),
      contentEncoding: result.headers.get('Content-Encoding') };
  }
}

function fileUrl(id: string) {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(id)) throw new TypeError('Invalid Drive file ID');
  return new URL('https://www.googleapis.com/drive/v3/files/' + id);
}

async function providerFailure(response: Response): Promise<DriveReadFailure> {
  if (response.status !== 403 && response.status !== 429) {
    void response.body?.cancel().catch(() => undefined);
    return { status: response.status };
  }
  const body = await response.json<{ error?: { errors?: { reason?: string }[] } }>().catch(() => null);
  const rate = body?.error?.errors?.some(item => item.reason === 'rateLimitExceeded' || item.reason === 'userRateLimitExceeded');
  return rate ? { status: response.status, reason: 'rateLimitExceeded' } : { status: response.status };
}
