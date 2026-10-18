import { openIndexedDatabase, closeIndexedDatabase } from '../../utils/indexedDbOpen';

/**
 * Cross-tab delivery deliberately uses a different physical database.
 *
 * The suffix is stable so an explicit `offlinePersistence: false` can purge
 * both generations without importing the optional coordination plugin.  The
 * v1 database is never version-upgraded by the opt-in feature, which keeps old
 * and non-opted-in tabs on the exact 2.5 storage protocol.
 */
const COORDINATED_DATABASE_SUFFIX = '-aemeath-delivery-v2';

export function coordinatedDatabaseName(legacyDbName: string): string {
  return `${legacyDbName}${COORDINATED_DATABASE_SUFFIX}`;
}

/**
 * Clear a dormant coordinated queue after validating its persistent owner.
 * Active leadership or any live record lease makes the operation fail closed;
 * the caller can retry after the owning tab has stopped.
 */
export async function clearDormantCoordinatedDatabase(
  legacyDbName: string,
  namespace: string,
  now = Date.now(),
): Promise<boolean> {
  const missing = new Error('coordinated IndexedDB is absent');
  const stores = ['namespace-v2', 'records-v2', 'coordination-v2', 'split-progress-v2'];
  let db: IDBDatabase;
  try {
    db = await openIndexedDatabase({
      open: () => indexedDB.open(coordinatedDatabaseName(legacyDbName), 2),
      upgrade(_db, request, event) {
        if (event.oldVersion === 0) {
          request.transaction!.abort();
          throw missing;
        }
      },
      validate(database) {
        if (stores.some(name => !database.objectStoreNames.contains(name))) {
          throw new Error('coordinated IndexedDB protocol is incomplete');
        }
      },
    });
  } catch (error) {
    if (error === missing) return false;
    throw error;
  }
  try {
    return await new Promise<boolean>((resolve, reject) => {
      let abortReason: Error | null = null;
      const tx = db.transaction(stores, 'readwrite');
      const abort = (reason: Error): void => {
        if (abortReason) return;
        abortReason = reason;
        try {
          tx.abort();
        } catch {
          /* transaction may already be inactive */
        }
      };
      const namespaceStore = tx.objectStore('namespace-v2');
      const coordinationStore = tx.objectStore('coordination-v2');
      const recordsStore = tx.objectStore('records-v2');
      const bindingRequest = namespaceStore.get('offline-v2');
      bindingRequest.onerror = () => abort(
        bindingRequest.error ?? new Error('coordinated namespace read failed'),
      );
      bindingRequest.onsuccess = () => {
        const binding = bindingRequest.result as {
          resource?: unknown;
          protocolVersion?: unknown;
          namespace?: unknown;
        } | undefined;
        if (
          binding?.resource !== 'offline-v2'
          || binding.protocolVersion !== 2
          || binding.namespace !== namespace
        ) {
          abort(new Error('coordinated IndexedDB namespace does not match purge request'));
          return;
        }
        const leaderRequest = coordinationStore.get(namespace);
        leaderRequest.onerror = () => abort(
          leaderRequest.error ?? new Error('coordinated leadership read failed'),
        );
        leaderRequest.onsuccess = () => {
          const leader = leaderRequest.result as { leaseUntil?: unknown } | undefined;
          if (typeof leader?.leaseUntil === 'number' && leader.leaseUntil > now) {
            abort(new Error('coordinated IndexedDB still has an active leader'));
            return;
          }
          const cursorRequest = recordsStore.openCursor();
          cursorRequest.onerror = () => abort(
            cursorRequest.error ?? new Error('coordinated lease scan failed'),
          );
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) {
              recordsStore.clear();
              coordinationStore.clear();
              tx.objectStore('split-progress-v2').clear();
              return;
            }
            const record = cursor.value as { state?: unknown; leaseUntil?: unknown };
            if (
              record?.state === 'leased'
              && typeof record.leaseUntil === 'number'
              && record.leaseUntil > now
            ) {
              abort(new Error('coordinated IndexedDB still has an active record lease'));
              return;
            }
            cursor.continue();
          };
        };
      };
      tx.oncomplete = () => {
        resolve(true);
      };
      tx.onabort = () => {
        reject(
          abortReason ?? tx.error ?? new Error('coordinated IndexedDB purge aborted'),
        );
      };
      tx.onerror = () => {
        // onabort is the single rejection boundary.
      };
    });
  } finally {
    closeIndexedDatabase(db);
  }
}
