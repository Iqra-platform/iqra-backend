# E0.2 Backend contracts

- [Issue #3](https://github.com/Iqra-platform/iqra-backend/issues/3), Codex, branch `codex/e0-2-contracts`.
- E0.1 merged at `6f9c547`. E0.2 is in progress.
- Check the Gateway, change sync, control-plane and queue specs against the [master plan](https://github.com/Iqra-platform/Iqra/blob/152481b/docs/plans/backend/epics/E0-foundations.md#e02-contracts-package-openapi-errors-messages-limits-keys).
- Run contract lint, example and fixture validation, mock smoke tests and type generation before review. M0 freezes accepted wire formats.

Local review passed Redocly lint for four APIs, generated TypeScript checks, event and example validation, and Prism smoke tests for reading-change append and pull and admin reader search. Wire details that require M0 review are documented in the contracts README.
