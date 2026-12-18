import type { UploadCallback, UploadPayload, UploadResult } from '../plugins/UploadPlugin';
import { uploadChunks } from './chunkTransport';
import type { LogEntry } from '../types';

/** Keep the stored wire value private even after JSON persistence removes Object.freeze. */
export function isolateAttemptBody<T extends LogEntry>(attempt: T): T {
  if (attempt.payloadMode !== 'whole-v1') return attempt;
  const envelope = attempt.context?.$ap;
  if (!envelope || typeof envelope !== 'object') return attempt;
  // Encoded headers are JSON snapshots. Copy nested evidence and extensions
  // without reserializing the potentially large, scalar-only encoded body.
  const { context, ...header } = attempt;
  return { ...JSON.parse(JSON.stringify(header)), context: { ...context, $ap: { ...envelope } } };
}

/** Keep the original callback receiver and synchronous invocation for ordinary logs. */
export function sendPreparedPayload(
  log: UploadPayload, owner: { onUpload: UploadCallback }, active: () => boolean,
): Promise<UploadResult> {
  // A legacy caller may have its own mode field. Only the combination
  // with our reserved envelope denotes an SDK transport plan.
  if (log.payloadMode === 'chunked-v1' && log.context
      && Object.prototype.hasOwnProperty.call(log.context, '$ap')) {
    return uploadChunks(log, part => owner.onUpload(part), active);
  }
  return Promise.resolve(owner.onUpload(log));
}
