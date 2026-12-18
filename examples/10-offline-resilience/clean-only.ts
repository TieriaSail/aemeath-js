import {
  initAemeath, sanitizeLogEntry,
  type AemeathInitOptions, type LogEntry, type PayloadSanitizeOptions,
} from 'aemeath-js';

// Explicit opt-in. This policy applies to every level on this logger.
// Keep the default byte limit until the full upload path accepts whole reports.
const cleanOnly: PayloadSanitizeOptions<false> = { maxBytes: false };

// Use once at startup. Supply your existing upload, redaction and storage settings.
// No extra plugin installation or codec is needed.
export function initWholeReports(options: AemeathInitOptions) {
  return initAemeath({ ...options, payloadSanitize: cleanOnly });
}

// Compare locally without initializing a logger or issuing a network request.
// The returned byte count excludes later upload metadata and the request wrapper.
export function compareSizePolicies(entry: LogEntry) {
  return {
    bounded: sanitizeLogEntry(entry),
    cleanOnly: sanitizeLogEntry(entry, cleanOnly),
  };
}
