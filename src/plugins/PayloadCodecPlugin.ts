import { FINALIZER, type FinalizationAttempt, type FinalizerHost, type LogFinalizer } from '../core/finalization';
import { planUpload } from '../payload-codec/chunkTransport';
import { splitOptions, type PayloadSplitOptions } from '../payload-codec/chunks';
import { ownershipToken } from '../core/pluginOwnership';
import { encodeWith, isCodec, type PayloadCodec } from '../payload-codec/protocol';
import type { AemeathInterface, AemeathPlugin, LogEntry, LogLevel } from '../types';
import type { PayloadSanitizePlugin } from './PayloadSanitizePlugin';
import type { UploadPlugin } from './UploadPlugin';

export interface PayloadCodecPluginOptions {
  readonly levels: readonly `${LogLevel}`[];
  readonly codec: PayloadCodec;
  /** Optional scalar search fields copied from the redacted context. */
  readonly keepContextKeys?: readonly string[];
  /** Explicit request budget after encoding. Omit or use false for a single upload. */
  readonly split?: false | PayloadSplitOptions;
}

const levels = new Set(['debug', 'info', 'track', 'warn', 'error']);

export class PayloadCodecPlugin implements AemeathPlugin {
  readonly name = 'payload-codec';
  readonly version = '1.0.0';
  private readonly selected = new Set<string>();
  private readonly keys: string[] = [];
  private readonly codec?: PayloadCodec;
  private readonly split?: Required<PayloadSplitOptions>;
  private boundary?: LogFinalizer;
  private reporting = false;
  private encoding = false;
  private encoded = 0;
  private failed = 0;

  constructor(options: PayloadCodecPluginOptions) {
    try {
      const { codec, levels: selection, keepContextKeys = [] } = options;
      const split = Object.prototype.hasOwnProperty.call(options, 'split') ? options.split : undefined;
      if (split !== undefined && split !== false) this.split = splitOptions(split);
      if (!Array.isArray(selection) || !selection.length
          || !Array.isArray(keepContextKeys)) return;
      for (const level of selection) {
        if (!levels.has(level)) return;
        this.selected.add(level);
      }
      this.keys = [...new Set(keepContextKeys)];
      if (!this.selected.size || this.keys.some(key => typeof key !== 'string' || !key || key === '$ap')) return;
      const captured = { name: codec.name, encode: codec.encode.bind(codec), decode: codec.decode.bind(codec) };
      if (isCodec(captured)) this.codec = captured;
    } catch { /* an unreadable configuration must not enable a plaintext fallback */ }
  }

  install(logger: AemeathInterface & FinalizerHost): void {
    const sanitizer = logger.getPluginInstance('payload-sanitize') as PayloadSanitizePlugin | undefined;
    const filter = logger.getPluginInstance('before-send');
    const filterToken = filter && ownershipToken(filter, logger);
    const boundary: LogFinalizer = {
      ready: () => !this.reporting && !this.encoding && !!this.codec && !!sanitizer?.isCleanOnly?.()
        && logger.getPluginInstance('payload-sanitize') === sanitizer
        && (!filter || (logger.getPluginInstance('before-send') === filter && ownershipToken(filter, logger) === filterToken)),
      transform: (entry, attempt) => {
        this.encoding = true;
        try { return this.transform(entry, attempt); }
        finally { this.encoding = false; }
      },
      failed: attempt => this.report(logger, attempt),
    };
    this.boundary = boundary;
    logger[FINALIZER] = boundary;
    if (!boundary.ready()) {
      this.report(logger, { stage: 'configuration' });
      try {
        console.warn('[Aemeath] Payload codec blocked. Check levels, codec, split settings and payloadSanitize.maxBytes: false.');
      } catch { /* diagnostics only */ }
    }
  }

  uninstall(logger: AemeathInterface & FinalizerHost): void {
    if (logger[FINALIZER] === this.boundary) delete logger[FINALIZER];
    this.boundary = undefined;
  }

  getStatus(): { ready: boolean; encoded: number; failed: number } {
    return { ready: this.boundary?.ready() ?? false, encoded: this.encoded, failed: this.failed };
  }

  private transform(entry: LogEntry, attempt: FinalizationAttempt): LogEntry {
    if (entry.logId !== attempt.logId || !levels.has(entry.level) || this.selected.has(entry.level) !== this.selected.has(attempt.level)) {
      throw new Error('Identity or codec selection changed');
    }
    if (!this.selected.has(entry.level)) return entry;
    if (attempt.truncated) throw new Error('Incomplete payload traversal');
    if (typeof (entry as { toJSON?: unknown }).toJSON === 'function') throw new Error('Unexpected envelope serializer');
    // Detach the header and searchable copies from application-owned values.
    const snapshot: LogEntry = JSON.parse(JSON.stringify(entry));
    const body = snapshot.context ?? {};
    if (snapshot.logId !== attempt.logId || snapshot.level !== entry.level || typeof snapshot.message !== 'string'
        || !Number.isFinite(snapshot.timestamp) || snapshot.payloadMode !== undefined
        || typeof body !== 'object' || Array.isArray(body) || '$ap' in body) {
      throw new Error('Invalid or already encoded entry');
    }
    const context: Record<string, unknown> = Object.create(null);
    for (const key of this.keys) {
      if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
      const value = body[key];
      if (value !== null && typeof value === 'object') throw new Error('Search fields must be scalar');
      context[key] = value;
    }
    const envelope = Object.freeze(encodeWith(body, this.codec!));
    context.$ap = envelope;
    const whole: LogEntry = Object.freeze({ ...snapshot, payloadMode: 'whole-v1', context: Object.freeze(context) });
    const result = this.split ? planUpload(whole, envelope, this.split) : whole;
    this.encoded++;
    return result;
  }

  private report(logger: AemeathInterface, attempt: Partial<FinalizationAttempt> & Pick<FinalizationAttempt, 'stage'>): void {
    if (this.reporting) return;
    this.reporting = true;
    try {
      const { logId, stage, level, timestamp } = attempt;
      if (level) this.failed++;
      logger.emit('payload:codec-error', { stage, logId });
      if (!logId || !level || timestamp === undefined) return;
      const log = { logId, level, timestamp, message: '[omitted:payload-codec]' };
      const info = { reason: 'no-retry', error: 'Payload codec failed during ' + stage } as const;
      const upload = logger.getPluginInstance('upload') as UploadPlugin | undefined;
      if (upload?.reportExternalDrop?.(log, info)) return;
      logger.emit('upload:drop', { log, ...info });
    } finally {
      this.reporting = false;
    }
  }
}
