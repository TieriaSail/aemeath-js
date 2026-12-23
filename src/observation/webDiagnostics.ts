import { diagnostics, type DiagnosticOptions } from './diagnostics';
import { validId } from './link';

/** Explicit map lookup. Never guess a release, download maps or pass a stack. */
export function resolveFrame<T>(frame: { release: string; asset: string; line: number; column: number },
  map: { release: string; asset: string; lookup(line: number, column: number): T }): T | undefined {
  try {
    const { release, asset, line, column } = frame;
    if (validId(release) && validId(asset) && release === map.release && asset === map.asset &&
        Number.isSafeInteger(line) && line > 0 && Number.isSafeInteger(column) && column >= 0)
      return map.lookup(line, column);
  } catch { /* retain the generated frame */ }
  return;
}

type Entry = PerformanceEntry & {
  interactionId?: number; hadRecentInput?: boolean; value?: number;
  responseStart?: number;
};
const types = ['navigation','paint','largest-contentful-paint','layout-shift','event','longtask','resource'] as const;
type WebHost = Pick<Window, 'addEventListener' | 'removeEventListener' | 'performance'> &
  { PerformanceObserver?: typeof PerformanceObserver };

export function startWebDiagnostics(options: DiagnosticOptions, host?: WebHost) {
  const { api, live, record, open, cleanup } = diagnostics(options);
  const observed: string[] = [];
  let cutoff = 0, first = true, firstShift = 0, lastShift = 0, cluster = 0, cls = 0;
  const interactions = new Map<number, number>();
  let lcp: number | undefined;
  function consume(e: Entry, type: string) {
    if (!live() || e.entryType !== type || !Number.isFinite(e.startTime) || e.startTime < cutoff) return;
    switch (type) {
      case 'navigation':
        if (first) record('ttfbMs', (e.responseStart ?? NaN) - e.startTime);
        break;
      case 'paint':
        if (first && e.name === 'first-contentful-paint') record('fcpMs', e.startTime);
        break;
      case 'largest-contentful-paint':
        if (first && (lcp === undefined || lcp < e.startTime)) {
          lcp = e.startTime;
          record('lcpCandidateMs', lcp);
        }
        break;
      case 'layout-shift': {
        const value = e.value;
        if (e.hadRecentInput !== false || value === undefined || !Number.isFinite(value) || value < 0 || e.startTime < lastShift) break;
        if (!cluster || e.startTime - lastShift >= 1000 || e.startTime - firstShift >= 5000) {
          firstShift = e.startTime;
          cluster = 0;
        }
        lastShift = e.startTime;
        cluster += value;
        if (cluster > cls) { cls = cluster; record('clsMax', cls); }
        break;
      }
      case 'event': {
        const id = e.interactionId;
        if (!id || !Number.isSafeInteger(id) || id < 1 || !Number.isFinite(e.duration) || e.duration < 0 ||
            (!interactions.has(id) && interactions.size >= 200)) break;
        interactions.set(id, Math.max(interactions.get(id) ?? 0, e.duration));
        const sorted = [...interactions.values()].sort((a, b) => b - a);
        record('inpEstimateMs', sorted[Math.floor(sorted.length / 50)]);
        break;
      }
      case 'longtask': record('longTaskMs', e.duration); break;
      case 'resource': record('resourceMs', e.duration); break;
    }
  }
  function visit(kind: 'restore' | 'route') {
    if (!live()) return;
    try {
      const at = target?.performance.now();
      if (at === undefined || !Number.isFinite(at) || at < cutoff) return;
      first = false;
      cutoff = at;
      firstShift = lastShift = cls = cluster = 0;
      interactions.clear();
      open(kind);
    } catch { /* no mixed clock fallback */ }
  }
  let target: WebHost | undefined;
  if (live()) {
    open('initial');
    try {
      target = host ?? (typeof window === 'undefined' ? undefined : window);
      const win = target;
      if (win) {
        function listen(key: string, handler: EventListener) {
          if (!live() || !win) return;
          cleanup.push(() => win.removeEventListener(key, handler));
          win.addEventListener(key, handler);
        }
        listen('pageshow', e => { if (live() && (e as PageTransitionEvent).persisted) visit('restore'); });
        listen('popstate', () => visit('route'));
        const Observer = win.PerformanceObserver;
        if (Observer) for (const type of types) {
          if (!live()) break;
          try {
            if (Observer.supportedEntryTypes && !Observer.supportedEntryTypes.includes(type)) continue;
            const observer = new Observer(list => {
              if (!live()) return;
              try { for (const e of list.getEntries()) consume(e, type); } catch { /* ignore incomplete host data */ }
            });
            cleanup.push(() => observer.disconnect());
            observer.observe({ type, buffered: true, ...(type === 'event' ? { durationThreshold: 16 } : {}) });
            observed.push(type);
          } catch { /* unsupported type on this engine */ }
        }
      }
    } catch { /* preserve manual navigation */ }
  }
  return { ...api, route: () => visit('route'), capabilities: () => live() ? observed.slice() : [] };
}
