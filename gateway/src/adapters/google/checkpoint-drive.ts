import { checkpointFileNamePattern } from '../../core/checkpoint-file';
import type { GoogleToken } from '../../core/types';

const origin = 'https://www.googleapis.com';
const idFormat = /^[A-Za-z0-9_-]+$/;

export class GoogleCheckpointDrive {
  constructor(private readonly request: typeof fetch = (input, init) => fetch(input, init)) {}

  async findByName(token: GoogleToken, name: string) {
    assertName(name);
    let pageToken: string | undefined;
    do {
      const url = new URL('/drive/v3/files', origin);
      url.search = new URLSearchParams({ spaces: 'appDataFolder', fields: 'files(id),nextPageToken,incompleteSearch',
        q: "trashed = false and name = '" + name + "'", pageSize: '1', ...(pageToken ? { pageToken } : {}) }).toString();
      const response = await this.call(url, token);
      const data = await response.json<{ files?: { id: string }[]; nextPageToken?: string; incompleteSearch?: boolean }>();
      if (data.incompleteSearch || !Array.isArray(data.files)) throw new Error('Incomplete checkpoint search');
      const file = data.files[0];
      if (file) return { id: assertId(file.id) };
      if (data.nextPageToken && (typeof data.nextPageToken !== 'string' || pageToken === data.nextPageToken)) {
        throw new Error('Invalid checkpoint search cursor');
      }
      pageToken = data.nextPageToken;
    } while (pageToken);
  }

  async createAppData(token: GoogleToken, name: string, content: ReadableStream<Uint8Array>) {
    assertName(name);
    const bytes = await new Response(content).arrayBuffer();
    const url = new URL('/upload/drive/v3/files?uploadType=resumable&fields=id', origin);
    const session = await this.call(url, token, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': 'application/octet-stream',
        'X-Upload-Content-Length': String(bytes.byteLength) },
      body: JSON.stringify({ name, parents: ['appDataFolder'], mimeType: 'application/octet-stream' }),
    });
    const location = session.headers.get('Location');
    if (!location) throw new Error('Drive did not return an upload session');
    const upload = new URL(location);
    if (upload.origin !== origin || upload.pathname !== '/upload/drive/v3/files' || upload.username || upload.password) {
      throw new Error('Unrecognized Drive upload session');
    }
    const response = await this.call(upload, token, { method: 'PUT', body: bytes,
      headers: { 'Content-Type': 'application/octet-stream' } });
    const { id } = await response.json<{ id: string }>();
    return { id: assertId(id), name, size: bytes.byteLength, modifiedAt: Date.now() };
  }

  async download(token: GoogleToken, id: string) {
    const url = new URL('/drive/v3/files/' + assertId(id) + '?alt=media', origin);
    const response = await this.call(url, token);
    if (!response.body) throw new Error('Missing checkpoint content');
    return response.body;
  }

  private async call(url: URL, token: GoogleToken, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', 'Bearer ' + token.accessToken);
    const response = await this.request(url, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('Drive checkpoint request failed');
    }
    return response;
  }
}

function assertName(name: string) {
  if (!checkpointFileNamePattern.test(name)) throw new Error('Invalid checkpoint name');
}

function assertId(id: unknown): string {
  if (typeof id !== 'string' || !idFormat.test(id)) throw new Error('Invalid checkpoint file ID');
  return id;
}
