# Migration review — 2026-11-16

Source review with manual-tool retirement recorded on 2026-11-17. Production
schema and migration execution history were not inspected. Age of a migration
does not prove successful completion.

## Cleanup status — 2026-11-17

The user authorized the planned cleanup after providing a deployment screenshot,
with an explicit requirement not to modify collected research data. The screenshot
reports startup and SQLite hydration (4 lecturers, 41 students, 55 sessions,
272 session states and 6 groups); it does not verify schema, backup recoverability,
deployed revision, Redis hydration completion or data checksums.

Retired only `scripts/sync_session_tokens.ts` and its dedicated
`tests/manual-token-sync.test.ts` from the active repository. Their exact originals
are retained under `D:/Fedu/backup/quatmo-proxy-migrations-2026-11-17`, alongside a
reference copy of sessionStore.ts, this review and a SHA-256/source-revision
manifest. All four archive hashes matched their originals before removal. No
reconciliation script, migration or production operation was executed. No
application source/configuration or research data file is part of this cleanup.
The runtime sync-tokens API and its API tests remain unchanged.

Database cleanup is deferred until an independently verified schema and a
recoverable backup exist. Both legacy key conversions, column initialization,
indexes, hydration and Redis synchronization remain byte-for-byte unchanged.
Do not delete or replace collected logs, manifests, SQLite/WAL files, Redis/S3
records, historical counts or derived research values as a cleanup step.

## Retention decisions

Cleanup validation: the baseline passed 206 tests / 1,763 assertions / 41 files;
after retiring the single dedicated test, 205 tests / 1,758 assertions / 40 files
pass. TypeScript, the structural regression gate and six ENV profiles (12
processes) pass. SHA-256 confirms all 109 snapshotted runtime/config/check files
are byte-identical and all four archived source files still match manifest.json.
Tests use synthetic data in fresh temporary working directories with real Redis
mocked and outbound HTTP blocked; no production data acceptance is claimed.

| Component | Current behavior | Removal conclusion |
| --- | --- | --- |
| Former runTelemetryMigration | Absent from index.ts; telemetryMigration.ts is absent. Memory records prior production execution. | Already retired from startup; production completion is recorded history, not independently verified here. |
| Two composite-key conversions in sessionStore.ts | Check table_info; rebuild student_accounts/student_groups only for old schemas. | Needed once per successfully upgraded database. Retire only after verifying every supported DB and restore path. |
| Twenty ADD COLUMN statements | Attempted at startup; duplicate-column exceptions caught. Required fresh-DB columns including is_deleted/deleted_at, runtime_config and prompt_mode exist only here. | Do not delete wholesale: first make fresh schema complete and verify legacy upgrades. |
| Five CREATE TABLE / six CREATE INDEX IF NOT EXISTS statements | Ensure fresh database structure; existing objects retained. | Keep initialization capability, here or in an explicit initialization command. |
| SQLite-to-Map hydration, roster repair, syncAllDataToRedis | Load persistent data after restart, preserve state-backed roster entries and rebuild Redis cache. | Runtime initialization/consistency behavior; keep. |
| New token_version migration | Introduced by the withdrawn JWT policy. | Removed with JWT rollback. No production DB modified or column dropped. |

A successfully completed schema migration does not need to transform the same
persistent database again. This does not cover a fresh volume, another database,
or an older backup restore. Docker declares /app/logs as a volume; release
operations must actually preserve the intended volume and database.

Before retiring legacy conversion code, take a recoverable backup and inspect
PRAGMA table_info for all five tables and PRAGMA index_list for expected indexes
on each supported database. Confirm both composite keys, all required columns,
and the deployed release. Test fresh initialization and an old-backup upgrade on
copies. No migration ledger currently proves completion in source; startup catches
also mean a started server alone is not sufficient evidence for removal.

Existing legacy rebuilds use separate copy/drop/rename statements without a
transaction and catch/log errors. This is an existing migration risk, not a change
from the refactor; do not force these conversions against production for testing.

The retired manual script previously had two stale imports corrected after user
confirmation, and passed its isolated synthetic regression test. It was never run
on live logs during this work. Its archived broad scan/overwrite behavior remains
unchanged; this was a manual reconciliation tool, not a schema migration. To
restore it, verify archive hashes, compare current interfaces, restore both files
to their recorded original paths and test in isolation first. Restoration does
not authorize running it on research data. Runtime reconciliation remains in
promptLogService.ts and admin endpoints.
