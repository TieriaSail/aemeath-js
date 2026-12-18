import type { AemeathInterface, LogEntry, LogLevel } from '../../types';

/** Omit levels for all levels. An empty list selects none. */
export type DeduplicationOptions = {
  readonly levels?: readonly `${LogLevel}`[];
} & (
  | { readonly strategy: 'content' | 'logId'; readonly getKey?: never }
  | {
      readonly strategy: 'custom';
      /** Synchronous scope-aware key, at most 256 UTF-8 bytes. */
      readonly getKey: (log: Readonly<LogEntry>) => string | undefined;
    }
);

// Shared by independently bundled SDK entries, without a global policy or
// a runtime dependency between SafeGuard and Upload.
export const POLICY: unique symbol = Symbol.for('aemeath.deduplication.policy.v1');
export type Policy = ((level: LogLevel) => boolean) & {
  readonly custom?: { readonly getKey?: DeduplicationOptions['getKey'] };
};
type Provider = { [POLICY](host: AemeathInterface): Policy | undefined };

// Only an explicit option can change legacy traffic. Do not probe missing keys
// on host proxies or read a lazy option twice.
export function readDeduplication(options: { deduplication?: DeduplicationOptions }): DeduplicationOptions | undefined {
  try {
    if (Object.prototype.hasOwnProperty.call(options, 'deduplication')) return options.deduplication;
  } catch { /* unreadable options retain content merging */ }
  return undefined;
}

export function createPolicy(options: DeduplicationOptions): Policy {
  try {
    const { strategy, levels } = options;
    if (strategy !== 'logId' && strategy !== 'custom') return () => false;
    const selected = levels === undefined ? undefined : new Set(Array.isArray(levels) ? levels : []);
    const applies = (level: LogLevel) => !selected || selected.has(level);
    if (strategy === 'logId') return applies;
    let getKey: DeduplicationOptions['getKey'];
    try {
      const key = options.getKey;
      if (typeof key === 'function') getKey = key;
    } catch { /* an unreadable selector is an independent delivery */ }
    return Object.assign(applies, { custom: { getKey } });
  } catch {
    return () => false;
  }
}

/** A logger-wide plugin takes precedence over the Upload constructor shorthand. */
export function resolvePolicy(
  logger: AemeathInterface | null,
  upload?: Provider,
): Policy | undefined {
  if (!logger) return undefined;
  try {
    if (logger.hasPlugin('deduplication')) {
      const plugin = logger.getPluginInstance('deduplication') as Partial<Provider> | undefined;
      const policy = plugin?.[POLICY]?.(logger);
      if (policy) return policy;
    }
    const owner = upload ?? (logger.getPluginInstance('upload') as Partial<Provider> | undefined);
    return owner?.[POLICY]?.(logger);
  } catch {
    // A custom host may not implement plugin lookup.
    return upload?.[POLICY](logger);
  }
}
