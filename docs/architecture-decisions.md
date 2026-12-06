# Architecture decisions

## Shared browser transport and draft mapping

The HTTP client consumes the shared response union and owns a single fetch and envelope parser. Plain and metadata-returning methods project that result; ICS downloads share the transport and error parser. API methods, authentication detection, cookie behavior and response shapes remain stable. Runtime checks cover envelopes, not every endpoint DTO.

Event draft conversion is a pure module used by both create and update. Create omits empty optional text; update sends explicit empty description/location so users can clear prior values. Timezone and all-day interval behavior are unchanged.

Independent review found no new P0/P1 issues. The 24 contract tests, strict typecheck and complete Vite/esbuild build passed. Architecture tests prevent browser fetch bypass and a second envelope definition. Remaining separate concerns: endpoint DTO runtime checks and consistent React session-expiry handling.

## Consistent backup and isolated smoke

Database backup has one entrypoint and explicit source path. It snapshots committed WAL, checks integrity, compresses in a private staging directory and publishes a unique backup. The updater passes its resolved DB path and fails closed without a safe backup entrypoint; it no longer copies a live main DB as a fallback.

Smoke tests own an ephemeral directory, DB and loopback port. Inherited DB paths cannot be deleted and remote targets are rejected before application import. Six safety tests exercise WAL/concurrent writes, restoration, quoted paths, invalid sources and inherited canaries.

Before this release, the sqlite3 CLI branch was also exercised on the deployment host using only a synthetic temporary database: WAL/concurrent writes, quoted paths, restored integrity, historic row and unknown BLOB preservation all passed. This complements local Node SQLite fallback tests.

Production data stays outside code. This release changes no schema, ownership, permissions policy, dependency versions or business time semantics. A code rollback must keep live data in place; restoring a database backup is a separate recovery action because it can discard writes made after that snapshot.

## First-upgrade backup compatibility

Independent review identified a first-upgrade gap: calling an installed older backup script can ignore a custom DB_PATH. The updater now downloads and validates the target package first and invokes its paired backup entrypoint under the update lock. Targets predating the backup/runtime contract are rejected; the explicit rollback procedure remains separate. Both Git and GitHub updater paths use the canonical backup implementation.

Node runtime support is defined once by `deploy/check-node.cjs` and mirrored by package engines (`^22.13.0 || >=24.0.0`). All deployment/backup entrypoints call that checker. Node 22.13 is the first Node 22 release with unflagged node:sqlite; earlier Node 22 releases and Node 23 are outside this product's supported deployment range.

The first release's host used the same actual/default DB path, and a separate explicit-path backup was restored and validated before deployment. After that release all seven database table hashes matched the pre-release snapshot exactly. This evidence does not excuse the generic first-upgrade defect; the follow-up fixes the invariant and adds an old-script/wrong-default-database regression test.
