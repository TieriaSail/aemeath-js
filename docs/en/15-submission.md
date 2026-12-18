# Per-call submission tickets

This guide targets the `2.14.0-beta.0` development build. Use a local build until publication. Upgrades require no action. Existing methods such as `info` and `track` still return `void`. Use `getDeliveryStatus()` for overall queue health. For group totals alone, subscribe to `delivery:group` as described below.

## Installation

Install one `SubmissionPlugin` on the logger that already handles uploads when a particular caller needs to observe filtering, admission or delivery. It ships with the SDK, has no extra npm dependency and is disabled by default. Keep the existing privacy, delivery, storage and deduplication settings. Use a separate plugin instance per logger.

```ts
import { initAemeath, SubmissionPlugin, type AemeathInitOptions } from 'aemeath-js';

export function start(options: AemeathInitOptions) {
  const logger = initAemeath(options);
  const submissions = new SubmissionPlugin({ maxPending: 256, timeoutMs: 60_000 });
  logger.use(submissions);
  return submissions;
}

export async function send(submissions: SubmissionPlugin, value: number) {
  const ticket = submissions.submit('track', 'sensor.sample', { context: { value } });
  const initial = ticket.getSnapshot();
  const result = await ticket.done;
  return { initial, result, confirmed: result.stage === 'delivered' };
}
```

Manual loggers use the same `logger.use(submissions)` call. The class is also available from `aemeath-js/plugins/SubmissionPlugin`, the script global `AemeathJs.SubmissionPlugin` and the matching mini program bundle. `submit(level, message, options?)` accepts existing levels and `LogOptions`, including `options.error`. Destroying the logger ends observation. To remove only this plugin, call `logger.uninstall('submission')`.

The script global keeps its original contract. It reads the `beforeSend` option only with the whole-report codec installed. An explicitly registered filter plugin can intercept logs without a codec.

### Filtering and circuit breaking

- A thrown, asynchronous or invalid `beforeSend` result rejects a `submit` call. Changing the registered plugins during processing may remove a redactor, so the SDK stops that submission. An intentional filter still returns `filtered`.
- SafeGuard retains recursion protection, rate accounting and circuit breaking for `submit`. It skips delayed merging and parking to avoid replaying refused inputs. The upload queue still applies its configured deduplication policy. Check request volume for high-frequency samples.
- Ordinary calls keep their existing safeguards. Without the codec, `strict` mode may store blocked ordinary calls locally before `beforeSend` runs. Remove sensitive fields before calling the SDK.

## Interpreting a ticket

Each call gets a local `ticket.id` before hooks run. `logIds` lists the final IDs that passed admission checks. For single entries, `ownerLogId` identifies the physical upload. `ticket.getSnapshot()` reads an immutable snapshot synchronously. `ticket.subscribe(fn)` immediately supplies the latest snapshot, delivers subsequent updates in microtasks and returns an unsubscribe function. `ticket.done` resolves once when `final` is true. Reading or waiting never sends another request.

| State | Meaning |
| --- | --- |
| `pending` | The complete group has yet to be accepted, or the SDK is handing an evicted record to offline storage. Keep the original. |
| `accepted` | Every member reached the reported `stage`. Entries in memory can still be evicted. |
| `merged` | The `custom` policy verified equal content and identified an owner. Its outcome applies to this member. |
| `filtered` | `reason` names the plugin, such as `before-send` or `safe-guard`. A legacy content drop uses `deduplicated` and gives no proof of delivery. |
| `rejected` | Check `reason`, `retryable` and the last known `stage`. Admission may have failed, delivery may have stopped or observation may have ended. |

`none` means no confirmation yet. `memory` means the entire group entered the queue. `persisted` requires confirmed offline storage of all outstanding records in IndexedDB or localStorage. The ordinary upload cache provides no such guarantee. Quotas and expiry still apply. `delivered` means the upload callback acknowledged the complete group according to the transport protocol. If you require server confirmation, return success only after receiving it and retain the original until `delivered`.

- The explicit entry point checks space for all entries upfront, even when sharing might be possible. With uploads paused and 199 of 200 slots occupied, the first of three independent single entries fits and the next two report `queue-overflow`. No slots are reserved. Reentrant callbacks can still trigger eviction or offline handoff. Existing methods retain their priority and eviction rules.
- `retryable: true` identifies a refusal before queue admission. Retry after freeing capacity, finishing other observations or installing the required plugin. This applies to `queue-overflow`, `pending-limit`, `upload-unavailable` and `unavailable`. Avoid blind resubmission after admission, including later `queue-overflow` evictions.
- `group-too-large` exceeds the entire queue. Check payload limits, hooks and split IDs for `payload-sanitize`, `pipeline-failed` or `invalid-identity`. The API accepts one original ID or a complete SDK field split. Preserve IDs in hooks and listeners. Byte splitting after compression uses one logical slot and still requires [`completedGroup`](./14-payload-codec.md).
- A plugin observes up to 256 concurrent calls by default, capped at 4096. The timeout defaults to 60000 ms and is capped at one day. Invalid values use the defaults. The deadline starts on submission and relies on host timers. Timeout and teardown release observations without cancelling requests. `timeout`, `uninstalled` and `upload-uninstalled` leave delivery uncertain. Old tickets do not survive restart. Use the existing offline replay and server idempotency mechanisms.

## Counting logical members

```ts
logger.on('delivery:group', group => {
  if (group.state === 'delivered') {
    recordTotal(group.ownerLogId, group.count, group.mergedCount);
  }
});
```

Supply your own `recordTotal`. This event comes from the [`custom` policy](./13-deduplication.md) and works without the ticket plugin. Subscribe early and keep the latest snapshot per `ownerLogId`. Adding snapshots would overcount. One original and nine shares produce `count = 10` and `mergedCount = 9`. A ticket also reports the totals for its group. An independent submission counts once, including a field split. Conflicting content, separate error evidence, retries and calls after sealing never increase the original group size.

Members can join a request in flight, so read the final successful count at delivery. Offline storage seals membership. Recovery uses the valid stored IDs. Events have no history and synchronous group notifications triggered from a group listener are suppressed. `getDeduplicationStats()` remains cumulative per instance. Request bodies gain no fields. Cross-process accounting needs idempotency by delivery identity at the receiver. Choose `logId` for the relevant levels when every sample must reach the receiver independently.
