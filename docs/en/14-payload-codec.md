# 14. Whole-report compression with PayloadCodecPlugin

Target version `2.14.0-beta.0`. **Existing installations need no changes.** The codec is off by default. Existing sanitization, field splitting and content merging continue to work. For ordinary telemetry keep the defaults. To disable only size checks, use [clean-only mode](./10-payload-sanitize.md).

## When to enable it

First add `whole-v1` support to the receiver, export tools and diagnostic scripts. Test recovery, request limits, failure receipts and storage quotas with synthetic data. Enable encoding only for reports that must be read as a unit. Compression is reversible. Remove secrets at the source and in `beforeSend`. Keep them out of summaries, tags and search fields.

Set `payloadCodec` directly on the options object. Inherited properties cannot activate encoding. The main and miniprogram entries can configure a fallback created by `getAemeath()`. Once an uploader is installed, repeat initialization ignores new codec and deduplication settings to preserve the active wire format. The standalone browser script uses the first initialization only.

Pass existing upload and privacy hooks at first initialization. Select just the levels carrying independent reports. Use `['track']` if only tracking events need this behavior. For same-title reports configure [logId delivery](./13-deduplication.md) explicitly. The codec leaves deduplication policy alone. New application calls get new IDs. For business retries, keep the same owner and `sampleId` and enforce idempotency on the receiver.

```ts
import { initAemeath, type AemeathInitOptions } from 'aemeath-js';
import { gzipJson } from 'aemeath-js/payload-codec';

export function initReports(options: AemeathInitOptions) {
  const levels = ['track', 'info'] as const;
  return initAemeath({
    ...options,
    deduplication: { strategy: 'logId', levels },
    payloadSanitize: { maxBytes: false },
    payloadCodec: {
      levels, codec: gzipJson({ level: 1 }), split: false,
      keepContextKeys: ['sampleId'],
    },
  });
}
```

The SDK includes the plugin and gzip. No extra npm install is required. Import gzip from `aemeath-js/payload-codec` to keep the compression library out of the root entry. For manual setup install any deduplication and safety plugins first, then `new PayloadSanitizePlugin({ maxBytes: false })`, `new BeforeSendPlugin({ beforeSend })`, `new PayloadCodecPlugin(payloadCodec)` and the uploader. The class is also exported from `aemeath-js/plugins/PayloadCodecPlugin`. The browser global and mini app single-file bundles accept an application-supplied codec object and omit the gzip factory. The browser global uses the above `beforeSend` only with encoding enabled.

## Sending contract

| Setting | Behavior |
| --- | --- |
| Omitted or `false` | New instances keep the existing pipeline. Repeated initialization does not hot-swap an installed codec |
| `levels` | Required nonempty list. The entire `context` of each selected log becomes one JSON body. Other levels stay plain |
| `payloadSanitize` | Omitting the size setting with encoding enabled selects clean-only mode for all levels. Disabling cleaning or supplying a numeric limit blocks delivery |
| `split` | Omit or use `false`. Pass `{ maxBytes, maxParts? }` to split after encoding. The plugin rejects `true`, hook fan-out and double wrapping |
| `keepContextKeys` | Empty by default. Copies redacted top-level scalar fields such as `sampleId` for search. They stay in the body too. Objects, arrays and the reserved `$ap` key are invalid search fields |
| `codec` | Required. `gzipJson()` defaults to level 1. Custom codecs provide a versioned name, synchronous `encode` and a `decode` method as defined in `PayloadCodec` |

Cleaning handles long Data URLs, binary data and cycles. If the depth limit of 12 or the traversal budget of 50,000 prevents inspection of a subtree on a selected level, the SDK rejects that entry before encoding. It emits `payload:codec-error` and one `upload:drop`. A literal placeholder string in user data never triggers this rule. Other levels keep the existing cleaning behavior.

Ordinary `afterLog` hooks and synchronous `beforeSend` see plaintext. Return `null` from `beforeSend` to filter before encoding. Keep later plugins from reintroducing secrets. In single-record mode, after the ordinary hooks the plugin retains the header, sets `payloadMode: 'whole-v1'` and writes `{ v: 1, codec: 'gzip-json@1', rawBytes, data }` to `context.$ap`. The count is the UTF-8 length of the body JSON. The data contains one Base64-encoded gzip member. Listeners, storage and upload see the encoded result. Attempt metadata changes on retry while `logId` and the body stay stable.

