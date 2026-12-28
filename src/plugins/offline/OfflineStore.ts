/**
 * 离线持久化存储层
 *
 * 三级降级：IndexedDB → 平台 KV 存储（浏览器 localStorage / 小程序 storage）→ noop。
 *
 * 这是**尽力而为**的存储，不是数据库级 WAL：
 * - 宿主不支持 IndexedDB（隐私模式、老 WebView、小程序）时自动退到 KV 存储，
 *   容量小得多，因此条数与总字节上限也会自动收紧；
 * - 两者都不可用时退到 noop —— 插件仍然安装，但只记录告警，绝不拖垮主上传通道；
 * - 配额打满时先淘汰最旧的记录，仍失败就丢弃当前这条并对外通知。
 */

import { openIndexedDatabase } from '../../utils/indexedDbOpen';
import type { PlatformAdapter } from '../../platform/types';
import {
  isOfflineRecord, isOfflineRecordMeta, toMeta, type OfflineRecord, type OfflineRecordMeta,
} from './OfflineRecord';

export type { OfflineRecord, OfflineRecordMeta } from './OfflineRecord';

export type OfflineBackend = 'indexeddb' | 'localstorage' | 'noop';

export interface OfflineStore {
  readonly backend: OfflineBackend;
  put(record: OfflineRecord): Promise<void>;
  putMany?(records: readonly OfflineRecord[]): Promise<void>;
  get(logId: string): Promise<OfflineRecord | null>;
  delete(logId: string): Promise<void>;
  /** 仅在初始化时调用一次，用于重建内存索引 */
  loadMeta(): Promise<OfflineRecordMeta[]>;
  clear(): Promise<void>;
  close(): void;
}

const IDB_STORE_NAME = 'records';

// ==================== noop ====================

export function createNoopStore(): OfflineStore {
  return {
    backend: 'noop',
    async put() {
      throw new Error('offline storage unavailable');
    },
    async get() {
      return null;
    },
    async delete() {
      /* nothing to delete */
    },
    async loadMeta() {
      return [];
    },
    async clear() {
      /* nothing to clear */
    },
    close() {
      /* nothing to close */
    },
  };
}

// ==================== KV（localStorage / 小程序 storage）====================

/**
 * 基于平台同步 KV 存储的实现
 *
 * 每条记录单独一个 key，另有一个索引 key 保存全部元数据 —— 这样写入一条日志
 * 不需要把整个队列读出来再写回去（那在几百条时会明显卡主线程）。
 */
