# Working on the Iqra backend

- The design, data model, APIs, flows and edge cases live in the Iqra app repository's knowledge base: start at `docs/README.md` in [Iqra-platform/Iqra](https://github.com/Iqra-platform/Iqra). Read the relevant feature pages before changing code here, and update them in the same piece of work when behaviour changes.
- The working agreements in the app repository's `AGENTS.md` apply here too: branches from `develop`, PRs to `develop`, owner approval before provisioning, before backend or database decisions, and before any change to Cloudflare or Google Cloud.
- Never commit secrets, tokens, keys or real readers' data. Secrets live in Worker secrets, Cloud Run secrets and GitHub environment secrets.
- No implementation before the owner approves the design and the proof-of-concept plan.
