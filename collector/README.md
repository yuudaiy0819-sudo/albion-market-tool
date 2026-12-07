# AODP Asia market feed collector

This service subscribes to the public AODP Asia NATS feed and forwards validated observations to the Cloudflare Worker in bounded HTTPS batches.

## Subjects

- `marketorders.deduped`
- `markethistories.deduped`

The parser follows the upstream AODP structs:
- Market orders: `Id`, `ItemTypeId`, `LocationId`, `QualityLevel`, `EnchantmentLevel`, `UnitPriceSilver`, `Amount`, `AuctionType`, `Expires`.
- Market histories: `AlbionId`, `LocationId`, `QualityLevel`, `Timescale`, `MarketHistories[]` containing `ItemAmount`, `SilverAmount`, `Timestamp`.

## Local validation

Requires Node.js 20+.

```sh
npm install
npm test
```

## Run

Copy `.env.example` to `.env`, set a strong `INGEST_TOKEN` and the Worker URL, then run. For a local Mac run, change `SPOOL_FILE` in `.env` to `./data/queue.jsonl`; keep `/data/queue.jsonl` for a container with a persistent `/data` volume.

```sh
set -a; . ./.env; set +a
npm start
```

For deployment, build the included Dockerfile and configure the same environment variables as secrets/settings in an always-on container host. Keep one collector instance initially.

## Operational limits

- AODP NATS is a live, non-replay feed; messages from before a subscriber connects are not backfilled.
- The collector writes each accepted message to a JSONL disk spool before forwarding it. Successful batches are removed from the spool; failed batches remain for retry/restart. Mount persistent storage at `/data` in the container host.
- If a spool append fails (for example, because the disk is full or unavailable), the collector exits instead of continuing to consume live messages without saving them. The host should restart it after the storage problem is fixed.
- A successful HTTP status alone is not enough to delete queued data: the collector also validates the Worker's `ok`, `received`, `inserted`, and `duplicates` acknowledgement counts. Incomplete or inconsistent acknowledgements are retried.
- NATS deduplication is over a rolling five-minute window. Each accepted observation receives a UUID before it is appended to the durable spool; that same ID is reused for every retry and database insert, so separate observations are not collapsed by a time bucket.
- On startup, legacy spool rows without an event ID are upgraded once and the spool is atomically rewritten before forwarding. Existing valid IDs are preserved; malformed IDs fail startup rather than being silently replaced.
- A market order disappearing from the feed is not proof of a sale; it may expire or be cancelled.
- Market-history points are observations/aggregates, not a complete transaction ledger.
- Unknown location IDs are preserved verbatim. City mapping is a separate, validated step.
- Never put the ingest token in frontend code or commit a real token.