export function createKeyValueStore(
  platform: PlatformAdapter,
  keyPrefix: string,
): OfflineStore {
  const indexKey = `${keyPrefix}:index`;
  const recordKey = (logId: string) => `${keyPrefix}:r:${logId}`;
  const throwLastStorageError = (): void => {
    const error = platform.storage.consumeLastError?.();
    if (error !== undefined) throw error;
  };

  /** 首读为空时复读一次，区分一次性适配器故障与真实缺失。 */
  const readValue = (key: string): string | null => {
    let firstFailure: { reason: unknown } | undefined;
    try {
      const value = platform.storage.getItem(key);
      throwLastStorageError();
      if (value !== null) return value;
    } catch (reason) {
      // A host may throw any value, including undefined.
      firstFailure = { reason };
    }
    let retry: string | null;
    try {
      retry = platform.storage.getItem(key);
      throwLastStorageError();
    } catch (error) {
      throw firstFailure ? firstFailure.reason : error;
    }
    if (retry === null && firstFailure) throw firstFailure.reason;
    return retry;
  };

  // Like IDB, the last write owns the key. Older batches could leave
  // duplicate index entries pointing at a single, newer body.
  const latest = <T extends { logId: string }>(rows: readonly T[]): T[] => {
    const unique = new Map<string, T>();
    for (const row of rows) {
      unique.delete(row.logId);
      unique.set(row.logId, row);
    }
    return [...unique.values()];
  };

  const readIndex = (): OfflineRecordMeta[] => {
    const raw = readValue(indexKey);
    if (raw === null) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('offline key-value index is corrupted');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('offline key-value index is corrupted: expected an array');
    }
    const metas: OfflineRecordMeta[] = [];
    for (const value of parsed) {
      if (isOfflineRecordMeta(value)) {
        metas.push(value);
        continue;
      }
      const logId = value && typeof value === 'object'
        ? (value as { logId?: unknown }).logId
        : undefined;
      if (typeof logId === 'string' && logId.length > 0) {
        throw new Error('offline key-value index is corrupted: invalid metadata entry');
      }
    }
    return latest(metas);
  };

  const writeValue = (key: string, value: string): void => {
    platform.storage.setItem(key, value);
    throwLastStorageError();
    if (readValue(key) !== value) {
      throw new Error(`key-value storage write did not stick: ${key}`);
    }
  };

  const removeValue = (key: string): void => {
    platform.storage.removeItem(key);
    throwLastStorageError();
    if (readValue(key) !== null) {
      throw new Error(`key-value storage remove did not stick: ${key}`);
    }
  };

  const writeIndex = (metas: OfflineRecordMeta[]): void => {
    writeValue(indexKey, JSON.stringify(metas));
  };

  // Publish the index last so readers cannot discover half a new split.
  // KV has no transactions. On failure, restore any pre-existing bodies too.
  const putBatch = async (records: readonly OfflineRecord[]): Promise<void> => {
    if (!records.length) return;
    for (const record of records) {
      if (!isOfflineRecord(record)) {
        const invalidId = (record as unknown as { logId?: unknown })?.logId;
        throw new Error(`offline key-value record is invalid: ${String(invalidId ?? '')}`);
      }
    }
    const batch = latest(records);
    const entries = batch.map(record => {
      const key = recordKey(record.logId);
      return { key, previous: readValue(key), serialized: JSON.stringify(record) };
    });
    const previousMetas = readIndex();
    const ids = new Set(batch.map(record => record.logId));
    const next = previousMetas.filter(meta => !ids.has(meta.logId));
    next.push(...batch.map(toMeta));
    let attempted = 0;
    try {
      for (const entry of entries) {
        attempted++;
        writeValue(entry.key, entry.serialized);
      }
      writeIndex(next);
    } catch (err) {
      for (const { key, previous } of entries.slice(0, attempted)) {
        try {
          if (previous === null) removeValue(key);
          else writeValue(key, previous);
        } catch { /* preserve the original error */ }
      }
      try {
        if (previousMetas.length === 0) removeValue(indexKey);
        else writeIndex(previousMetas);
      } catch { /* preserve the original error */ }
      throw err;
    }
  };

  return {
    backend: 'localstorage',

    async put(record) {
      await putBatch([record]);
    },

    putMany: putBatch,

    async get(logId) {
      const raw = readValue(recordKey(logId));
      if (raw === null) return null;
      const parsed: unknown = JSON.parse(raw);
      if (!isOfflineRecord(parsed, logId)) {
        throw new Error(`offline record is corrupted: ${logId}`);
      }
      return parsed;
    },

    async delete(logId) {
      const key = recordKey(logId);
      const previous = readValue(key);
      const previousMetas = readIndex();
      const nextMetas = previousMetas.filter((m) => m.logId !== logId);
      try {
        removeValue(key);
        if (nextMetas.length === 0) removeValue(indexKey);
        else writeIndex(nextMetas);
      } catch (error) {
        try {
          if (previous !== null) writeValue(key, previous);
        } catch {
          /* ignore */
        }
        try {
          if (previousMetas.length === 0) removeValue(indexKey);
          else writeIndex(previousMetas);
        } catch {
          /* ignore */
        }
        throw error;
      }
    },

    async loadMeta() {
      return readIndex();
    },

    async clear() {
      const metas = readIndex();
      const remaining: OfflineRecordMeta[] = [];
      let failure: { error: unknown } | undefined;
      for (const meta of metas) {
        try {
          removeValue(recordKey(meta.logId));
        } catch (error) {
          remaining.push(meta);
          failure ??= { error };
        }
      }
      try {
        if (remaining.length > 0) writeIndex(remaining);
        else removeValue(indexKey);
      } catch (error) {
        failure ??= { error };
      }
      if (failure) throw failure.error;
    },

    close() {
      /* nothing to close */
    },
  };
}

