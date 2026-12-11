# Iqra backend contracts

Version 0.1.0 is an implementation draft for M0. The [Gateway API](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/drive-gateway/api.md), [reading-change protocol](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/drive-gateway/reading-changes.md), [control plane](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/control-plane/README.md) and [message catalogue](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/features/control-plane/usage-analytics.md#message-catalogue) are the design inputs.

| File | Callers and scope |
| --- | --- |
| [gateway-public.yaml](openapi/gateway-public.yaml) | Web and Android, OAuth/session routes, reading changes and bootstrap, shard compatibility, book transfer and Calendar |
| [gateway-internal.yaml](openapi/gateway-internal.yaml) | Control plane to Gateway, signed ledger operations and synthetic Dev fixtures |
| [control-plane-internal.yaml](openapi/control-plane-internal.yaml) | Queue consumer to control plane, signed event ingestion |
| [control-plane-admin.yaml](openapi/control-plane-admin.yaml) | Admin console to control plane, Access identity and admin role |
| [messages/](messages/) | Seven versioned JSON Schemas and positive/negative synthetic fixtures in [fixtures/](fixtures/) |
| [errors.ts](errors.ts) and [limits.ts](limits.ts) | Shared HTTP errors and typed defaults, units and bounds |

## Validate and run mocks

From the backend repository root:

```sh
npm ci
npm run lint -w @iqra/contracts
npm test -w @iqra/contracts
npm run generate -w @iqra/contracts
npm run check:generated -w @iqra/contracts
npm run mock -w @iqra/contracts -- --port 4010
npm run mock:admin -w @iqra/contracts -- --port 4011
```

Prism runs on loopback and serves the paths shown at startup. For example, its Gateway path is `/sync/changes`, while the deployed API has a `/v1` base. Use synthetic session values with the mock. The fixture response is suitable for client UI work. Durability, authorization enforcement and pagination behavior are implemented in later epics.

## Wire details proposed at M0

- **Reading sync.** Review the applied-cursor header, pagination envelopes and error semantics. Confirm how device-specific legacy position IDs map into the account-wide resume point and how the initial snapshot handles other annotation types. Annotation payloads carry the existing PDF and EPUB anchor information, including EPUB spine path and text offsets.
- **Limits.** Review suggested ceilings and the new append operation budgets. Confirm decimal byte units for the MB and GB budgets and the treatment of the optional Drive Picker route until G4 is decided.
- **Ingestion.** Review camel-case usage counters, millisecond timestamps, the governor event without a reader identity, and the partially accepted batch response. Event schemas reject unrelated fields. They intentionally exclude reading content.
- **Admin and Calendar.** Review envelopes, pagination, event fields and filters where the design currently identifies only a route and its purpose.
- **Service signatures.** The API documents both HMAC headers and the 300-second window. Confirm canonical path encoding, query handling, replay controls and rotation test vectors before implementing signing.
- **Drive checkpoint and recovery.** This contract describes client-visible behavior. M0 and E3 still need review of retention, the backup manifest, restore compatibility and recovery guarantees.

Regenerate the TypeScript declarations whenever the YAML changes. CI verifies the checked-in versions match. The mocks use dev dependencies and synthetic payloads.
