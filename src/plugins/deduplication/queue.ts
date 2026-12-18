import type { LogEntry } from '../../types';
import { errorIdentity } from '../../utils/errorIdentity';
import { getSdkSplitId } from '../../utils/splitIdentity';

export interface DeduplicationItem {
  log: LogEntry;
  source?: string;
  /** Absent on legacy content entries, including caches created before this option. */
  deduplication?: 'logId-v1';
}

function exemptFromMerge(item: DeduplicationItem): boolean {
  return !!item.source || item.log.error?.evidence?.schemaVersion === 1;
}

// Compatibility key: context, business tags and the random splitId never
// participated. Changing this key would change traffic for existing users.
function contentKey({ log }: DeduplicationItem): string {
  const parts: string[] = [];
  if (getSdkSplitId(log) !== undefined) {
    parts.push(`split:${String(log.tags?.splitIndex ?? '')}/${String(log.tags?.splitTotal ?? '')}`);
  }
  parts.push(log.level, log.message || '');
  const error = log.error;
  if (error) parts.push(...errorIdentity(error));
  return JSON.stringify(parts);
}

function stackLength({ log }: DeduplicationItem): number {
  const stack = log.error?.stack;
  return typeof stack === 'string' && stack ? stack.split('\n').length : 0;
}

function appendToGroup<K, T>(groups: Map<K, T[]>, key: K, item: T): void {
  const group = groups.get(key);
  if (group) group.push(item);
  else groups.set(key, [item]);
}

/**
 * Plan without mutating the queue or notifying plugins. The upload owner
 * commits the replacement before invoking any reentrant drop callbacks.
 */
export function planDeduplication<T extends DeduplicationItem>(queue: readonly T[]) {
  // Admission already enforces one pending owner per logId. An object key
  // keeps its queue slot without colliding with a legacy string key.
  const ordinary = new Map<string | T, T[]>();
  const splits = new Map<string, T[]>();
  const exempt: T[] = [];
  for (const item of queue) {
    const splitId = getSdkSplitId(item.log);
    if (splitId !== undefined) appendToGroup(splits, splitId, item);
    else if (exemptFromMerge(item)) exempt.push(item);
    else if (item.deduplication === 'logId-v1') ordinary.set(item, [item]);
    else appendToGroup(ordinary, contentKey(item), item);
  }

  const dropped: T[] = [];
  const retainedSplits: T[] = [];
  const seen = new Set<string>();
  for (const group of splits.values()) {
    // Evidence, replay and identity apply to all siblings. A partial group
    // cannot be compared to a complete report, even after a successful retry.
    if (group.some(item => exemptFromMerge(item) || Number(item.log.tags?.splitTotal) !== group.length)) {
      exempt.push(...group);
      continue;
    }
    if (group.some(item => item.deduplication === 'logId-v1')) {
      retainedSplits.push(...group);
      continue;
    }
    const signature = group.map(contentKey).sort().join('|');
    if (seen.has(signature)) dropped.push(...group);
    else {
      seen.add(signature);
      retainedSplits.push(...group);
    }
  }

  const kept: T[] = [];
  for (const group of ordinary.values()) {
    let best = group[0]!;
    if (group.length > 1) {
      let longest = stackLength(best);
      for (let i = 1; i < group.length; i++) {
        const candidate = group[i]!;
        const length = stackLength(candidate);
        if (length > longest) {
          best = candidate;
          longest = length;
        }
      }
      for (const item of group) if (item !== best) dropped.push(item);
    }
    kept.push(best);
  }

  // Preserve the existing tie order before Upload applies its stable priority sort.
  return { kept: kept.concat(retainedSplits, exempt), dropped };
}
