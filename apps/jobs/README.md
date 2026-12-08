# jobs

Cloudflare Worker for cron discovery and queue consumers (`byte-purge`, `safety-scan`, `bundle-generate`, and the `bundle-generate-dlq` terminal consumer).

Contracts: [`docs/specs/jobs.md`](../../docs/specs/jobs.md).

## Retry and terminal failure

| Queue                 | `max_retries` | DLQ                   | DLQ consumer      | Terminal behavior                                                                       |
| --------------------- | ------------- | --------------------- | ----------------- | --------------------------------------------------------------------------------------- |
| `byte-purge`          | 3 (default)   | `byte-purge-dlq`      | none              | R2 bytes remain; `bytes_purge_enqueued_at` marks enqueue. Operator triage on DLQ depth. |
| `safety-scan`         | 3 (default)   | `safety-scan-dlq`     | none              | Existing warnings unchanged. Operator triage on DLQ depth.                              |
| `bundle-generate`     | 5             | `bundle-generate-dlq` | `jobs` (batch 10) | DLQ runs `bundle.mark_failed` via `runCommand` and logs `final_failure=true`.           |
| `bundle-generate-dlq` | n/a           | n/a                   | `jobs`            | Marks `revisions.bundle_status='failed'`.                                               |

Handlers are idempotent by target identity (`workspace_id` + `actor_id` + `operation` + target row id), not queue message id.

## Cron discovery

| Cron                       | Schedule       | Sweep                                                                                                                                                                                                                                                                                  |
| -------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upload Cleanup             | `*/15 * * * *` | Expire stale upload sessions and enqueue `byte-purge` for orphan prefixes.                                                                                                                                                                                                             |
| Auto Deletion              | `0 * * * *`    | Discovery, expiry via `runCommand`, denylist write, and `byte-purge` enqueue.                                                                                                                                                                                                          |
| Purge Recovery             | `0 * * * *`    | Rediscover deleted/expired artifacts missing `bytes_purge_enqueued_at` and enqueue purge side effects.                                                                                                                                                                                 |
| Retention                  | `0 * * * *`    | When `revision_retention_days` is set, discover stale non-current published revisions, write `rd:{revisionId}` denylist keys, enqueue revision-scoped `byte-purge` prefixes, then mark the revision `retained`. Skips rows when `BYTE_PURGE_QUEUE` or `DENYLIST` bindings are missing. |
| Maintenance GC             | `0 * * * *`    | Deletes aged `idempotency_records`; archives expired `operation_events` to R2 (`audit/` NDJSON) then deletes from Postgres (no `runCommand`).                                                                                                                                          |
| Content Capability Re-sign | `0 * * * *`    | During content-signing overlap with the newest kid active, re-signs R2 `content-capabilities/v1/` manifest tokens that only a retired key verifies (ETag-conditional, 4000 per pass). No-op with one key bound.                                                                        |
| Billing reconcile          | `0 6 * * *`    | Daily Stripe subscription backstop via `@agent-paste/billing` when `BILLING_ENABLED=true` (ADR 0074).                                                                                                                                                                                  |

## Commands

- `pnpm --filter @agent-paste/jobs test`
- `pnpm --filter @agent-paste/jobs typegen` — regenerate `src/worker-configuration.d.ts` after Wrangler binding changes.
- `pnpm --filter @agent-paste/jobs dev`

## Ephemeral safety scanner binding

Ephemeral-tier `safety-scan` messages use `scanner_id=ephemeral_tier` and require:

- Workers AI binding `AI` (configured in `wrangler.jsonc`) for Llama Guard 3 text moderation.

URL Scanner is paused until scale justifies its operating cost. Built-in and Llama Guard
results remain advisory; operators apply Platform Lockdown through the admin surface.
