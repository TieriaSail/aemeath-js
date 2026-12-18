# Choosing and installing a deduplication policy

> [Whole-report compression](./14-payload-codec.md) leaves deduplication independent. Choose `logId` for levels where each same-title report must be delivered separately.

**No action is needed for a drop-in upgrade.** `DeduplicationPlugin` ships with `aemeath-js`.
There is no extra npm dependency. Omit `deduplication` to leave the plugin uninstalled.
SafeGuard and the upload queue retain their existing content merging rules.

Set `deduplication` directly on the options object. The SDK ignores inherited properties and reads the explicit option once.

This guide targets `2.14.0-beta.0`. Check the installed version with `npm ls aemeath-js`.
Versions `1.10.5` and `2.8.1-beta.0` lack this option. Until the target is published, test with
a local build containing the feature. Update the corresponding browser or miniprogram bundle too.

## Choose the smallest scope that covers your events

| Use case | Recommended setting on first initialization |
|---|---|
| Existing project, error monitoring, warnings or general diagnostics | Omit `deduplication` to preserve existing behavior |
| Only `track` carries independent events or report parts | `{ strategy: 'logId', levels: ['track'] }` |
| Reports only use `info` | `{ strategy: 'logId', levels: ['info'] }` |
| Both levels carry independent business data | `{ strategy: 'logId', levels: ['track', 'info'] }` |
| Multiple submissions need just one acknowledgment | `{ strategy: 'custom', levels: ['track'], getKey }` |

The policy covers **every** event at the selected levels on that logger. If `info` also carries
noisy diagnostics, consider a dedicated level or logger for business events.
With `logId`, omitting `levels` selects all levels, including `error` and `warn`. An empty array
selects none. Explicit `{ strategy: 'content' }` registers a plugin and retains the default rules.

## Singleton setup

Add `deduplication` to your first initialization. Keep your existing upload, privacy and persistence
settings. No additional `.use()` call is needed. This function takes your application's upload callback
as part of its options.

```ts
import { initAemeath, type AemeathInitOptions } from 'aemeath-js';

export function initBusinessLogs(options: AemeathInitOptions) {
  return initAemeath({
    ...options,
    deduplication: { strategy: 'logId', levels: ['track'] },
  });
}
```

A policy alone does not start uploads. You can configure it before a later `setUpload` call.
Repeating `initAemeath` leaves an existing uploader's policy unchanged.
The [browser bundle](./0-browser-usage.md) accepts the same option in `AemeathJs.init`.
For [WeChat miniprograms](./7-miniprogram-support.md), keep `platform` and rebuild npm.

## Manual setup

Install the policy on the same logger before the first business event. SafeGuard and Upload read it
independently. This minimal example covers delivery. Keep your existing error capture, redaction and
offline persistence plugins in production.

```ts
import {
  AemeathLogger, PayloadSanitizePlugin, SafeGuardPlugin,
  UploadPlugin, type UploadCallback,
} from 'aemeath-js';
import { DeduplicationPlugin } from 'aemeath-js/plugins/DeduplicationPlugin';

export function createReportLogger(onUpload: UploadCallback) {
  const logger = new AemeathLogger({ enableConsole: false });
  logger.use(new DeduplicationPlugin({ strategy: 'logId', levels: ['track'] }));
  logger.use(new SafeGuardPlugin());
  logger.use(new PayloadSanitizePlugin());
  logger.use(new UploadPlugin({ onUpload }));
  return logger;
}
```

The package root also exports the plugin. If you already construct an uploader, you can instead
set the same policy in `new UploadPlugin({ onUpload, deduplication: { strategy: 'logId', levels: ['track'] } })`. SafeGuard can read it too.
Choose one setup. The standalone plugin takes precedence if both exist. The shorthand does not
register a plugin named `deduplication`. Create separate plugin instances per logger and call
`logger.destroy()` at teardown. See [plugin ordering](./8-plugin-ordering.md).

## Sharing one pending upload

Use `custom` when several calls submit **the same data and one acknowledgment is sufficient**. Choose `logId` for independent measurements even when their values match.

```ts
import type { DeduplicationOptions } from 'aemeath-js';

export const samplePolicy: DeduplicationOptions = {
  strategy: 'custom',
  levels: ['track'],
  getKey(log) {
    const series = log.context?.series;
    return typeof series === 'string' ? series : undefined;
  },
};
```

