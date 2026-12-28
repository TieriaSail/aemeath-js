# Offline Persistence

> v2.6.0+ · **Persistence is enabled by default** with `upload` · Cross-tab coordination is opt-in

> ⚠️ Persisted records are plaintext JSON and default to a seven-day TTL. Redact with
> `beforeSend` first and confirm this is compatible with your compliance requirements.
> Applications that must not persist logs locally should set `offlinePersistence: false`.

> ⚠️ **The backend must deduplicate on `(projectId/tenantId, logId)`.** Offline recovery
> is at-least-once. If the server commits a record but its response is lost, the client can
> only send the same `logId` again. Treat duplicates as success; never deduplicate with the
> per-attempt `requestId`.

---

## 🚀 Quick start

```typescript
import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

initAemeath({
  upload: async (log) => {
    const res = await fetch('/api/logs', {
      method: 'POST',
      body: JSON.stringify(log),
    });
    return classifyHttpUploadResponse(
      res.status,
      res.headers.get('Retry-After'),
    );
  },
});
```

## Upgrading to 2.15 and recovering across days

**Existing applications pick up the new defaults on upgrade.** With `upload` configured at a standard entry point, omitting `offlinePersistence`, passing `true` or specifying storage options alone selects `before-send`. A manually installed `OfflinePersistencePlugin` has the same default. Explicit strategies and retention settings still apply.

| Situation | Recovery source | Default lifetime |
| --- | --- | --- |
| A request has started and acknowledgment is pending | Committed offline record, preferably IndexedDB in browsers | `offlinePersistence.ttl` is 7 days from `storedAt` |
| The page closes immediately, before commit or while storage is unavailable | A successfully written emergency queue snapshot | `cache.ttl` is 48 hours (`172800000` ms) from `cachedAt` |

Each copy expires independently when its age reaches its limit. Under the default policy, resetting or destroying the logger does not create a new emergency snapshot for fully committed records. The snapshot still covers outstanding writes, unsaved retry deadlines and uncommitted split progress. A snapshot written tonight can cover a restart tomorrow night. After three days recovery requires a valid offline record. The current policy also applies to surviving snapshots from older versions. Records older than the previous one-hour limit may replay. Older entries without `cachedAt` use the enqueue time.

### Keeping the previous behavior or disabling local storage

Set both options at first initialization to restore the old send timing and one-hour cache window. With `on-failure` alone, online sends proceed immediately and pauses, scheduled retries and parking can still trigger offline writes. The emergency cache still defaults to 48 hours.

```typescript
initAemeath({
  upload,
  offlinePersistence: { strategy: 'on-failure' },
  cache: { ttl: 60 * 60 * 1000 },
});
```

`cache.enabled: false` disables only the emergency snapshot. To prevent local retention, pass `offlinePersistence: false` at first initialization. This disables both stores and requests removal of existing copies even before you supply `upload`. Binding a transport later with `setUpload()` or another initialization preserves the opt-out. In the IIFE build, calling `init({ offlinePersistence: false })` again disables persistence. Call `destroy()` before initializing again to re-enable it.

Cleanup targets known storage locations. On cold start, supply the original `cache.key` for a custom snapshot. For a custom offline store, opt out on the original instance. The SDK skips locations held by other active instances in the same SDK module and does not scan for unknown keys or databases. Reopening immediately waits for pending offline cleanup on the same resources. Unavailable storage or failed deletion can leave old copies behind.

Opting out keeps pending logs in memory. Before switching accounts or tenants, drain or clear old data and isolate `cache.key`, `offlinePersistence.dbName` and `offlinePersistence.key` to avoid sending older records to a new destination.

### Timing and recovery limits

