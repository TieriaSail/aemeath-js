import { diagnostics, type DiagnosticOptions } from './diagnostics';
import { createMiniAppTimingWindow } from './miniAppTiming';

interface List { getEntries(): readonly unknown[] }
interface WeChat {
  getPerformance(): {
    getEntries?(): readonly unknown[];
    createObserver?(callback: (items: List) => void): {
      observe(options: { entryTypes: ('navigation' | 'render')[] }): void;
      disconnect(): void;
    };
  };
}
const tick = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

export function startMiniDiagnostics(options: DiagnosticOptions, wx: WeChat,
  page: object, pageId: number) {
  const { api, live, open, record, cleanup } = diagnostics(options);
  // Descriptors and array-like host objects may synchronously stop this session.
  const field = (o: unknown, key: string) => live() && o && typeof o === 'object'
    ? Object.getOwnPropertyDescriptor(o, key)?.value : undefined;
  const seen = new Set<string>();
  // Match the nth history occurrence only with the nth live occurrence.
  // An identical duration within a single stream is not a duplicate.
  const copies = [new Map<string, number>(), new Map<string, number>()];
  cleanup.push(() => { seen.clear(); copies.forEach(map => map.clear()); });
  let history = false, observing = false, invalid = 0;
  const owner = !!page && typeof page === 'object' && Number.isSafeInteger(pageId) && pageId >= 0;
  let currentPage = owner && live() ? page : undefined;
  let timing = currentPage && createMiniAppTimingWindow(currentPage, live);
  cleanup.push(() => {
    timing?.close();
    timing = currentPage = undefined;
  });
  function capture(key: string, entry: object) {
    if (!currentPage || !timing || seen.has(key) || !live()) return;
    const next = timing.accept(currentPage, seen.size, entry);
    if (!next) { invalid++; return; }
    seen.add(key);
    if (next.phase === 'update') {
      record('updateWaitMs', next.waitMs);
      record('updateExecutionMs', next.executionMs);
    } else record(next.phase + 'Ms', next.totalMs);
  }
  function entry(item: unknown, source: 0 | 1) {
    if (field(item, 'pageId') !== pageId) return;
    const name = field(item, 'name'), type = field(item, 'entryType');
    const phase = type === 'render' && name === 'firstRender' ? 'render' :
      type === 'navigation' && name === 'appLaunch' ? 'launch' :
      type === 'navigation' && name === 'route' ? 'route' : undefined;
    if (!phase) return;
    const startMs = field(item, 'startTime'), duration = field(item, 'duration');
    if (!live()) return;
    if (!tick(startMs) || !tick(duration)) { invalid++; return; }
    if (seen.size >= 256 || startMs + duration > Number.MAX_SAFE_INTEGER) { invalid++; return; }
    const signature = [phase, startMs, duration].join(':');
    const occurrence = copies[source].get(signature) ?? 0;
    copies[source].set(signature, occurrence + 1);
    capture(signature + ':' + occurrence, { phase, startMs, endMs: startMs + duration });
  }
  function read(list: readonly unknown[], source: 0 | 1) {
    for (let i = 0; i < 1024 && live() && i < list.length; i++) {
      if (!live()) return;
      try { entry(list[i], source); } catch { if (live()) invalid++; }
    }
  }
  if (live() && owner) {
    open('miniapp');
    try {
      const perf = wx.getPerformance();
      try {
        let active = false;
        const observer = perf.createObserver?.(list => {
          try { if (active && live()) read(list.getEntries(), 1); } catch { invalid++; }
        });
        if (observer) {
          const disconnect = () => { active = false; observer.disconnect(); };
          active = true;
          try {
            observer.observe({ entryTypes: ['navigation','render'] });
            observing = true;
            cleanup.push(disconnect);
          } finally {
            // A partial subscription can still deliver after observe throws.
            if (!observing) disconnect();
          }
        }
      } catch { /* history is still independent */ }
      if (live() && perf.getEntries) {
        read(perf.getEntries(), 0);
        history = true;
      }
    } catch { /* explicit host forwarding still works */ }
  }
  return { ...api,
    capabilities: () => ({ owner, history, observing: live() && observing, invalid, updates: 'forward-only' as const }),
    // The app owns the exclusive listener. No probe, replacement or restoration.
    update(instance: object, data: unknown) {
      if (!live() || !currentPage || instance !== currentPage) return;
      try {
        const id = field(data, 'updateProcessId');
        if (!live()) return;
        if (!Number.isSafeInteger(id) || id < 0) { invalid++; return; }
        capture('u:' + id, { phase: 'update', queuedAtMs: field(data, 'pendingStartTimestamp'),
          startMs: field(data, 'updateStartTimestamp'), endMs: field(data, 'updateEndTimestamp') });
      } catch { invalid++; }
    },
  };
}