Pass `samplePolicy` as `deduplication` at initialization or to a manually installed `DeduplicationPlugin`. Receipts require no additional plugin.
Queue `demo/42`, `demo/42`, `demo/43` and a value of `44` with no series. On success, expect **three uploads and four delivered receipts**. See the [runnable example](../../examples/12-deduplication/custom.mjs).

### Which records can share

- Calls must use the same upload installation, policy and delivery scope. Only queued, in-flight, retrying or parked owners qualify. A new call after settlement starts a new delivery. Keys do not merge requests across tabs.
- Equal keys still require equal content. Only top-level `logId`, `requestId` and `timestamp` are ignored. All other fields, including level, message, tags, error and context, must match. Object field order is insignificant. Array order matters. Conflicting records are sent independently.
- `getKey` synchronously receives a detached, read-only view of the final queued data. With whole-report encoding, use fields still visible after encoding. Keep redaction enabled and avoid logging the body. The SDK never separately stores, uploads or reports the returned key. Existing fields in the log follow the usual pipeline.
- Return a nonblank string of up to 256 UTF-8 bytes. Missing or oversized keys, asynchronous results, exceptions and unsafe snapshots all preserve independent delivery. Each group can have 128 calls including its owner. Further calls are sent independently. Unselected levels keep their existing behavior. SDK fragments, error evidence and replay skip the selector.
- Upload cache and offline records retain member IDs. The first offline snapshot closes membership. Recovery uses the saved group without recomputing a key. Drain pending deliveries before downgrading because older versions cannot restore individual receipts.
- After you disable custom deduplication, sealed groups retain their members through offline replay, a subsequent upload cache save and another restart.

### Counting outcomes

`onUpload`, `onDrop`, existing upload events and pending counts still describe physical deliveries. Only the owner's `logId` reaches the transport for a shared group. Deduplicate retries by delivery ID on the server. With [post-compression splitting](./14-payload-codec.md#splitting-after-compression), the owner ID identifies the group. Requests have per-part IDs, and each logical receipt follows the group outcome.

- Listen for `delivery:receipt` to observe the calling `logId`, the uploading `ownerLogId` and `state`. New members start at `queued` and receive subsequent transitions only. Other states are `attempt`, `retry-scheduled`, `parked`, `unparked`, `deferred`, `delivered` and `dropped`. A `deferred` record has another delivery path pending. Wait for a final outcome. A separate `cache-expired` state means the upload cache expired. An offline copy can still be replayed. Without another copy, no further receipt will arrive.
- `deduplication:decision` reports `shared`, `conflict` or `fallback` for joining a group, different content under the same key or an independent fallback. The first ordinary owner emits no decision. Avoid logging diagnostics recursively from these listeners.
- The upload instance exposes cumulative `{ shared, conflicts, fallbacks }` via `getDeduplicationStats()`. Counters are local to that instance. Subscribe early to observe recovery after restart. Listeners receive future events only.
- `delivery:group` reports a snapshot by `ownerLogId` with `count` including the owner and `mergedCount` counting shares. Retries do not increment these totals. See [submission tickets](./15-submission.md) to distinguish admission and filtering for one call.

## Verification and rollback

1. Queue two `logger.track('metric.sample', { context: { series, sequence } })` calls together in a test environment, using the same series and sequence numbers 1 and 2. Content merging can retain just one sample because it ignores `context` and `tags.dedupKey`.
2. Enable the example policy. Check both sequence numbers and distinct `logId` values in the upload callback and server receipts. A pending delivery with the same ID keeps its original slot. Watch request volume, `logger.getDeliveryStatus().totalPending`, and the `deduplicated` and `queue-overflow` reasons in `onDrop(log, info)`. Capacity, filters and circuit breakers still apply.
3. To roll back, remove the option or manual installation at the next normal startup. Preserve pending deliveries. This SDK retains each queued entry's original policy and applies the original rules to unmarked old cache entries. Drain pending work before downgrading to an older SDK.

Prefer disabling the option on the current SDK. The upload cache includes a replay source for independent deliveries so older readers can preserve them. This metadata stays outside the log body. A replay with `2.8.1-beta.0` kept both same-title records. Other versions and custom stores require separate verification. Drain pending work before a downgrade.

The server must deduplicate by tenant or project and `logId`, acknowledging repeats as successful.
Separate application calls usually generate new IDs. For resubmissions, reconcile acknowledgments by
stable report ID, part number and total count. Each attempt gets a new `requestId`.
See [upload and splitting semantics](./4-upload-plugin.md#deduplication-by-delivery-id).
The repository includes a runnable offline comparison in `examples/12-deduplication/`.
