import type { AemeathLogger } from '../../core/Logger';
import type { PlatformAdapter } from '../../platform/types';
import type { OfflinePersistencePlugin } from '../OfflinePersistencePlugin';
import type { UploadPlugin } from '../UploadPlugin';

export const DEFAULT_CACHE_KEY = '__logger_upload_queue__';
// A disabled uploader can retry its own cleanup, but cannot reserve the
// slot against a writer. A newer claim invalidates its cleanup permission.
export interface CacheClaim { active: boolean }
export const CACHE_CLAIMS = new Map<string, CacheClaim>();

export function removeUploadCache(platform: PlatformAdapter, key: string, claim?: CacheClaim | null): void {
  const current = CACHE_CLAIMS.get(key);
  // Only a cold opt-out without an uploader may omit the claim.
  if (claim === undefined) {
    if (current?.active) return;
  } else if (current !== claim) {
    return;
  }
  const storage = platform.storage;
  storage.removeItem(key);
  const removalError = storage.consumeLastError?.();
  if (removalError !== undefined) throw removalError;
  const remaining = storage.getItem(key);
  const readError = storage.consumeLastError?.();
  if (readError !== undefined) throw readError;
  if (remaining !== null) throw new Error('upload cache remove did not stick');
}

function reportPurgeFailure(error: unknown): void {
  try { console.warn('[Aemeath] Failed to purge local persistence:', error); } catch { /* diagnostic only */ }
}

/** Opt-out applies even before a transport is bound. Register the offline
 * purge immediately so a subsequent init can wait on the same resources. */
export function disableLocalPersistence(
  logger: AemeathLogger,
  cacheKey: string | undefined,
  purgeOffline: () => Promise<void>,
): void {
  const upload = logger.getPluginInstance('upload') as UploadPlugin | undefined;
  if (upload) {
    upload.setCachePersistenceEnabled(false, true);
  } else {
    try { removeUploadCache(logger.platform, cacheKey || DEFAULT_CACHE_KEY); }
    catch (error) { reportPurgeFailure(error); }
  }
  const offline = logger.getPluginInstance('offline-persistence') as OfflinePersistencePlugin | undefined;
  if (offline) {
    offline.requestPurgeOnUninstall();
    logger.uninstall('offline-persistence');
  }
  void purgeOffline().catch(reportPurgeFailure);
}