- Logging calls return immediately. With `before-send`, the SDK asynchronously stores filtered, sanitized and optionally encoded queue entries. Transport and `flush()` wait for the write. Normally `delivery:persisted` precedes `delivery:attempt`. For manual single-page setups, install Offline before Upload so startup replay can wait for storage. Upload alone provides only the emergency cache.
- The upload cache, when enabled, keeps an emergency copy until commit. Offline then handles recovery. If both copies survive a restart, replay uses the same `logId` and honors server retry deadlines. IndexedDB commits split groups together. Single-context recovery retains acknowledged parts as proof until the group completes. KV attempts rollback on failure and cannot provide cross-key transactions.
- During a split upload, the emergency cache keeps the acknowledged coordinates, log IDs and capture times with the remaining parts, without copying acknowledged payloads. Recovery validates the entire group and sends only unconfirmed parts. In single-context mode, a failed confirmation write triggers `delivery:persistence-unavailable` with reason `split-confirmation-failed`. The SDK retries the local write with backoff. If neither store can preserve progress before process termination, duplicate delivery remains possible.
- Each pre-send storage wait is bounded at three seconds. On timeout or unavailable storage the SDK reports `delivery:persistence-unavailable` and continues best-effort delivery. Only rely on an offline copy after confirmation. Termination before the first write, cleared storage, expiry or eviction can prevent recovery. Expiry of the upload cache only affects that copy.
- Online traffic now incurs local writes and extra latency before the first attempt. Storage uses plaintext JSON by default. Redact sensitive fields before storage. The browser IIFE entry applies `beforeSend` only when `payloadCodec` is installed. Otherwise redact data before calling the logger. IndexedDB defaults to 500 records or 2,000,000 bytes, KV to 100 records or 512,000 bytes, whichever limit comes first. At 50,000 bytes per record, the IndexedDB budget holds roughly 40 records.

### Cross-tab setup

Install the independent plugin only when a browser application really runs in several tabs:

```typescript
import {
  AemeathLogger,
  OfflinePersistencePlugin,
  UploadPlugin,
} from 'aemeath-js';
import { CrossTabDeliveryPlugin } from 'aemeath-js/plugins/CrossTabDeliveryPlugin';

const logger = new AemeathLogger();
// Preinstall coordination before Upload and Offline can restore cached work.
logger.use(new CrossTabDeliveryPlugin());
logger.use(new UploadPlugin({ onUpload: upload }));
logger.use(new OfflinePersistencePlugin());
```

Install coordination first, followed by Upload and Offline. The coordinator claims committed records. Adding the coordinator after `initAemeath({ upload })` may be too late because startup recovery can already be underway.

Without it, OfflinePersistence keeps its original single-context replay path: it does not elect a
leader, open BroadcastChannel, or probe Web Locks. IndexedDB also stays on the 2.5.2 v1 `records`
store and the KV backend does not write a namespace binding. The plugin is absent from both the root
entry and the miniapp entry, so miniapps do not need an opt-out flag.

When enabled, the plugin uses a separate `${dbName}-aemeath-delivery-v2` database and never upgrades
the default v1 database. A mixed 2.5 rollout or rollback can therefore still open v1, but this is
**format compatibility**, not an automatic transfer of pending v2 records back into v1. Before
removing the plugin, stop producing new logs, wait until `offline.getStatus()` reports
`pending / buffered / replaying` all at `0` and `crossTab.getStatus().leased === 0`, then deploy the
configuration change. For an emergency rollback, keep the v2 database intact and re-enable the plugin
to drain it later. On the first upgrade, unbound v1 bodies are migrated only
when `namespace` retains the canonical `dbName:key` identity. A custom namespace cannot prove which
project owns an unbound legacy body, so the SDK skips reading and migrating it. If a custom namespace
is ultimately required, first migrate and drain with the default identity, verify that pending delivery
is zero, then change both `dbName` and namespace; an already bound database cannot be rebound.

---

## 🤔 How is this different from `cache`?

`UploadPlugin`'s built-in `cache` is a **queue mirror**. It only covers page reloads:

| Scenario                                 | `cache` (built-in)             | `offlinePersistence`              |
| ---------------------------------------- | ------------------------------ | --------------------------------- |
| Page refresh / close and reopen          | ✅                             | ✅                                |
| Offline for a few minutes, then back     | ⚠️ Covers the paused queue     | ✅ Replays automatically          |
| Close the browser offline, open tomorrow | ✅ If written less than 48 hours ago          | ✅ 7 days by default              |
| Recoverable failure exhausts hot retries | ✅ Mirrors `parked` state      | ✅ Keeps durable copy             |
| Storage medium                           | localStorage (~5MB per origin) | IndexedDB (2MB budget by default) |

In one line: `cache` protects the **queue**, `offlinePersistence` protects the **logs**.
They remain separate internally, but the standard-entry master switch
`offlinePersistence: false` disables both. A manually constructed `UploadPlugin` still controls
its own mirror through `cache.enabled`.

---

## 🔧 How it works

OfflinePersistence uses a single-context state machine by default. Installing
CrossTabDeliveryPlugin upgrades recovery ownership to the cross-tab lease state machine:

