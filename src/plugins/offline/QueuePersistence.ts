import type { AemeathInterface, LogEntry } from '../../types';
import type { RecoveryCacheItem } from '../UploadPlugin';

// Cache replay may run during UploadPlugin.install(), before the SDK installs the store.
export function usesBeforeSend(options?: boolean | { strategy?: 'before-send' | 'on-failure' }): boolean {
  return options !== false && (typeof options !== 'object' || options?.strategy !== 'on-failure');
}

/** Internal protocol shared by independently bundled upload and storage plugins. */
export const QUEUE_PERSISTENCE: unique symbol = Symbol.for('aemeath.queue.persistence.v1');
export const RESTORE_SPLIT: unique symbol = Symbol.for('aemeath.queue.restore-split.v1');
export const SPLIT_PROGRESS: unique symbol = Symbol.for('aemeath.queue.split-progress.v1');
export const CLEARED_LOGS: unique symbol = Symbol.for('aemeath.queue.cleared-logs.v1');
export const PENDING_LOGS: unique symbol = Symbol.for('aemeath.queue.pending-logs.v1');
export const CAPTURE_OWNERSHIP: unique symbol = Symbol.for('aemeath.queue.capture-ownership.v1');
export const REFRESH_CACHE: unique symbol = Symbol.for('aemeath.queue.refresh.v1');

/** Only the identity and coordinate survive acknowledgement, never the payload. */
export interface ConfirmedPart {
  logId: string;
  capturedAt: number;
  splitId: string;
  splitIndex: number;
  splitTotal: number;
}

/** Only complete, disjoint sets of live and acknowledged coordinates can resume. */
export function validateSplitProgress(
  group: readonly { log: LogEntry; confirmedParts?: readonly ConfirmedPart[] }[],
  splitId: string,
  maxSize = Number.MAX_SAFE_INTEGER,
): ConfirmedPart[] | undefined {
  const total = Number(group[0]?.log.tags?.splitTotal);
  if (!Number.isSafeInteger(total) || total < 1 || total > maxSize) return undefined;
  const indices = new Set<number>();
  const ids = new Set<string>();
  const accept = (id: string, index: number): boolean => {
    if (typeof id !== 'string' || !id || ids.has(id) || indices.has(index) ||
        !Number.isSafeInteger(index) || index < 1 || index > total) return false;
    ids.add(id);
    indices.add(index);
    return true;
  };
  let progress: ConfirmedPart[] | undefined;
  for (const item of group) {
    if (String(item.log.tags?.splitId) !== splitId || Number(item.log.tags?.splitTotal) !== total ||
        !accept(item.log.logId, Number(item.log.tags?.splitIndex))) return undefined;
    if (item.confirmedParts === undefined) continue;
    if (progress || !Array.isArray(item.confirmedParts) ||
        item.confirmedParts.length + group.length !== total) return undefined;
    progress = [];
    for (const part of item.confirmedParts) {
      if (!part || part.splitId !== splitId || part.splitTotal !== total ||
          !Number.isFinite(part.capturedAt) || part.capturedAt < 0 ||
          !accept(part.logId, part.splitIndex)) return undefined;
      progress.push({ splitId, splitTotal: total, splitIndex: part.splitIndex,
        logId: part.logId, capturedAt: part.capturedAt });
    }
  }
  return indices.size === total ? progress ?? [] : undefined;
}

export interface QueueSnapshot extends RecoveryCacheItem {
  confirmedParts?: readonly ConfirmedPart[];
  restoredFromCache?: boolean;
}

export interface QueuePersistence {
  readonly beforeSend: boolean;
  coordinated(): boolean;
  wake(): void;
  owns(item: QueueSnapshot): boolean;
  prepare(items: readonly QueueSnapshot[]): Promise<void>;
}

export function queuePersistence(host: AemeathInterface | null): QueuePersistence | undefined {
  try {
    const plugin = host?.getPluginInstance('offline-persistence') as
      | { [QUEUE_PERSISTENCE]?: QueuePersistence } | undefined;
    return plugin?.[QUEUE_PERSISTENCE];
  } catch {
    return undefined;
  }
}
