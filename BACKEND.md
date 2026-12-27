# Backend map

This is the change map for the TypeScript backend. The public-site design lives
in `DESIGN.md`; the authenticated frontend is a separate project under `web/`.

## Processes and entrypoints

- `src/index.ts` starts the Discord gateway and the NestJS/Fastify API in one
  process. It accepts interactions and short HTTP work; it does not process
  recordings.
- `src/worker.ts` starts BullMQ consumers and the resource-change worker. Long
  transcription, mixing, AI and publication work belongs here.
- `src/scripts/` contains explicit maintenance entrypoints. A script is not
  dead merely because the gateway or worker does not import it.
- Redis queues are the durable boundary between gateway and worker. SQLite is
  shared because both processes run on the same host.

## Stable contracts

Refactors must preserve these surfaces unless a separate migration says
otherwise:

- HTTP paths, methods, status codes and OpenAPI DTO shapes;
- Discord command names, aliases, permission gates and reply visibility;
- BullMQ job names and payloads, including retry and checkpoint state;
- the exports of `src/db`, `AiSettingsService`, `IngestionService`, `runAgent`
  and `initDatabase`;
- environment-variable meaning and persisted SQLite columns;
- provider selection, retry counts, token/cost accounting and paid-call
  idempotency.

## Compatibility code

The following is intentionally not classified as dead code:

- schema upgrades and rebuilds needed by existing databases;
- readers for cached legacy AI payloads and deprecated DTO fields;
- storage migration scripts, until an operator has verified and explicitly
  approved removal of the old objects;
- deprecated exports that are still reachable from a public barrel.

## Parity checks

- `npm run build -- --noEmit` checks production TypeScript, including unused
  locals.
- `NODE_ENV=test npm test -- --runInBand` runs against isolated temporary data
  and mocked providers.
- `npm run openapi:check` proves that an HTTP refactor did not change the
  committed API contract.
- `tests/unit/db/schema_baseline.test.ts` protects fresh-schema and upgrade
  invariants; publisher and agent suites protect replay/checkpoint behavior.

Tests and code generation must not use live provider keys. Any paid probe or
operation that changes production data requires explicit approval first.