```
        Before transport (default) ─────────► persist, send after commit or fall back on error or timeout
        Network drops
          │
          ├── UploadPlugin pauses the queue
          │      └─ upload:paused ──────────► snapshot persisted
          │
          └── logs produced while paused
                 └─ upload:enqueued{paused} ► persisted
          │
        Recoverable failure exhausts hot retries
          └── upload:parked ────────────────► parked deadline persisted
        (safety net) overflow / legacy drop ► persisted
          │
        Network returns
          │
          ├── UploadPlugin sends what is still in memory
          │      └─ upload:success ─────────► persisted copy deleted
          │
          └── online / upload:resumed ────────► single-context replay
              (with explicit CrossTabDeliveryPlugin)
              BroadcastChannel (wake only) ──► IDB election + group claim + fenced receipt
```

**Clean up by acknowledgement.** Keep the durable copy when a request is queued or starts sending. A successful response clears only the matching record. A lost response can lead to another send with the same ID.

**Explicit rejections are deleted too.** When the server answers `shouldRetry: false`
or `retryReason: 'payload'`, replaying the log can only earn another rejection. The
persisted copy is removed right away, so it neither occupies quota nor gets dug up
and re-sent the next time the app comes online.

**Replay goes through `requeue()`, not `logger.log()`.** Replayed logs enter the
upload queue directly: no second pass through `beforeSend`, no `logger.on('log')`
listeners firing again, no other plugin reprocessing them. Your analytics won't
suddenly gain a batch of events because someone's WiFi came back.

**Once explicitly enabled, one coordinator owns recovery across tabs.** IndexedDB leader leases, monotonic epochs,
per-record leases, and random fencing tokens decide ownership. BroadcastChannel is only a
low-latency wake hint and Web Locks only reduces election contention; neither is a correctness
authority. Outcomes from an expired token are ignored, while a real success may still delete by
stable `logId`.

**Cross-tab recovery transfers the upload cache before deletion.** On startup, the Upload queue mirror no longer races
OfflineStore. Recovered cache items are frozen and imported first; the old cache is removed only
after every item commits or reaches an explicit terminal outcome. Another crash during transfer
still has the original cache to recover from.

**Parking does not spend the persisted lifecycle.** Under the default upload policy,
recoverable failures that exhaust hot retries are held by `UploadPlugin` in `parked`, while
the durable copy remains untouched. It is deleted only after the cooling/`Retry-After`
deadline (or an explicit `flush()`) leads to success; an `online` hint does not override
that deadline. `maxReplayAttempts` remains as a legacy
compatibility guard; parked transitions do not increment it.

**Split identity is structural.** Only `tags.splitId` accompanied by `splitIndex` or
`splitTotal` receives atomic group handling. A bare `splitId` remains a normal business tag,
so independent logs are never deferred, evicted, or deleted as accidental siblings. Legacy KV
records written with the old interpretation are normalized once during hydration.

---

## 🕐 Timing metadata on replayed logs

Delivery entries carry three different identities; the backend must not mix them:

```jsonc
{
  "logId": "stable-across-retries", // stable lifecycle id; backend idempotency key
  "requestId": "this-request-only", // changes for every real network call
  "deliveryAttempt": 3, // increments per call; durable when claimed by the opt-in plugin
  "timestamp": 1717000000000, // capture time — never modified
  "tags": {
    "offlineReplay": true, // this entry was replayed
    "uploadedAt": 1717003600000, // actual send time (present on all logs)
  },
}
```

Keeping `timestamp` at capture time is deliberate — rewriting it would move the
error to a point on the timeline where the user wasn't even active. For the delay,
compute `uploadedAt - timestamp`.

---

## ⚙️ Configuration

```typescript
initAemeath({
  upload,
  offlinePersistence: {
    storage: 'auto', // 'auto' | 'indexeddb' | 'localstorage'
    ttl: 7 * 24 * 3600 * 1000, // lifetime of a persisted copy
    maxEntries: 500, // max records retained
    maxTotalBytes: 2_000_000, // max bytes retained
    replayBatchSize: 10, // entries per replay round
    maxReplayAttempts: 3, // legacy replay guard; parked does not count
    replayTimeoutMs: 60000, // reconciliation timeout
    dbName: 'aemeath-offline', // IndexedDB database name
    key: '__aemeath_offline__', // localStorage key prefix
    debug: false,
  },
});
```

