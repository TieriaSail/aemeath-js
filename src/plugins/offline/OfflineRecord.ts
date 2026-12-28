// The ordinary store and the opt-in coordination driver read the same log envelope.
import type { ConfirmedPart } from './QueuePersistence';
import type { LogEntry } from '../../types';
import { getSdkSplitId } from '../../utils/splitIdentity';

export interface OfflineRecordMeta {
  logId: string;
  /** 写入持久层的时刻（TTL 基准） */
  storedAt: number;
  /** 日志被捕获的时刻（= LogEntry.timestamp） */
  capturedAt: number;
  priority: number;
  /** 序列化后的字节数（用于总量控制） */
  bytes: number;
  /** 已经补传失败的次数 */
  replayAttempts: number;
  /** `null` 表示已确认不是分片；`undefined` 仅用于兼容旧 KV 索引。 */
  splitId?: string | null;
  /** 服务端/冷却策略要求的最早再次尝试时间 */
  notBefore?: number;
  /** 服务端 Retry-After 的不可绕过期限（与 SDK 本地调度期限分离）。 */
  serverNotBefore?: number;
  /** parked 的跨生命周期退避次数 */
  parkCount?: number;
  /** 最近一次可重试失败的分类 */
  lastRetryReason?: string;
  /** 已进入终态但物理删除失败；hydrate 时只能继续删除，绝不能重放 */
  terminal?: true;
  /** Acknowledged coordinate retained only until all parts have completed. */
  partDelivered?: true;
}

export interface OfflineRecord extends OfflineRecordMeta {
  /** Bounded logical receipt IDs. Never include the selector or its key. */
  sharedIds?: string[];
  /** Cached progress from an earlier upload, stored once on a remaining member. */
  confirmedParts?: readonly ConfirmedPart[];
  log: LogEntry;
}

export function toMeta(record: OfflineRecord): OfflineRecordMeta {
  const rawSplitId = getSdkSplitId(record.log);
  return {
    logId: record.logId,
    storedAt: record.storedAt,
    capturedAt: record.capturedAt,
    priority: record.priority,
    bytes: record.bytes,
    replayAttempts: record.replayAttempts,
    splitId: rawSplitId === undefined ? null : String(rawSplitId),
    notBefore: record.notBefore,
    serverNotBefore: record.serverNotBefore,
    parkCount: record.parkCount,
    lastRetryReason: record.lastRetryReason,
    terminal: record.terminal,
    partDelivered: record.partDelivered,
  };
}

export function isOfflineRecordMeta(value: unknown): value is OfflineRecordMeta {
  if (value == null || typeof value !== 'object') return false;
  const meta = value as Partial<OfflineRecordMeta>;
  return typeof meta.logId === 'string'
    && meta.logId.length > 0
    && Number.isFinite(meta.storedAt)
    && meta.storedAt! >= 0
    && Number.isFinite(meta.capturedAt)
    && meta.capturedAt! >= 0
    && Number.isFinite(meta.priority)
    && Number.isSafeInteger(meta.bytes)
    && meta.bytes! >= 0
    && Number.isSafeInteger(meta.replayAttempts)
    && meta.replayAttempts! >= 0
    && (meta.splitId === undefined || meta.splitId === null || typeof meta.splitId === 'string')
    && (meta.notBefore === undefined || Number.isFinite(meta.notBefore))
    && (meta.serverNotBefore === undefined || Number.isFinite(meta.serverNotBefore))
    && (meta.parkCount === undefined
      || (Number.isSafeInteger(meta.parkCount) && meta.parkCount >= 0))
    && (meta.lastRetryReason === undefined || typeof meta.lastRetryReason === 'string')
    && (meta.partDelivered === undefined || (meta.partDelivered === true && typeof meta.splitId === 'string'))
    && (meta.terminal === undefined || typeof meta.terminal === 'boolean');
}

export function isOfflineRecord(value: unknown, expectedLogId?: string): value is OfflineRecord {
  if (value == null || typeof value !== 'object') return false;
  const record = value as Partial<OfflineRecord>;
  if (!isOfflineRecordMeta(record)) return false;
  const recordWithLog = value as Partial<OfflineRecord>;
  if (
    (expectedLogId !== undefined && record.logId !== expectedLogId) ||
    recordWithLog.log == null ||
    typeof recordWithLog.log !== 'object'
  ) {
    return false;
  }
  const log = recordWithLog.log as Partial<LogEntry>;
  const logSplitId = getSdkSplitId(log as LogEntry);
  const rawBusinessSplitId = log.tags && typeof log.tags === 'object'
    ? (log.tags as Record<string, unknown>)['splitId']
    : undefined;
  // 兼容旧版本把裸业务 splitId 冗余进 record.splitId 的副本；hydrate 会把它
  // 规范化为 null。新写入只有真正带坐标的 SDK 分片才允许非空 splitId。
  const legacyBareSplit = logSplitId === undefined
    && rawBusinessSplitId !== undefined
    && record.splitId === String(rawBusinessSplitId);
  const splitIdentityMatches = logSplitId === undefined
    ? record.splitId === undefined || record.splitId === null || legacyBareSplit
    : record.splitId === undefined || record.splitId === logSplitId;
  return log.logId === record.logId
    && typeof log.message === 'string'
    && (log.level === 'debug'
      || log.level === 'info'
      || log.level === 'track'
      || log.level === 'warn'
      || log.level === 'error')
    && Number.isFinite(log.timestamp)
    && log.timestamp! >= 0
    && record.capturedAt === log.timestamp
    && splitIdentityMatches
    && (log.requestId === undefined || typeof log.requestId === 'string')
    && (log.tags === undefined || (log.tags !== null && typeof log.tags === 'object'));
}
