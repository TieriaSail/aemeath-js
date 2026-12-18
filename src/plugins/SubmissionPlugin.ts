import { SUBMIT, type SubmissionHost, type SubmissionTrace } from '../core/submission';
import type { AemeathInterface, AemeathPlugin, LogEntry, LogLevel, LogOptions } from '../types';
import { generateId } from '../utils/generateId';
import { getSdkSplitId, hasCompleteSplits } from '../utils/splitIdentity';
import { WATCH, type SubmissionUpload } from './submission/registry';
import { Submission, type SubmissionTicket } from './submission/ticket';

export type { SubmissionTicket, SubmissionSnapshot } from './submission/ticket';
export type SubmissionLevel = `${LogLevel}`;
export interface SubmissionOptions {
  /** Observation deadline in milliseconds. Expiry does not cancel an upload. Default 60000. */
  timeoutMs?: number;
  /** Active tickets per instance. Default 256. */
  maxPending?: number;
}

function limit(value: number | undefined, fallback: number, maximum: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}

// A plugin may transform a body, but must not substitute another pending ID,
// silently lose siblings or turn one ticket into unrelated deliveries.
function identity(entries: readonly LogEntry[], id?: string) {
  if (!id || !entries.length || !hasCompleteSplits(entries)) return;
  const ids = entries.map(entry => entry.logId);
  const splitId = getSdkSplitId(entries[0]!);
  if (splitId === undefined) {
    if (ids.length !== 1 || ids[0] !== id) return;
  } else if (entries.some((entry, index) =>
    getSdkSplitId(entry) !== id || ids[index] !== id + '-' + Number(entry.tags?.splitIndex))) return;
  return { ids, splitId };
}

/** Opt-in per-call observation. No automatic installation or upload configuration. */
export class SubmissionPlugin implements AemeathPlugin {
  readonly name = 'submission';
  readonly version = '1.0.0';
  private host?: AemeathInterface & Partial<SubmissionHost>;
  private readonly pending = new Set<Submission>();
  private readonly timeoutMs: number;
  private readonly maxPending: number;

  constructor(options: SubmissionOptions = {}) {
    this.timeoutMs = limit(options.timeoutMs, 60_000, 86_400_000);
    this.maxPending = limit(options.maxPending, 256, 4096);
  }

  install(host: AemeathInterface): void { this.host = host; }

  uninstall(): void {
    this.host = undefined;
    for (const submission of this.pending) submission.reject('uninstalled');
  }

  submit(level: SubmissionLevel, message: string, options?: LogOptions): SubmissionTicket {
    const submission = new Submission(generateId(), () => this.pending.delete(submission));
    const { ticket } = submission;
    const host = this.host;
    if (!host?.[SUBMIT]) submission.reject('unavailable', true);
    else if (this.pending.size >= this.maxPending) submission.reject('pending-limit', true);
    else if (typeof message !== 'string' || !['debug', 'info', 'track', 'warn', 'error'].includes(level)) {
      submission.reject('invalid-input');
    } else {
      this.pending.add(submission);
      try {
        const upload = host.getPluginInstance('upload') as (AemeathPlugin & Partial<SubmissionUpload>) | undefined;
        if (!upload?.[WATCH]) {
          submission.reject('upload-unavailable', true);
          return ticket;
        }
        submission.start(this.timeoutMs);
        let prepared = false;
        const trace: SubmissionTrace = {
          prepare: entries => {
            const group = identity(entries, trace.originalId);
            if (!group) {
              submission.reject('invalid-identity');
              return false;
            }
            if (ticket.getSnapshot().final || this.host !== host || host.getPluginInstance('upload') !== upload) {
              submission.reject('pipeline-changed');
              return false;
            }
            const result = upload[WATCH]!(group.ids, group.splitId, submission.observe);
            if (typeof result === 'string') {
              submission.reject(result, result === 'queue-overflow' || result === 'upload-unavailable');
              return false;
            }
            if (ticket.getSnapshot().final) {
              result();
              return false;
            }
            submission.bind(group.ids, result);
            prepared = true;
            return true;
          },
        };
        host[SUBMIT](this, trace, level as LogLevel, message, options);
        if (!prepared) {
          if (trace.filteredBy === 'payload-sanitize') submission.reject('payload-sanitize');
          else if (trace.filteredBy !== undefined) submission.filter(trace.filteredBy);
          else submission.reject('pipeline-failed');
        }
      } catch { submission.reject('pipeline-failed'); }
    }
    return ticket;
  }
}
