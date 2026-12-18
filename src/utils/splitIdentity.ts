import type { LogEntry } from '../types';

/**
 * 返回 SDK 原子分片的稳定身份。
 *
 * `tags.splitId` 本身仍可作为普通业务关联标签。只有同时出现任一分片坐标时，
 * Logger、Upload、Offline 与持久层才会把它解释为需要全有或全无处理的 SDK 分片。
 * 坐标是否合法由队列准入/完整性校验负责；这里仅统一身份判定边界。
 */
export function getSdkSplitId(log: Pick<LogEntry, 'tags'>): string | undefined {
  const splitId = log.tags?.splitId;
  const hasCoordinates = log.tags?.splitIndex !== undefined
    || log.tags?.splitTotal !== undefined;
  return splitId === undefined || !hasCoordinates ? undefined : String(splitId);
}

/** Reject partial groups and duplicated or inconsistent coordinates before admission. */
export function hasCompleteSplits(entries: readonly LogEntry[]): boolean {
  const groups = new Map<string, LogEntry[]>();
  for (const entry of entries) {
    const id = getSdkSplitId(entry);
    if (id === undefined) continue;
    const group = groups.get(id);
    if (group) group.push(entry);
    else groups.set(id, [entry]);
  }
  for (const group of groups.values()) {
    const total = Number(group[0]!.tags?.splitTotal);
    const indices = group.map(entry => Number(entry.tags?.splitIndex));
    if (total !== group.length || !Number.isSafeInteger(total) || new Set(indices).size !== total ||
        group.some(entry => Number(entry.tags?.splitTotal) !== total) ||
        indices.some(index => !Number.isSafeInteger(index) || index < 1 || index > total)) return false;
  }
  return true;
}
