import type { AemeathInterface, AemeathPlugin, LogEntry, LogLevel, LogOptions } from '../types';

/** A call-local capability, including when core and the plugin use different bundles. */
export const SUBMIT: unique symbol = Symbol.for('aemeath.submit.v1');

// Share only a boolean with synchronous pipeline plugins. The actual ticket
// and its observer stay private to the submitting plugin.
export const SUBMITTING: unique symbol = Symbol.for('aemeath.submitting.v1');

export function isSubmitting(host: AemeathInterface | null | undefined): boolean {
  try { return (host as { [SUBMITTING]?: boolean } | null | undefined)?.[SUBMITTING] === true; }
  catch { return false; }
}

export interface SubmissionTrace {
  originalId?: string;
  filteredBy?: string;
  prepare(entries: readonly LogEntry[]): boolean;
}

export interface SubmissionHost {
  [SUBMIT](owner: AemeathPlugin, trace: SubmissionTrace, level: LogLevel, message: string, options?: LogOptions): void;
}
