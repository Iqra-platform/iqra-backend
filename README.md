# Iqra backend

Server side of Iqra. Nothing is implemented yet: the design is under owner review, and a proof of concept comes first.

| Part | Runs on | Job |
| --- | --- | --- |
| **Drive Gateway** | Cloudflare Workers + one SQLite-backed Durable Object per reader (the reader ledger) | Holds Google tokens on the server, proxies every Drive call, counts and limits each reader's use, blocks abuse. |
| **Control plane** | Spring Boot on Cloud Run + Neon Postgres | Accounts, plans and entitlements, admin console API, audit log, daily usage summaries. Never on the per-request path. |

## Design (single source of truth)

The design lives in the app repository's knowledge base, so every feature and every working session reads the same pages:

- [Knowledge base home](https://github.com/Iqra-platform/Iqra/blob/develop/docs/README.md)
- [Drive Gateway](https://github.com/Iqra-platform/Iqra/blob/develop/docs/features/drive-gateway/README.md)
- [Accounts and sessions](https://github.com/Iqra-platform/Iqra/blob/develop/docs/features/accounts/README.md)
- [Control plane](https://github.com/Iqra-platform/Iqra/blob/develop/docs/features/control-plane/README.md)
- [ADR: Drive Gateway](https://github.com/Iqra-platform/Iqra/blob/develop/docs/system/decisions/adr-drive-gateway.md)
- [Backend guidelines](https://github.com/Iqra-platform/Iqra/blob/develop/docs/system/backend-guidelines.md)
- [Cost model and billing protection](https://github.com/Iqra-platform/Iqra/blob/develop/docs/system/cost-model-and-billing-protection.md)

Change the design there first, then the code here.
