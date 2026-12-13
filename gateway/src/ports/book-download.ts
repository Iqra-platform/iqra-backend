import type { GoogleToken } from '../core/types';

export type BookRange = { start: number; end: number };
export type DriveReadFailure = { status: number; reason?: string };
type BookMetadata = { size: number; mediaType: 'application/pdf' | 'application/epub+zip' };
type BookMedia = { body: ReadableStream<Uint8Array>; status: number; contentRange: string | null; contentEncoding?: string | null };

export interface BookDownloadDrive {
  metadata(token: GoogleToken, fileId: string): Promise<BookMetadata | DriveReadFailure>;
  media(token: GoogleToken, fileId: string, range?: BookRange): Promise<BookMedia | DriveReadFailure>;
}
