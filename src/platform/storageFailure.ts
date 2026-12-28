// consumeLastError uses undefined to indicate success. Preserve every other
// thrown value, including null, without changing the no-throw storage API.
export function storageFailure(reason: unknown): unknown {
  return reason === undefined ? new Error('Storage operation failed without a reason') : reason;
}
