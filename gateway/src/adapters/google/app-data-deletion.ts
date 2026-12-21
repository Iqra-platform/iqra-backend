import type { GoogleToken } from '../../core/types';

const files = 'https://www.googleapis.com/drive/v3/files';
const maxDeletes = 20;
// Existing clients also write EPUB-prefixed book and session shards.
const syncFile = /^(?:(?:epub-)?(?:library|positions|review|book-.+|sessions-\d{4}-\d{2})|reading-imports)\.json$/;
// Old encrypted checkpoints still belong to the reader's optional account-data wipe.
const checkpointFileNamePattern = /^iqra-reading-checkpoint-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.enc$/i;

export class GoogleAppDataDeletion {
  constructor(private readonly request: typeof fetch = (input, init) => fetch(input, init)) {}

  async wipe(token: GoogleToken): Promise<boolean> {
    // Re-list after a batch so a crash cannot skip files due to a stale page cursor.
    let page: string | undefined;
    let deleted = 0;
    do {
      const url = new URL(files);
      url.search = new URLSearchParams({
        spaces: 'appDataFolder', q: 'trashed = false',
        fields: 'nextPageToken,incompleteSearch,files(id,name)', pageSize: '1000',
        ...(page ? { pageToken: page } : {}),
      }).toString();
      const response = await this.call(url, token);
      if (!response.ok) throw new Error('Failed to list Drive app data');
      const data = await response.json<{ nextPageToken?: string; incompleteSearch?: boolean; files?: { id: string; name: string }[] }>();
      if (data.incompleteSearch || !Array.isArray(data.files)) throw new Error('Incomplete Drive app data listing');
      for (const file of data.files) {
        if (typeof file.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(file.id) || typeof file.name !== 'string') {
          throw new Error('Invalid Drive app data entry');
        }
        if (!syncFile.test(file.name) && !checkpointFileNamePattern.test(file.name)) continue;
        if (deleted === maxDeletes) return false;
        const removed = await this.call(new URL(files + '/' + file.id), token, 'DELETE');
        if (!removed.ok && removed.status !== 404) throw new Error('Failed to delete Drive app data');
        deleted++;
      }
      // Deletion can change the results under a page cursor. Restart at the first page.
      if (deleted && data.nextPageToken) return false;
      if (data.nextPageToken && (typeof data.nextPageToken !== 'string' || data.nextPageToken === page)) {
        throw new Error('Invalid Drive app data cursor');
      }
      page = data.nextPageToken;
    } while (page);
    return true;
  }

  private call(url: URL, token: GoogleToken, method = 'GET') {
    return this.request(url, {
      method, headers: { Authorization: 'Bearer ' + token.accessToken },
      redirect: 'manual', signal: AbortSignal.timeout(5_000),
    });
  }
}
