import { LedgerFailure, type ReadingOperation } from './types';
import { validCounter } from './usage';

type Check = (value: unknown) => boolean;
type Fields = Record<string, Check>;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const encoder = new TextEncoder();
const choice = (...values: unknown[]): Check => value => values.includes(value);
const number = (min: number, max: number): Check =>
  value => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const text = (limit: number, min = 0): Check => value => {
  if (typeof value !== 'string' || value.length < min || value.length > limit * 2) return false;
  if (value.length <= limit && min === 0) return true;
  const size = Array.from(value).length;
  return size >= min && size <= limit;
};
const list = (limit: number, check: Check): Check =>
  value => Array.isArray(value) && value.length <= limit && value.every(check);
const object = (required: Fields, optional: Fields = {}): Check => value => {
  if (!record(value)) return false;
  return Object.entries(required).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]))
    && Object.entries(value).every(([key, field]) => Object.hasOwn(required, key)
      || (Object.hasOwn(optional, key) && optional[key](field)));
};

const page: Check = value => validCounter(value) && value > 0;
const normalized = number(0, 1);
const location = { version: choice(1), path: text(256, 1), offset: validCounter };
const epubLocation = object(location);
const epubAnchor = object({ ...location, end: validCounter, quote: text(32_768), prefix: text(32_768), suffix: text(32_768) });
const point = object({ item: validCounter, offset: validCounter });
const rects = list(200, object({ x: normalized, y: normalized, w: normalized, h: normalized }));
const pdfAnchor = object({ page, start: point, end: point, rects, quote: text(32_768) });
const pdfPosition = object({ format: choice('pdf'), page }, {
  offset: normalized, zoom: value => typeof value === 'number' && Number.isFinite(value) && value > 0,
  view: choice('page', 'reflow'),
});
const epubPosition = object({ format: choice('epub'), location: epubLocation });
const annotation = object({
  type: choice('highlight', 'note'), tags: list(50, text(256, 1)), createdAt: validCounter,
}, {
  page, color: choice('yellow', 'green', 'blue', 'pink'), text: pdfAnchor,
  epub: value => epubLocation(value) || epubAnchor(value),
  body: text(32_768), embeddedPdf: choice(true, false), embeddedRects: rects, importedQuote: text(32_768),
});
const identifier: Check = value => typeof value === 'string' && uuid.test(value);
const fields = {
  opId: identifier, bookId: identifier, recordId: text(256, 1), modifiedAt: validCounter,
  kind: choice('annotation', 'position'),
};
const tombstone = object({ ...fields, deleted: choice(true) });
const operation = object({ ...fields, deleted: choice(false), payload: () => true });

export function validateReadingBatch(
  body: unknown, limits: { maxBatchOps: number; maxBatchBytes: number; latestModifiedAt: number },
): readonly ReadingOperation[] {
  if (!record(body) || !Object.hasOwn(body, 'operations') || Object.keys(body).length !== 1
    || !Array.isArray(body.operations) || !body.operations.length) throw new LedgerFailure({ code: 'bad_request' });
  const operations: unknown[] = body.operations;
  if (operations.length > limits.maxBatchOps) throw new LedgerFailure({ code: 'too_large', maxBytes: limits.maxBatchBytes });
  for (const item of operations) {
    if (!record(item) || (!tombstone(item) && (!operation(item) || !validPayload(item)))
      || !validCounter(item.modifiedAt) || item.modifiedAt > limits.latestModifiedAt
      || (item.kind === 'position' && item.recordId !== item.bookId)) throw new LedgerFailure({ code: 'bad_request' });
  }
  if (encoder.encode(JSON.stringify(body)).byteLength > limits.maxBatchBytes) {
    throw new LedgerFailure({ code: 'too_large', maxBytes: limits.maxBatchBytes });
  }
  return operations as ReadingOperation[];
}

function validPayload(item: Record<string, unknown>): boolean {
  if (item.kind === 'annotation') return annotation(item.payload);
  return pdfPosition(item.payload) || epubPosition(item.payload);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