| Option              | Type                                      | Default                 | Description                                                                  |
| ------------------- | ----------------------------------------- | ----------------------- | ---------------------------------------------------------------------------- |
| `strategy` | `'on-failure' \| 'before-send'` | `'before-send'` | When to persist queue entries |
| `storage`           | `'auto' \| 'indexeddb' \| 'localstorage'` | `'auto'`                | Preference; still falls back if unavailable                                  |
| `ttl`               | `number`                                  | 7 days                  | Measured from the moment it was persisted                                    |
| `maxEntries`        | `number`                                  | IDB 500 / KV 100        | Durable record limit and basis for the bounded transient write-intent buffer |
| `maxTotalBytes`     | `number`                                  | IDB 2MB / KV 512KB      | Durable byte limit and basis for the bounded transient write-intent buffer   |
| `replayBatchSize`   | `number`                                  | `10`                    | Prevents a thundering herd on recovery                                       |
| `maxReplayAttempts` | `number`                                  | `3`                     | Legacy replay guard; parked does not count                                   |
| `replayTimeoutMs`   | `number`                                  | `60000`                 | Requeue window when neither success nor failure arrives                      |
| `dbName`            | `string`                                  | `'aemeath-offline'`     | IndexedDB database name                                                      |
| `key`               | `string`                                  | `'__aemeath_offline__'` | Key prefix for the KV backend                                                |
| `debug`             | `boolean`                                 | `false`                 | Emit internal debug logs                                                     |

Manual installation (when not using `initAemeath`):

```typescript
import {
  AemeathLogger,
  UploadPlugin,
  OfflinePersistencePlugin,
} from 'aemeath-js';
import { CrossTabDeliveryPlugin } from 'aemeath-js/plugins/CrossTabDeliveryPlugin';

const logger = new AemeathLogger();
// The optional coordinator must be first so it can claim restored Upload cache.
const crossTab = new CrossTabDeliveryPlugin({
  namespace: 'project-a', // optional; defaults to Offline dbName + key
  debug: false,
});
const offline = new OfflinePersistencePlugin();
logger.use(crossTab);
logger.use(new UploadPlugin({ onUpload }));
logger.use(offline); // must come after UploadPlugin
```

`namespace` and coordinator diagnostics belong to the optional plugin, not to
`OfflinePersistencePluginOptions`:

| CrossTab option | Type      | Default      | Description                                                                        |
| --------------- | --------- | ------------ | ---------------------------------------------------------------------------------- |
| `namespace`     | `string`  | `dbName:key` | v2 delivery isolation domain; drain legacy v1 data with the default identity first |
| `debug`         | `boolean` | `false`      | Emit coordinator diagnostics                                                       |

---

## 💾 Backends and fallback

```
IndexedDB ──unavailable──► localStorage ──unavailable──► noop (no persistence, warns once)
```

**Why the cross-tab plugin accepts IndexedDB only**: beyond capacity and asynchronous access, it can
atomically verify a leader epoch, claim a complete capacity unit, and write fencing tokens in one
transaction. localStorage cannot offer that guarantee, so CrossTabDeliveryPlugin does not pretend
to coordinate on a best-effort basis. If persistence falls back to KV, it reports `unsupported` and
OfflinePersistence resumes single-context replay.

> **The backend must enforce idempotency by `logId`.** Leases and fencing remove normal same-version
> tab races, but they cannot turn “the server accepted the request and the browser crashed before
> committing the success proof” into distributed exactly-once delivery. Mixed 2.5/2.6 rollouts and
> emergency rollback can also issue duplicates. `deliveryAttempt` observes an attempt generation; it
> does not replace a unique `logId` constraint.

After the cross-tab plugin is explicitly installed, one IndexedDB `dbName` or KV `key` can bind to
only one `namespace`. Projects and tenants should
still use distinct `dbName` and `key` values. If physical storage is accidentally shared, the SDK
rejects the conflicting binding or safely degrades before reading any log body; isolating only the
leader is never treated as sufficient. `clear()` removes delivery data but retains this identity.

SDK split groups are committed to the coordinated database in one transaction, so another tab can
never observe a normal “first chunk written, remaining chunks pending” state. `replayBatchSize` is a
soft throughput target: one complete group larger than the target is still claimed as a unit instead
of starving forever. TTL cleanup rechecks active leases in the storage transaction, and uninstalling
coordination does not release a receipt with a real request in flight; successors wait for its outcome
or lease expiry.