With the codec installed, an open SafeGuard circuit discards intercepted calls even in `cautious` and `strict` modes. This prevents storage of unredacted, unencoded input at any level on that logger. Already queued records retain their retry and offline behavior.

With explicit opt-in, configuration conflicts warn and block new logs from reaching downstream consumers. Inspect `getStatus().ready` on `logger.getPluginInstance('payload-codec')`. Throwing hooks, asynchronous redaction, crossing the selected level boundary, changing the log ID or failing to encode will never restore plaintext. Observe `payload:codec-error` for the stage and available ID. Handle terminal outcomes of created logs in `onDrop` or `upload:drop`. Cleaning failures keep the sanitizer's drop notification. Avoid recursively logging these events on the same logger.

## Splitting after compression

Keep `split: false` when a single upload fits. Opt in only after the receiver can store parts, validate the assembly and acknowledge a complete group. The existing plugin includes this option. First update the upload callback to handle both request formats below.

```ts
import { initAemeath, type AemeathInitOptions, type UploadCallback } from 'aemeath-js';
import { gzipJson } from 'aemeath-js/payload-codec';

export function initSamples(options: AemeathInitOptions, upload: UploadCallback) {
  const levels = ['track'] as const;
  return initAemeath({
    ...options, upload,
    deduplication: { strategy: 'logId', levels },
    payloadSanitize: { maxBytes: false },
    payloadCodec: {
      levels, codec: gzipJson(), split: { maxBytes: 48_000, maxParts: 32 },
    },
  });
}
```

`maxBytes` is a positive safe integer limiting the UTF-8 length of the log passed to the callback after `JSON.stringify`. The example uses 48,000 bytes for illustration. The SDK counts the header, search fields, chunk metadata and Base64 data, reserving space for request IDs, retries and replay. Allow extra space for wrappers, encryption, form encoding and HTTP headers added by the application. The reserve may cause splitting before the actual request reaches the limit.

| Callback `payloadMode` | Receiver action | Callback result |
| --- | --- | --- |
| `whole-v1` | Fits in the budget. Use the whole-record reader | `{ success: true }` |
| `chunk-v1` | Store `context.$ap` idempotently by sender, `groupId` and `index` | Return `{ success: true }` after storing each intermediate part. For the last part, wait for group confirmation and return `{ success: true, completedGroup: confirmedId }` |

**Never copy the group ID from an incoming request as proof of acceptance.** The receiver must validate and store the complete group before confirming its group ID. For a temporary failure return `{ success: false, retryReason: 'server' }`. A final success without a matching `completedGroup` causes one `no-retry` drop to prevent false confirmation and repeated submissions. Existing single uploads need no new field.

### Identity, recovery and limits

- Sanitization, redaction and compression run once. When splitting is necessary, listeners, the queue and storage see a single `chunked-v1` record containing the full encoded data and the split plan. Each group attempt calls the uploader sequentially within the existing 30-second timeout. Part IDs append a hyphen and the index to the original ID. Each request has a fresh `requestId`. The original ID is `context.$ap.groupId`.
- Retries and replay after restart begin at the first part with identical cuts. Handle duplicates and lost acknowledgments, and expire incomplete groups. A failed part stops the current attempt. Success, drops, pending counts, persistence and deduplication apply to the group. Choose `logId` for independent same-title events or `custom` if one acknowledgment suffices. Default content merging is unchanged.
- Pausing or replacing the upload callback between parts stops the old sender. The next attempt starts with the first part and preserves the retry budget. A failure or cancellation returned by the callback itself still follows normal retry rules.
- `maxParts` defaults to 32 and cannot exceed 128. The splitter accepts up to 20 MiB of encoded binary. If the header cannot fit, the part count is too high or splitting would nest an existing SDK fragment group, encoding fails before any part or plaintext is sent. HTTP 413 never enables splitting automatically.
- To turn off new writes keep support for pending groups and preserve storage keys. Stored plans still replay in their original format. Drain the queue before downgrading to an older SDK. Offline quotas must accommodate the full encoded record.

### Standalone reassembly and decompression

Collect the `context.$ap` values by group. These functions work without logger initialization or upload plugins.

```ts
import { decodePayloadChunks } from 'aemeath-js/payload-codec';

export async function readSamples(parts: unknown[], signal?: AbortSignal) {
  const result = await decodePayloadChunks(parts, { signal });
  if (result.status === 'incomplete') return { missing: result.missing };
  if (result.status !== 'ok') throw new Error(result.status);
  return { groupId: result.groupId, value: result.value };
}
```

