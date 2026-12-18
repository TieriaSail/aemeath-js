import type { LogEntry, LogLevel } from '../types';

/** One optional terminal transform per logger. Versioned keys work across ESM/CJS. */
export const FINALIZER: unique symbol = Symbol.for('aemeath.log-finalizer.v1');

export interface FinalizationAttempt {
  level: LogLevel;
  logId?: string;
  /** The sanitizer could not finish walking an input subtree. */
  truncated?: boolean;
  timestamp?: number;
  stage: 'configuration' | 'pipeline' | 'encoding';
}

export interface LogFinalizer {
  ready(): boolean;
  /** Per-logger synchronous scope. Nested calls restore their parent on exit. */
  current?: FinalizationAttempt;
  transform(entry: LogEntry, attempt: FinalizationAttempt): LogEntry;
  failed(attempt: FinalizationAttempt): void;
}

export interface FinalizerHost {
  [FINALIZER]?: LogFinalizer;
}
