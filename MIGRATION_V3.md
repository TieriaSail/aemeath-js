# Aemeath 2.x to 3.x

This is a local candidate rehearsal. Keep the existing root entry, options, plugins and transport. Change the installed package first. Load `aemeath-js/observation` only in builds with that export. A 2.x build cannot resolve it.

## Upgrade and rollback

1. Record the package, lockfile, queue key, storage backend, delivery scope and retry policy. Use isolated storage and synthetic events.
2. Start with new collection disabled. Compare startup, callbacks, outstanding records and confirmations across restarts. Correlate retries by `logId`. The per-attempt `requestId` can change.
3. Add an optional `ObservationSession` and start a view before creating a feedback index. Attach only after both sides grant access. Keep existing instrumentation under its original owner. See the [standalone example](examples/observation.mjs).
4. Stop rollout on startup failures, duplicate delivery, stalled queues or unauthorized reads. Detach optional correlation, dispose on withdrawal and restore the known-good build and lockfile. Preserve storage. Never share a tenant key across unrelated destinations or run two senders against it concurrently. Check original IDs across two restarts.

## Reproduce in the source checkout

```sh
npm run verify
node scripts/verify-upgrade.mjs /path/to/2.14.0-beta.1.tgz /path/to/2.15.0-beta.0.tgz
```

Use trusted npm archives matching the pinned SHA-256 values. Each version writes two logs offline. Its counterpart must deliver the same IDs and messages as offline replays, then leave no pending records. Switching back must send nothing. A separate `UploadPlugin` reload queue must deliver once across two restarts.

Node 16 checks memory-backed key-value storage and the reload queue. Node 20 and 22 also exercise fake-indexeddb. Isolated CI uses both old packages and the same candidate in Chromium, Firefox and WebKit, with fresh pages for offline writes, recovery and rollback on native IndexedDB. Check cross-tab ownership, Worker recovery and abrupt shutdown separately.
