# SQLite backup and smoke isolation

`npm run test:data-safety` runs offline synthetic-data behavior tests (Node with
`node:sqlite`, Bash and gzip required). Windows defaults to Git Bash; override
`BASH_BIN` if needed. No production connection, credentials or real data is used.

Production and CI require Node.js `^22.13.0 || >=24.0.0`. The fallback backup
implementation uses unflagged `node:sqlite`, available starting with Node 22.13.
Deploy, update and backup entrypoints enforce the same supported-version rule.

## Backup contract

`DB_PATH` is the single database path. If unset or empty, the backwards-compatible
default is `${DATA_DIR:-/var/lib/morrow-calendar}/calendar.db`. Explicit `DB_PATH`
always wins over `DATA_DIR`. Pass it as an environment value, including for cron;
`backup.sh` does not source deployment env files.

The source must already exist as a nonempty file. SQLite opens it read-only, so
a missing path cannot silently become a new empty database. With sqlite3 present,
the script uses the online `.backup` API; otherwise Node's `node:sqlite` uses
parameter-bound `VACUUM INTO`. Both capture a consistent snapshot of committed
data, including WAL, while other connections write. An open transaction not yet
committed is intentionally absent. Source paths are argv values, never JavaScript
source; destination dot commands use a fixed name in a private staging directory.

The staged snapshot must pass `PRAGMA integrity_check`, then gzip completes before
an atomic same-filesystem rename publishes the unique backup. Failure leaves no
published backup. Retention only deletes matching old `calendar-*.db.gz` regular
files immediately inside `BACKUP_DIR`; other files and subdirectories remain.
An open writer can continue committing after the snapshot: a backup is a recovery
point, not proof that subsequent writes have been captured.

The GitHub updater downloads and validates the target package first, then invokes
that package's `deploy/backup.sh`, avoiding the older installed script during a
first upgrade. It passes its detected `DB_PATH` and `BACKUP_DIR` explicitly. Its
existing path selection gives a nonempty `DB_PATH=` from
`ENV_FILE` priority, then invocation `DB_PATH`, then `DATA_DIR/calendar.db`.
A missing database or missing backup entry aborts the normal update; there is no
live-file `cp` fallback. The existing explicit `--no-backup` remains an operator
override and is unsuitable for a zero-data-loss deployment. A code rollback does
not restore the database and does not establish schema compatibility. Database
restore requires its own reviewed procedure and a stopped/quiesced service; never
overwrite an active database with decompressed backup bytes.

For a release, restore the gzip into a separate temporary directory, run SQLite
integrity and application-level row/history checks on that copy, and verify old
and new code compatibility before changing the service. Do not exercise the
restore against the active database.

## Smoke contract

`npm run smoke` always creates a new `mkdtemp` directory outside the repository,
overrides inherited `DB_PATH` before dynamically importing configuration or app
modules, and binds a random port on `127.0.0.1`. Authentication uses fixed test
credentials. Cleanup only removes the directory created by this process, never
the inherited path, its sidecars, or `data/` in a parent directory. Normal error
paths close the database and clean up; forced termination may leave a disposable
temporary directory.

Any presence of `SCHEDULE_API_BASE` (including an empty value) fails before app
imports or requests. Remote mutation mode is removed: these assertions create and
delete users, events and settings and must never target a deployed service.

## Behavior coverage

- Real temporary WAL database, committed WAL-only row, concurrent worker writes,
  restored integrity, stable IDs/timestamps and an unknown extension field.
- Custom DB_PATH wins over an incorrect DATA_DIR, DATA_DIR fallback, spaces and
  apostrophes in source/destination paths, unique backups and bounded retention.
- Missing, empty and corrupt source databases fail without publishing a backup;
  a missing database stays missing.
- Execute the actual updater backup-stage text in an offline harness: detected
  path forwarding, missing entry refusal, missing database refusal.
- Execute full smoke with inherited database and parent-directory canaries;
  confirm byte-for-byte preservation. Reject local and remote API overrides.

Tests select the installed backend exactly as production does. Without sqlite3
they exercise Node VACUUM INTO; with sqlite3 they exercise `.backup`. Run the same
suite in each environment to cover both implementations. No dependency upgrade
or lockfile changes are required.

## Verification record (2026-12-06)

Isolated worktree `refactor/data-safety`, based on `c549703`:

- Node 26.12.1 / bundled SQLite 3.54.0 / Git Bash on Windows.
- `npm.cmd run test:data-safety`: 6 tests passed, including the full local smoke.
- `npm.cmd run typecheck`: passed.
- `bash -n deploy/backup.sh` and `bash -n deploy/update-from-github.sh`: passed.
- `git diff --check`: passed.
- sqlite3 CLI was not installed locally, so the actual backup backend exercised
  here was Node VACUUM INTO. CLI `.backup` runtime coverage remains for an offline
  environment with sqlite3 installed; no production command was run in this work.

Decision: keep the existing deployment sequence and explicit operator options;
replace only unsafe backup behavior and smoke targeting. Do not add migrations,
restore automation, dependencies, service changes or any production connection.
