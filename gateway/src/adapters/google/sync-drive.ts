import { isValidShardName } from '../../core/shards';
import type { GoogleToken } from '../../core/types';

const origin = 'https://www.googleapis.com';
const idFormat = /^[A-Za-z0-9_-]+$/;
const timeoutMs = 20_000;

export type ListedShard = { name: string; driveFileId: string; size: number };
export type ReadShardResult = { status: 200; body: string } | { status: 404 };

type DriveFileItem = { id?: unknown; name?: unknown; size?: unknown; modifiedTime?: unknown };
type ListResponse = { files?: DriveFileItem[]; nextPageToken?: unknown };

export class DriveSyncFailure extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'DriveSyncFailure';
  }
}

/** Google Drive v3 adapter for appDataFolder sync shards. */
export class GoogleSyncDrive {
  constructor(private readonly request: typeof fetch = (input, init) => fetch(input, init)) {}

  async listShards(token: GoogleToken): Promise<ListedShard[]> {
    const groups = new Map<string, { id: string; modifiedTime: string; size: number }[]>();
    let pageToken: string | undefined;
    do {
      const url = new URL('/drive/v3/files', origin);
      url.search = new URLSearchParams({
        spaces: 'appDataFolder',
        q: 'trashed = false',
        fields: 'nextPageToken,files(id,name,size,modifiedTime)',
        pageSize: '1000',
        ...(pageToken ? { pageToken } : {}),
      }).toString();
      const response = await this.call(url, token);
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new DriveSyncFailure(response.status, 'Drive shard listing failed');
      }
      const data = await response.json<ListResponse>();
      const files = Array.isArray(data.files) ? data.files : [];
      for (const file of files) {
        if (typeof file.id !== 'string' || !idFormat.test(file.id) || typeof file.name !== 'string') continue;
        if (!isValidShardName(file.name)) continue;
        const size = parseSize(file.size);
        const modifiedTime = typeof file.modifiedTime === 'string' ? file.modifiedTime : '';
        const list = groups.get(file.name) ?? [];
        list.push({ id: file.id, modifiedTime, size });
        groups.set(file.name, list);
      }
      pageToken = typeof data.nextPageToken === 'string' && data.nextPageToken && data.nextPageToken !== pageToken
        ? data.nextPageToken
        : undefined;
    } while (pageToken);

    const result: ListedShard[] = [];
    for (const [name, entries] of groups) {
      entries.sort((a, b) => a.modifiedTime.localeCompare(b.modifiedTime) || a.id.localeCompare(b.id));
      const primary = entries[0];
      result.push({ name, driveFileId: primary.id, size: primary.size });
    }
    return result;
  }

  async readShard(token: GoogleToken, fileId: string): Promise<ReadShardResult> {
    if (!idFormat.test(fileId)) throw new DriveSyncFailure(400, 'Invalid shard file ID');
    const url = new URL(`/drive/v3/files/${fileId}?alt=media`, origin);
    const response = await this.call(url, token);
    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      return { status: 404 };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new DriveSyncFailure(response.status, 'Drive shard read failed');
    }
    return { status: 200, body: await response.text() };
  }

  async writeShard(token: GoogleToken, name: string, body: string, existingFileId?: string | null): Promise<{ driveFileId: string; size: number }> {
    if (!isValidShardName(name)) throw new DriveSyncFailure(400, 'Invalid shard name');
    const bytes = new TextEncoder().encode(body);
    let response: Response;
    if (existingFileId) {
      if (!idFormat.test(existingFileId)) throw new DriveSyncFailure(400, 'Invalid shard file ID');
      const url = new URL(`/upload/drive/v3/files/${existingFileId}?uploadType=media&fields=id,size`, origin);
      response = await this.call(url, token, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: bytes,
      });
    } else {
      const boundary = 'iqra-' + crypto.randomUUID();
      const meta = JSON.stringify({ name, parents: ['appDataFolder'], mimeType: 'application/json' });
      const payload = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`
        + `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${body}\r\n--${boundary}--`;
      const url = new URL('/upload/drive/v3/files?uploadType=multipart&fields=id,size', origin);
      response = await this.call(url, token, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: payload,
      });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new DriveSyncFailure(response.status, 'Drive shard write failed');
    }
    const data = await response.json<{ id?: unknown; size?: unknown }>();
    if (typeof data.id !== 'string' || !idFormat.test(data.id)) {
      throw new DriveSyncFailure(502, 'Invalid Drive file ID returned');
    }
    return { driveFileId: data.id, size: data.size !== undefined ? parseSize(data.size) : bytes.byteLength };
  }

  private call(url: URL, token: GoogleToken, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', 'Bearer ' + token.accessToken);
    return this.request(url, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  }
}

function parseSize(value: unknown): number {
  const num = typeof value === 'string' || typeof value === 'number' ? Number(value) : 0;
  return Number.isSafeInteger(num) && num >= 0 ? num : 0;
}
