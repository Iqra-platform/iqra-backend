# E4.1 Metered book downloads

Issue #36 · Codex · `codex/e4-1-book-download` · Effort 5/10

This branch implements the independent stream path in the [approved download design](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/drive-gateway/book-transfers.md).

- Validate a single Range against the metadata size and preserve private no-store responses.
- Run Governor admission before provider work. Reserve before each operation and settle actual bytes on exit, including cancellation.
- Verify authorization refusal, over-budget requests, restore accounting and large streams with synthetic fixtures.
- Public Worker routing and the reader credential runtime remain separate integration work. No Dev or production changes.

Metadata calls use a Drive-unit reservation without incrementing download counts or consuming the install's restore bytes. The media reservation covers the selected range or the complete file. A full response leaves the original booking in place. Interrupted responses settle the smaller byte count. The Governor receives the provider bytes observed by the Gateway, including any excess bytes in the final upstream chunk.

The local harness verifies 206 and 416, no provider call for a deferred restore, no media call after budget denial, budget settlement at 60% and after truncation, separate restore allowance, and a demand-driven 300 MB synthetic stream using a fixed-size chunk. The provider adapter uses [Google Drive blob download](https://developers.google.com/workspace/drive/api/guides/manage-downloads) and the expected [HTTP Range forms](https://www.rfc-editor.org/rfc/rfc9110.html#name-range-requests).

Gate public integration on the existing reader credential, authorization and CORS work. Live Drive response variants and actual peak memory on Dev remain to be measured. Metadata and media unit estimates are supplied by the caller and must match the selected project's approved quota configuration.

The local request integration test composes the Iqra JWT verifier, SQLite session authorization and the streaming service. It verifies that a wrong install and a revoked session do not reach Drive, and that a cancelled range followed by a resume settles the total bytes once. Its route is scoped to the test harness.