If a previous launch fell back to localStorage while IndexedDB was temporarily unavailable,
the next healthy launch migrates those KV records into IndexedDB commit-first and deletes each
KV copy only after the IDB transaction commits. Hydration and replay start after reconciliation;
an integrity or migration failure enters a delete-only degraded state instead of treating a
partially known store as empty.

Real cases that hit the fallback: IndexedDB `open()` hangs in Safari private mode
(we time out after 3 seconds), some WebViews disable IndexedDB entirely, and an
explicit `storage: 'localstorage'`.

If neither is usable (for example, `localStorage.setItem` silently failing in
certain privacy modes), the plugin degrades to `noop`, warns once, and emits
`upload:offline-unavailable`. **Uploading itself is unaffected** — you only lose
offline replay.

> Availability is determined by a full round trip — write a sentinel, read it back,
> verify, clean up — because some hosts swallow quota errors in `setItem`, making
> "did it throw?" an unreliable test.

---

## ⚠️ Quota and drops

Quota is a real ceiling, so the policy here is **evict explicitly, report explicitly**,
never silently:

1. Check the entry and byte budget before writing; evict the oldest if over
2. On an explicit quota error, evict another 20% and retry once
3. If the quota retry still fails, fire `onDrop` with reason `storage-quota`
4. For a non-quota storage rejection, keep healthy entries and report `storage-rejected`

Eviction is by persist time rather than priority: offline logs usually share the
same priority, so chronological order is the only stable, predictable criterion.

### Persistence budget vs upload queue

These options cap committed offline records and also derive a bounded in-memory budget for
uncommitted write intents while storage is temporarily failing. They do not cap the separate
`UploadPlugin` queue:

| Scenario                                     | Who decides                     | Outcome                                                                                          |
| -------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------ |
| Same tab: offline → online (page stays open) | Memory queue                    | Entries evicted from disk **may still upload from memory**                                       |
| After close / reload (only disk left)        | `maxEntries` / `maxTotalBytes`  | Eviction sticks; oldest entries are not replayed                                                 |
| Transient storage failure                    | Persistence write-intent buffer | Writes retry with exponential backoff; overflow is reported, never allowed to grow without bound |

This split is intentional: a brief outage with the tab still open should not
throw away in-memory logs just because the disk budget filled up. Disk quota
protects “how much can we recover after the page dies.”

To limit **same-tab** backlog, set `queue.maxSize` on the upload queue (that is
what bounds memory). Disk eviction already fires `onDrop` with
`reason: 'storage-quota'` — observable, but it does **not** also remove the
entry from the memory queue.

```typescript
initAemeath({
  upload,
  // Offline persistence is already enabled by upload; configure only when tuning it.
  onDrop: (log, info) => {
    if (info.reason === 'storage-quota') {
      // storage full, this one didn't make it onto disk
    }
    if (info.reason === 'storage-rejected') {
      // this entry was not accepted by storage; capacity was not the cause
    }
  },
});
```

---

## 🔭 Inspecting state

```typescript
const plugin = getAemeath().getPluginInstance('offline-persistence');

plugin.getStatus();
// {
//   backend: 'indexeddb',  // or 'localstorage' / 'noop' / 'initializing'
//   pending: 42,           // awaiting replay
//   buffered: 2,           // writes/metadata updates not committed yet
//   bytes: 128374,         // estimated footprint
//   replaying: 3,          // currently in flight
//   quotaDrops: 0,         // dropped due to quota
//   giveUps: 0,            // legacy replay failures that were abandoned
//   replayed: 137,         // successfully replayed
//   items: [{ logId, capturedAt, state: 'persisted' | 'replaying' | 'buffering' }],
// }

await plugin.clear(); // wipe persisted copies and uncommitted write/delete intents
```

With the default `before-send` policy, a successful `clear()` keeps existing queued and in-flight records in memory only. Sending or destroying the instance will not write them back to local storage. You can call it during initialization. The instance pauses replay from the offline store while clearing it. Logs added during cleanup follow the configured policy. Clearing storage cannot cancel a request already sent.

Wait for `await plugin.clear()` before switching accounts or destroying the instance. The default policy verifies removal or replacement of this instance’s emergency snapshot. Cleanup skips a key claimed by another instance, even after that instance exits. Cleanup attempts to read and delete existing KV records even if a full store failed the startup write probe. The promise rejects if deletion cannot be verified or if the uploader changes during cleanup. Some copies may already have been removed because the stores cannot be cleared atomically. Resolve the cause before retrying. A retry includes records pending at the time of the new call.