// ==================== IndexedDB ====================

function hasIndexedDb(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  } catch {
    // 部分环境访问 indexedDB 本身就会抛（如禁用 cookie 的 Safari 隐私模式）
    return false;
  }
}

function openDatabase(dbName: string): Promise<IDBDatabase> {
  return openIndexedDatabase({
    open: () => indexedDB.open(dbName, 1),
    upgrade(db) {
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        db.createObjectStore(IDB_STORE_NAME, { keyPath: 'logId' });
      }
    },
    validate(db) {
      // A name collision must fail here, before handing out an unusable store.
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        throw new Error(`IndexedDB "${dbName}" has no "${IDB_STORE_NAME}" object store`);
      }
    },
  });
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export async function createIndexedDbStore(dbName: string): Promise<OfflineStore> {
  const db = await openDatabase(dbName);

  const withStore = <T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => Promise<T> | T,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      let operationSettled = false;
      let transactionCompleted = false;
      let operationResult: T;
      let promiseSettled = false;
      const rejectOnce = (error: unknown): void => {
        if (promiseSettled) return;
        promiseSettled = true;
        reject(error);
      };
      const resolveWhenCommitted = (): void => {
        if (promiseSettled || !operationSettled || !transactionCompleted) return;
        promiseSettled = true;
        resolve(operationResult);
      };
      try {
        tx = db.transaction(IDB_STORE_NAME, mode);
      } catch (err) {
        rejectOnce(err);
        return;
      }
      tx.oncomplete = () => {
        transactionCompleted = true;
        resolveWhenCommitted();
      };
      tx.onabort = () => rejectOnce(tx.error ?? new Error('IndexedDB transaction aborted'));
      tx.onerror = () => rejectOnce(tx.error ?? new Error('IndexedDB transaction failed'));
      // 同步发起请求：事务只在当前任务内有效，推迟到后续微任务再碰 store
      // 就可能撞上 TransactionInactiveError
      try {
        Promise.resolve(run(tx.objectStore(IDB_STORE_NAME))).then(
          (value) => {
            operationResult = value;
            operationSettled = true;
            resolveWhenCommitted();
          },
          (error) => {
            try {
              tx.abort();
            } catch {
              /* transaction may already be inactive */
            }
            rejectOnce(error);
          },
        );
      } catch (err) {
        try {
          tx.abort();
        } catch {
          /* transaction may already be inactive */
        }
        rejectOnce(err);
      }
    });

  return {
    backend: 'indexeddb',

    put(record) {
      if (!isOfflineRecord(record)) {
        const invalidId = (record as unknown as { logId?: unknown })?.logId;
        return Promise.reject(
          new Error(`offline IndexedDB record is invalid: ${String(invalidId ?? '')}`),
        );
      }
      return withStore('readwrite', (store) => requestToPromise(store.put(record)).then(() => undefined));
    },

    putMany(records) {
      if (!records.every(record => isOfflineRecord(record))) {
        return Promise.reject(new Error('offline IndexedDB record is invalid'));
      }
      // Issue all requests synchronously. The transaction reports failure
      // even if a later put throws before earlier requests can settle.
      return withStore('readwrite', store => {
        for (const record of records) store.put(record);
      });
    },

    get(logId) {
      return withStore('readonly', (store) =>
        requestToPromise<unknown>(store.get(logId)).then((record) => {
          if (record === undefined) return null;
          if (!isOfflineRecord(record, logId)) {
            throw new Error(`offline IndexedDB record is corrupted: ${logId}`);
          }
          return record;
        }),
      );
    },

    delete(logId) {
      return withStore('readwrite', (store) =>
        requestToPromise(store.delete(logId)).then(() => undefined),
      );
    },

    /**
     * 用游标逐条读取并只保留元数据
     *
     * 不用 `getAll()`：那会把全部日志正文一次性拉进内存，配额较大时是明显的内存尖峰。
     */
    loadMeta() {
      return withStore(
        'readonly',
        (store) =>
          new Promise<OfflineRecordMeta[]>((resolve, reject) => {
            const metas: OfflineRecordMeta[] = [];
            const request = store.openCursor();
            request.onsuccess = () => {
              const cursor = request.result;
              if (!cursor) {
                resolve(metas);
                return;
              }
              const value: unknown = cursor.value;
              if (!isOfflineRecord(value)) {
                reject(new Error('offline IndexedDB record is corrupted'));
                return;
              }
              metas.push(toMeta(value));
              cursor.continue();
            };
            request.onerror = () =>
              reject(request.error ?? new Error('IndexedDB cursor failed'));
          }),
      );
    },

    clear() {
      return withStore('readwrite', (store) =>
        requestToPromise(store.clear()).then(() => undefined),
      );
    },

    close() {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    },
  };
}

