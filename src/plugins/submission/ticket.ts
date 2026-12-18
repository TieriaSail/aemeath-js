import { ignoreAsyncResult } from '../../utils/ignoreAsyncResult';
import type { Observer } from './registry';

export interface SubmissionSnapshot {
  readonly id: string;
  readonly state: 'pending' | 'accepted' | 'merged' | 'filtered' | 'rejected';
  /** Strongest confirmed milestone for the entire submission. */
  readonly stage: 'none' | 'memory' | 'persisted' | 'delivered';
  readonly logIds: readonly string[];
  readonly ownerLogId?: string;
  readonly count: number;
  readonly mergedCount: number;
  readonly reason?: string;
  readonly retryable: boolean;
  readonly final: boolean;
}

type Listener = (result: SubmissionSnapshot) => void;

export interface SubmissionTicket {
  readonly id: string;
  readonly done: Promise<SubmissionSnapshot>;
  getSnapshot(): SubmissionSnapshot;
  /** Immediately reads the latest result. Subsequent updates run in microtasks. */
  subscribe(listener: Listener): () => void;
}

function invoke(listener: Listener, value: SubmissionSnapshot): void {
  try { ignoreAsyncResult(listener(value)); } catch { /* observers cannot affect delivery */ }
}

/** The public handle never retains the logger, the input or a closed registration. */
function channel(id: string) {
  let current: SubmissionSnapshot = Object.freeze({
    id, state: 'pending', stage: 'none', logIds: Object.freeze([]),
    count: 0, mergedCount: 0, retryable: false, final: false,
  });
  const listeners = new Set<Listener>();
  let resolve!: (value: SubmissionSnapshot) => void;
  const done = new Promise<SubmissionSnapshot>(complete => { resolve = complete; });
  const ticket: SubmissionTicket = Object.freeze({
    id, done, getSnapshot: () => current,
    subscribe(listener: Listener) {
      const call = (value: SubmissionSnapshot) => invoke(listener, value);
      if (!current.final) listeners.add(call);
      call(current);
      return () => { listeners.delete(call); };
    },
  });
  function publish(patch: Partial<SubmissionSnapshot>) {
    if (current.final) return;
    const next = current = Object.freeze({ ...current, ...patch });
    if (listeners.size) {
      const recipients = Array.from(listeners);
      void Promise.resolve().then(() => {
        for (const listener of recipients) if (listeners.has(listener)) listener(next);
        if (next.final) listeners.clear();
      });
    }
    if (next.final) resolve(next);
  }
  return { ticket, publish };
}

export class Submission {
  private readonly stream: ReturnType<typeof channel>;
  private readonly parts = new Map<string, SubmissionSnapshot['stage']>();
  private timer?: ReturnType<typeof setTimeout>;
  private disconnect?: () => void;

  constructor(id: string, private readonly release: () => void) {
    this.stream = channel(id);
  }

  get ticket(): SubmissionTicket { return this.stream.ticket; }

  start(timeout: number): void {
    this.timer = setTimeout(() => this.reject('timeout'), timeout);
  }

  bind(ids: string[], disconnect: () => void): void {
    this.disconnect = disconnect;
    for (const id of ids) this.parts.set(id, 'none');
    this.stream.publish({ logIds: Object.freeze(ids) });
  }

  private finish(patch: Partial<SubmissionSnapshot>): void {
    if (this.ticket.getSnapshot().final) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.disconnect?.();
    this.release();
    this.stream.publish({ ...patch, final: true });
  }

  filter(reason: string): void { this.finish({ state: 'filtered', reason }); }

  reject(reason: string, retryable = false): void {
    this.finish({ state: 'rejected', reason, retryable });
  }

  readonly observe: Observer = (id, owner, state, size, reason) => {
    if (state === 'uninstalled') return this.reject('upload-uninstalled');
    if (state === 'dropped') {
      if (reason === 'deduplicated') return this.filter(reason);
      return this.reject(reason ?? 'dropped');
    }
    const previous = this.parts.get(id);
    if (!previous || previous === 'delivered') return;
    const current = this.ticket.getSnapshot();
    if (state === 'remote-delivered' && previous === 'persisted') this.parts.set(id, 'delivered');
    else if (state === 'memory-only') this.parts.set(id, 'memory');
    else if (state === 'delivered' || state === 'persisted') this.parts.set(id, state);
    else if (state === 'queued' && previous === 'none') this.parts.set(id, 'memory');
    else if (state === 'deferred' && previous === 'memory') this.parts.set(id, 'none');
    else if (size <= current.count) return;

    const parts = [...this.parts.values()];
    const stage = parts.includes('none') ? 'none' : parts.includes('memory') ? 'memory'
      : parts.includes('persisted') ? 'persisted' : 'delivered';
    const single = parts.length === 1;
    const count = single ? Math.max(current.count, size, 1) : 1;
    const next: Partial<SubmissionSnapshot> = {
      state: stage === 'none' ? 'pending' : single && owner !== id ? 'merged' : 'accepted',
      stage, ownerLogId: single ? owner : undefined, count, mergedCount: count - 1,
    };
    if (stage === 'delivered') this.finish(next);
    else if (current.stage !== stage || current.count !== count || current.state !== next.state) this.stream.publish(next);
  };
}