Do not add the Upload and persistence counts when you need the global picture: the same
`logId` normally exists in memory and on disk. Use the unified query, which deduplicates by
`logId`:

```typescript
const status = getAemeath().getDeliveryStatus();
// { totalPending, queued, inFlight, parked, persisted, buffered, persistedOnly, replaying, ... }
```

Subscribe with `logger.on('delivery:status', listener)` for unified snapshots;
`delivery:persisted` reports a successful durable write. The existing
`plugin.getStatus()` remains the storage-specific diagnostic API.

Coordination status belongs to the independent plugin and does not expand the unified status shape:

```typescript
const crossTab = getAemeath().getPluginInstance('cross-tab-delivery');
crossTab.getStatus();
// { state: 'active', mode: 'strong', role: 'leader', leaderEpoch, leased, ... }
```

The plugin also emits `cross-tab-delivery:status`, `cross-tab-delivery:leader-changed`,
`cross-tab-delivery:lease-recovered`, and `cross-tab-delivery:degraded`.

---

### Batches and cleanup with custom storage

Suppose the first of two parts was acknowledged in IndexedDB before you enable cross-tab delivery. After validating the group, the SDK transfers the stored receipt into coordinated progress. Only the second part needs a queue slot, even if you reduced the queue to one slot. Keep the same `dbName`, `key` and default namespace during migration. Missing durable receipts can still cause retries with the same ID. Keep server-side processing idempotent.

Custom synchronous storage should throw an explicit error on failure. The built-in browser and miniapp adapters turn `throw undefined` into an error available once via `consumeLastError()`, preserving the storage methods’ return behavior.

When using `aemeath-js/plugins/offline/OfflineStore` directly, repeated `logId` values in one batch produce a single index entry. The last record supplies both the body and metadata. KV reads collapse existing duplicate entries in memory. The next successful index update persists the result. Assign different IDs to distinct logs.

A failed clear rejects even when a custom adapter throws `undefined`. Use `try/catch` to determine whether the operation completed. When a read throws and a second read returns no value, the store preserves the original failure to avoid overwriting an uncertain queue.

## 🚧 Known limitations

**With CrossTabDeliveryPlugin explicitly installed, 2.6 coordinates IndexedDB replay across tabs,
but delivery remains at-least-once.** Leader
leases and record fencing prevent normal concurrent recovery. If the server commits and its
response is lost, no client can prove that the request failed, so the same `logId` may still be
sent again. localStorage/KV does not participate in cross-tab coordination; fallback resumes the
single-context replay path. The backend must
deduplicate by `logId` and treat duplicates as success.

**Commit-aware, but still best effort at process shutdown.** An IndexedDB operation is reported
successful only after its transaction completes; a request-level success is not enough. The SDK
still cannot finish work that the browser terminates before commit, and the KV fallback cannot make
its separate record/index keys one native transaction. Failed operations remain observable and are
not reported as durable.

**Give each instance its own `dbName` and `key` when a page runs several.** `dbName`
identifies IndexedDB while `key` identifies the KV fallback. If two instances share either
resource, logs one project buffered offline can get
replayed automatically to the other project's endpoint — and because replay happens on its own,
this kind of cross-wiring is especially hard to trace. When the SDK detects the collision it
**deactivates the second instance** (`getStatus().backend` returns `'noop'`) and warns on the
console. To persist on both across either backend, name both resources apart:

```ts
new OfflinePersistencePlugin({ dbName: 'host-offline', key: 'host-offline' });
new OfflinePersistencePlugin({
  dbName: 'widget-offline',
  key: 'widget-offline',
});
```

`UploadPlugin.cache.key` has the same requirement; see
[Upload plugin](./4-upload-plugin.md).

**No encryption.** Records are stored as plain JSON with a seven-day default TTL. If your logs carry sensitive
data, redact in [`beforeSend`](./9-before-send.md) — it runs before anything is persisted.

**Requires `logId` idempotency.** Replays reuse the original `logId` (`requestId` changes
every attempt). Enforce uniqueness on `(projectId/tenantId, logId)` and treat duplicates
as success.

---

## 🔗 Related

- [UploadPlugin](./4-upload-plugin.md) — queueing, retries, drops and events
- [Payload sanitize](./10-payload-sanitize.md) — keeps entries small enough to persist
- [`beforeSend` hook](./9-before-send.md) — redact before anything hits disk
