# Modernization execution plan

This ledger keeps the refactor reviewable across sessions. Each pass preserves
runtime behaviour and lands independently; lasting architectural rules belong in
`BACKEND.md`, not here.

## Stable contracts

- HTTP routes, status codes and OpenAPI shapes.
- Discord commands, aliases, permission gates and reply visibility.
- BullMQ job names, payloads, retries and checkpoints.
- SQLite schema and persisted compatibility readers.
- The public surfaces of `src/db`, `AiSettingsService`, `IngestionService`,
  `runAgent`, `initDatabase`, and `web/src/api/hooks.ts`.
- Provider selection, secret handling, cost accounting and paid-call idempotency.

No validation in this campaign may call a live AI provider or mutate production
data. Commands that generate tracked files or create/reset test databases require
the maintainer's confirmation immediately before they run.

## Passes

| Pass | State | Parity check |
|---|---|---|
| Remove unreachable internal helpers | Complete | backend build + reference scan |
| Share faction-reference resolution | Complete | publisher ingestion tests |
| Extract validated-event ingestion | Complete | publisher replay/idempotency tests |
| Extract faction ingestion | Complete | faction alignment and substep tests |
| Isolate remote transcription operations | Complete | AI settings, secrets, transport tests |
| Split frontend hooks by domain | Complete | web typecheck + lint |
| Separate transcript parsing and React helpers | Complete | 24 route tests + typecheck |
| Remove retired Discord commands | Complete | generated command reference + command tests |
| Split session and chat hooks behind the existing barrel | Complete | full web suite + build |
| Extract campaign query contracts | Complete | backend typecheck, 21 focused tests, OpenAPI parity |

`Complete` means the structural pass compiles and has both focused and full-suite
validation recorded below.

## Validation log

- Backend TypeScript build: passed after the service extractions and command removal.
- Web TypeScript build: passed after splitting AI/media hooks and transcript parsing.
- Web lint: passed with the same 22 pre-existing warnings.
- Session transcript route: 24 tests passed.
- Reconciliation and command guard checks: 7 suites, 102 tests passed.
- Backend baseline: all 270 suites / 2397 tests accounted for; 266 suites passed
  in the sandbox and the 4 loopback-server suites passed separately outside it
  (125 tests) after their expected `listen EPERM` sandbox failures.
- Web suite: 52 files, 435 tests passed.
- Session/chat-hook follow-up: web typecheck, lint and production build passed
  (the same 22 existing warnings); the full web suite passed 52 files / 435 tests.
- Campaign-query follow-up: backend typecheck passed; query, merge and inventory
  suites passed all 21 tests; the generated OpenAPI document stayed unchanged.
- Current backend regression: all 276 suites / 2436 tests passed serially with
  isolated test data and local-only HTTP listeners.
- No paid provider, remote PC, Discord registration, or production-data call was made.

## Retired session re-reconciliation

`/rereconcile` was already unreachable (`disabledInBot` and excluded from slash
registration) and is intentionally not being ported to the web app. Despite its
name, it did not merely recompute identity matches: it deleted session history,
entities and RAG fragments, then replayed old `analyst_data` without a transaction
or the current finalization checkpoints. Its cleanup had drifted from the current
domain model, queried affected characters after deleting their history, could
remove entities used by later sessions, and left the session in `SYNCING` rather
than restoring `DONE`. Its “zero API cost” promise was also false because summary
routing, Gemini cache cleanup, name reconciliation, validation and RAG sync may
touch configured providers.

The supported correction path is the web entity merge flow for NPCs, artifacts
and factions: explicit record selection, read-only preview and confirmed merge.
A full historical replay would be a separate migration task with a dry run,
snapshot/restore plan, complete domain provenance and reverse-chronological or
campaign-wide parity checks; it must not be exposed as a session button.

## Deferred migrations

CommonJS-to-ESM, Jest replacement, dependency upgrades, removal of legacy storage
or cached-payload readers, generated API type adoption, and public barrel changes
are separate migration tasks. The 978 translation keys without a literal caller
also stay until dynamic-key usage has a proven allowlist.

## Local exclusions

`web/.impeccable/critique/` predates this work and is not part of any pass.
