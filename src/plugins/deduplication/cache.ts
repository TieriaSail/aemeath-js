import type { DeduplicationItem } from './queue';

// The 2.8 cache reader exempts records with a replay source from content
// merging. Persist that information for independent deliveries only, so
// an older reader can drain them without understanding the new policy.
export function cacheIdentity(item: DeduplicationItem) {
  const { deduplication, source } = item;
  if (deduplication === 'logId-v1' && source === undefined) {
    return { deduplication, source: 'upload-cache', cacheSource: true };
  }
  return { deduplication, source };
}

// Only unwrap a source introduced by this writer. A caller can supply the
// same string to requeue(), and that source must survive in public events.
export function restoreIdentity(item: DeduplicationItem & { cacheSource?: boolean }): void {
  if (item.deduplication !== 'logId-v1') delete item.deduplication;
  else if (item.cacheSource === true && item.source === 'upload-cache') delete item.source;
  delete item.cacheSource;
}
