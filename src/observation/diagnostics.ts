import { LogLevel } from '../types';
import { generateId } from '../utils/generateId';
import { validId, type LinkV1 } from './link';
import { createTransport, type EventBatch, type EventResponse } from './receipt';
import { ObservationSession } from './session';

export type DiagnosticOptions = { mode: 'off' } | {
  mode: 'local' | 'send';
  scope: string;
  identityEpoch: number;
  policyVersion: string;
  performance?: boolean;
  allowExport?: boolean;
  sampleRate?: number;
  post?: (batch: EventBatch) => Promise<EventResponse>;
};
type State = 'off' | 'invalid' | 'forbidden' | 'not-sampled' | 'local' |
  'queued' | 'unindexed' | 'rejected' | 'ready' | 'not-loaded';
type Kind = 'initial' | 'route' | 'restore' | 'miniapp';
type Point = { visit: Kind; metric: string; value: number; view: number };

export function diagnosticState(handle?: { status(): { state: State } }): State {
  return handle?.status().state ?? 'not-loaded';
}

export function diagnostics(options: DiagnosticOptions) {
  const points: Point[] = [];
  let state: State = 'invalid';
  let session: ObservationSession | undefined;
  let visit: Kind = 'initial', view = 0, dropped = 0;
  let collect = false, allowExport = false;
  let transport: ReturnType<typeof createTransport> | undefined;
  const lifetime = { stopped: false };
  let pending: { logId: string; level: LogLevel; timestamp: number; message: string;
    context: { link: LinkV1; metrics: Point[] } } | undefined;
  let running = false, retryDelay = 0;
  let retryStart: number | undefined;
  let cancelWait: (() => void) | undefined;
  function nowMs(): number | undefined {
    try {
      const now = Date.now();
      if (Number.isSafeInteger(now) && now >= 0) return now;
    } catch { /* wait for a usable clock */ }
    return undefined;
  }
  const cleanup: (() => void)[] = [];
  const stop = () => {
    lifetime.stopped = true;
    collect = allowExport = false;
    session?.destroy();
    session = transport = pending = undefined;
    points.length = dropped = view = 0;
    state = 'forbidden';
    cancelWait?.();
    cancelWait = retryStart = undefined;
    retryDelay = 0;
    for (const release of cleanup.splice(0)) {
      try { release(); } catch { /* a detached host may already be gone */ }
    }
  };
  try {
    const data = Object.getOwnPropertyDescriptors(options);
    const get = (key: string) => Object.getOwnPropertyDescriptor(data, key)?.value?.value;
    const mode = get('mode');
    if (mode === 'off') state = 'off';
    else if ((mode === 'local' || mode === 'send') &&
        ['performance','allowExport'].every(k => !(k in data) || typeof get(k) === 'boolean') &&
        (!('sampleRate' in data) || typeof get('sampleRate') === 'number') &&
        (mode === 'local' || typeof get('post') === 'function')) {
      const current = new ObservationSession({ scope: get('scope'), identityEpoch: get('identityEpoch'),
        sampleRate: get('sampleRate') });
      if (current.authorize({ mode, policyVersion: get('policyVersion') })) {
        session = current;
        if (!current.status().sampled) state = 'not-sampled';
        else {
          allowExport = get('allowExport') === true;
          collect = get('performance') === true;
          if (mode === 'send') transport = createTransport(get('post'), lifetime);
          state = mode === 'send' ? 'ready' : 'local';
        }
      }
    }
  } catch { state = 'invalid'; }

  const live = () => collect && !!session;
  function open(next: Kind): boolean {
    if (!live()) return false;
    try {
      if (!session?.startView(next) || !live()) return false;
      visit = next;
      view++;
      return true;
    } catch { stop(); return false; }
  }
  // Count an eligible overflow even if we skip computing its aggregate.
  function countOverflow() {
    if (points.length < 128) return false;
    dropped++;
    return true;
  }
  function record(metric: string, value: number) {
    if (!live() || !view || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) return;
    if (!countOverflow()) points.push({ metric, value, visit, view });
  }
  const status = () => ({ version: 1 as const, state, performance: live(), count: points.length, dropped });
  // Only submit one fixed diagnostic event at a time. Durable receipt != search visibility.
  async function send() {
    if (!transport || running || !session) return status();
    running = true;
    try {
      if (retryDelay > 0) {
        const now = nowMs();
        if (now === undefined || !session) return status();
        // Never compare deadlines across a reset or release a retry early.
        if (retryStart === undefined || now < retryStart) retryStart = now;
        if (now - retryStart < retryDelay) return status();
        retryDelay = 0;
      }
      if (!pending) {
        const link = session.forLog();
        if (!link) return status();
        const logId = generateId();
        if (!validId(logId) || !transport) return status();
        pending = { logId, level: LogLevel.INFO, timestamp: link.occurredAtMs,
          message: 'aemeath.diagnostic.v1', context: { link, metrics: points.map(p => ({ ...p })) } };
      }
      const requestId = generateId();
      if (!transport || !pending) return status();
      state = 'queued';
      // The adapter receives a fresh, disposable copy on every attempt.
      const { link, metrics } = pending.context;
      const attempt = { ...pending, requestId, context: { link: { ...link }, metrics: metrics.map(p => ({ ...p })) } };
      if (!transport || !session) return status();
      // Install the local cancellation before post(), which can itself call stop().
      const stopped = new Promise<undefined>(resolve => { cancelWait = () => resolve(undefined); });
      const result = await Promise.race([transport(attempt), stopped]);
      if (!session || !result) return status();
      if (result.success || result.shouldRetry === false) {
        state = result.success ? 'unindexed' : 'rejected';
        pending = undefined;
      } else if (result.retryAfterMs) {
        const start = nowMs();
        if (!session) return status();
        retryDelay = result.retryAfterMs;
        retryStart = start;
      }
    } catch { /* retain original pending item for an explicit retry */ }
    finally { cancelWait = undefined; running = false; }
    return status();
  }
  const api = {
    status, send, stop,
    exportJSON: () => {
      if (!allowExport) return;
      // Shadow serializers installed by other libraries on Object or Array.
      const copy = points.map(p => Object.assign(Object.create(null), p));
      Object.defineProperty(copy, 'toJSON', { value: undefined });
      return JSON.stringify(Object.assign(Object.create(null), { sdk: 'aemeath', algorithm: 1, ...status(), points: copy }));
    },
    snapshot: () => session?.snapshot(),
  };
  return { api, open, live, record, countOverflow, cleanup };
}