- `splitPayload(envelope, { groupId, maxBytes, maxParts? })` accepts the output of `encodePayload`. Its standalone budget covers each chunk's JSON only. Add space for any outer log header separately. It returns an array and throws on invalid data or an impossible budget. The plugin runs its own planning automatically.
- Each part includes `kind: 'chunk-v1'`, `groupId`, one-based `index`, `total`, `codec`, `rawBytes`, `encodedBytes`, `crc32` and `data`. Non-final parts contain equal numbers of complete Base64 quanta. Only the last can have padding. CRC-32 covers the full encoded binary to detect corruption. Authenticate senders and enforce access controls separately.
- `reassemblePayload(parts, limits?)` accepts out-of-order parts and exact duplicates. Success returns `{ status: 'ok', groupId, envelope }`. An incomplete group returns `incomplete` with missing indices. Empty input has an empty missing list. Mixed groups or different data at the same index return `conflict`. Other outcomes include `corrupt`, `unsupported-version`, `resource-limit` and `aborted`.
- `decodePayloadChunks(parts, options?)` reassembles and calls the whole-record decoder with the same limits and custom codec support. Success returns the group ID and `value`. Failure retains the input `evidence`, which can contain sensitive data. Each call accepts up to 512 entries including duplicates, with an aggregate Base64 length of up to four times the encoded limit expressed in Base64. Bound concurrent groups and retention time at the receiver.

See `examples/13-payload-codec/chunks.mjs` in the repository for a complete in-memory example with synthetic samples.

## Standalone decoding and rollback

Check the outer `payloadMode`. Pass only the whole record's `context.$ap` to this reader. It needs no SDK initialization. Keep existing readers for plaintext, custom encodings and old fragments. The SDK reserves the top-level `payloadMode` and `context.$ap` for this protocol. Route previously encoded data separately according to the application's own format. Preserve the original evidence and stop processing an unknown or corrupt record.

```ts
import { decodePayload } from 'aemeath-js/payload-codec';

export async function readWhole(envelope: unknown, signal?: AbortSignal) {
  const result = await decodePayload(envelope, { signal });
  if (result.status === 'ok') return result.value;
  throw new Error('Cannot decode whole-v1 (' + result.status + ')');
}
```

Use `encodePayload(value, codec?)` to create an envelope locally. [Fixed fixtures](../fixtures/whole-v1.json) include a valid record, a damaged CRC and an unknown version. Decoding checks version, canonical Base64, a single member, CRC32, ISIZE, actual length, strict UTF-8 and JSON. Failures include `evidence` and a status of `unsupported-version`, `unsupported-codec`, `corrupt`, `resource-limit` or `aborted`. Binary input defaults to 20 MiB and expanded output to 16 MiB. Set `maxEncodedBytes` and `maxBytes` for the reader's environment. Supply custom codecs explicitly via `{ codec }`. They must bound their own allocations and honor cancellation. Built-in gzip inflates in cancellable chunks. Base64 processing and JSON parsing remain synchronous.

## Delivery events and rollout

Track each entry by `logId`. A `requestId` identifies one attempt. Retries keep the encoded body. Receivers should handle repeat attempts under a stable identity, including cases where a response was lost.

| Event | What it confirms |
| --- | --- |
| `delivery:queued` | The memory queue admitted the entry. Deduplication or eviction can still follow |
| `delivery:persisted` | Offline storage wrote a copy, subject to quotas and expiry |
| `delivery:delivered` | The upload callback reported success. The receiver defines what it has committed |
| `delivery:dropped` | Delivery ended. Check `reason` for rejection, eviction or deduplication |

Start with a small set of clients. Simulate a network loss and check durable receipts. Keep the same storage keys, disable new encoding, then restart. Verify that stored envelopes keep their original bytes and IDs and that new logs use the previous format. Size offline quotas for the encoded records. A logger call alone cannot confirm admission or delivery.

Encoding runs synchronously too. Measure latency, memory, envelope size and full wrapped requests on target devices. Use `classifyHttpUploadResponse` for HTTP 413 and keep the report marked undelivered in the application. The default HTTP 413 classification remains terminal even with `Retry-After`. If the receiver explicitly identifies a temporary limit, validate the wait with `parseRetryAfter` and return `{ success: false, shouldRetry: true, retryReason: 'server', retryAfterMs }` from your callback. This preserves the server retry budget. Retry, cache restoration and offline replay reuse the original wire format. For rollback disable encoding on the next startup and keep readers until encoded queues drain.
