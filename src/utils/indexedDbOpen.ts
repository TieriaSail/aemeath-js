/** Private lifecycle boundary for SDK-owned IndexedDB opens (not a browser hook). */
export function closeIndexedDatabase(db: IDBDatabase | undefined): void {
  try { db?.close(); } catch { /* Cleanup must not replace the initialization error. */ }
}

export function openIndexedDatabase(options: {
  open(): IDBOpenDBRequest;
  upgrade(db: IDBDatabase, request: IDBOpenDBRequest, event: IDBVersionChangeEvent): void;
  validate(db: IDBDatabase): void;
  /** null when the caller already owns the deadline (e.g. WorkerClient). */
  timeoutMs?: number | null;
  blockedMessage?: string;
  requestErrorMessage?: string;
}): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let state: 'pending' | 'failed' | 'succeeded' = 'pending';
    let request: IDBOpenDBRequest | undefined;
    let database: IDBDatabase | undefined;
    let upgradeTransaction: IDBTransaction | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cleaning = false;
    const clearTimer = (): void => {
      try { clearTimeout(timer); } catch { /* A hostile timer hook cannot escape. */ }
      timer = undefined;
    };
    const cleanup = (): void => {
      if (cleaning) return;
      cleaning = true;
      // Read independently: a throwing result/transaction getter must not stop
      // cleanup of the other resource or the handle saved during upgrade.
      let current: IDBDatabase | undefined;
      let transaction = upgradeTransaction;
      let transactionDatabase: IDBDatabase | undefined;
      try { current = request?.result; } catch { /* result may not be available yet */ }
      try { transaction = request?.transaction ?? transaction; } catch { /* use saved transaction */ }
      try { transactionDatabase = transaction?.db; } catch { /* unavailable */ }
      try { transaction?.abort(); } catch { /* already inactive/unavailable */ }
      closeIndexedDatabase(database);
      if (current !== database) closeIndexedDatabase(current);
      if (transactionDatabase !== database && transactionDatabase !== current) closeIndexedDatabase(transactionDatabase);
      cleaning = false;
    };
    const fail = (error: unknown): void => {
      if (state !== 'pending') return;
      state = 'failed';
      clearTimer();
      reject(error);
      cleanup();
    };
    const readDatabase = (): IDBDatabase => {
      const db = request!.result;
      if (db) database = db;
      if (!db || typeof db.close !== 'function' || typeof db.transaction !== 'function'
        || typeof db.objectStoreNames?.contains !== 'function') {
        throw new Error('IndexedDB open returned an invalid database');
      }
      return db;
    };
    try {
      request = options.open();
      if (options.timeoutMs !== null) {
        timer = setTimeout(() => fail(new Error('IndexedDB open timed out')), options.timeoutMs ?? 3000);
      }
      request.onupgradeneeded = event => {
        if (state !== 'pending') {
          if (state === 'failed') cleanup();
          return;
        }
        try {
          const db = readDatabase();
          upgradeTransaction = request!.transaction ?? undefined;
          if (!upgradeTransaction) throw new Error('IndexedDB upgrade transaction is unavailable');
          options.upgrade(db, request!, event);
        } catch (error) { fail(error); }
      };
      request.onsuccess = () => {
        if (state !== 'pending') {
          if (state === 'failed') cleanup();
          return;
        }
        try {
          const db = readDatabase();
          // Validation and lifecycle setup belong to initialization too: their
          // getters/setters can fail and must release the connection.
          db.onversionchange = () => closeIndexedDatabase(db);
          options.validate(db);
          state = 'succeeded';
          clearTimer();
          resolve(db);
        } catch (error) { fail(error); }
      };
      request.onerror = () => {
        if (state !== 'pending') return;
        try {
          const error = request!.error ?? new Error('IndexedDB open failed');
          // Some callers expose stable status reasons. Preserve those reasons
          // while retaining the native cause for diagnosis.
          fail(options.requestErrorMessage
            ? Object.assign(new Error(options.requestErrorMessage), { cause: error })
            : error);
        }
        catch (error) { fail(error); }
      };
      request.onblocked = () => fail(new Error(options.blockedMessage ?? 'IndexedDB open blocked by another tab'));
    } catch (error) { fail(error); }
  });
}