// ==================== 工厂 ====================

export interface CreateStoreOptions {
  preference: 'auto' | 'indexeddb' | 'localstorage';
  platform: PlatformAdapter;
  dbName: string;
  keyPrefix: string;
  /** 清盘等场景要求命中指定后端，禁止把失败自动降级成另一个后端。 */
  allowFallback?: boolean;
  /** 清盘只依赖读和删，不要求存储仍有写入探针的空间。 */
  forPurge?: boolean;
  onFallback?: (from: string, reason: unknown) => void;
}

/**
 * 按偏好创建存储，失败时逐级降级
 *
 * 注意：`preference: 'indexeddb'` 表达的是"优先用"，不是"保证用" —— 宿主不支持
 * 时仍会降级，否则等于让用户在"不可用"和"崩溃"之间二选一。
 */
export async function createOfflineStore(options: CreateStoreOptions): Promise<OfflineStore> {
  const { preference, platform, dbName, keyPrefix, allowFallback = true, onFallback } = options;

  if (preference !== 'localstorage') {
    if (hasIndexedDb()) {
      try {
        return await createIndexedDbStore(dbName);
      } catch (err) {
        onFallback?.('indexeddb', err);
        if (!allowFallback) throw err;
      }
    } else if (!allowFallback) {
      const error = new Error('IndexedDB is unavailable');
      onFallback?.('indexeddb', error);
      throw error;
    }
  }

  // clear() verifies removals directly, including on custom / unknown adapters.
  if ((options.forPurge && preference === 'localstorage') || probeKeyValueStorage(platform, keyPrefix)) {
    return createKeyValueStore(platform, keyPrefix);
  }
  const error = new Error('key-value storage is not writable');
  onFallback?.('localstorage', error);
  if (!allowFallback) throw error;
  return createNoopStore();
}

/**
 * 写入后**回读校验**，而不是只看 setItem 有没有抛异常
 *
 * `PlatformAdapter.storage` 的公开方法为兼容旧调用仍不向外抛底层异常；这里通过
 * 错误通道和回读同时验证写、读、删三个能力，避免把部分可用的存储误判为可靠后端。
 */
function probeKeyValueStorage(platform: PlatformAdapter, keyPrefix: string): boolean {
  const probeKey = `${keyPrefix}:probe`;
  const token = `${Date.now()}`;
  const throwLastStorageError = (): void => {
    const error = platform.storage.consumeLastError?.();
    if (error !== undefined) throw error;
  };
  try {
    platform.storage.setItem(probeKey, token);
    throwLastStorageError();
    const readBack = platform.storage.getItem(probeKey);
    throwLastStorageError();
    platform.storage.removeItem(probeKey);
    throwLastStorageError();
    const removed = platform.storage.getItem(probeKey);
    throwLastStorageError();
    return readBack === token && removed === null;
  } catch {
    // 清掉适配器可能尚未被消费的最后一次错误，避免污染后续探测。
    platform.storage.consumeLastError?.();
    return false;
  }
}
