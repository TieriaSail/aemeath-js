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
    // A host getter can stop the diagnostic session during a single entry.
    if (!live() || e.entryType !== type) return;
    if (!live()) return;
    const start = e.startTime;
    if (!live() || !Number.isFinite(start) || start < cutoff) return;
    switch (type) {
      case 'navigation':
        if (first) record('ttfbMs', (e.responseStart ?? NaN) - start);
        break;
      case 'paint':
        if (first && e.name === 'first-contentful-paint') record('fcpMs', start);
        break;
      case 'largest-contentful-paint':
        if (first && (lcp === undefined || lcp < start)) {
          lcp = start;
          record('lcpCandidateMs', lcp);
        }
        break;
      case 'layout-shift': {
        const value = e.value;
        if (!live() || e.hadRecentInput !== false || !live() || value === undefined || !Number.isFinite(value) || value < 0 || start < lastShift) break;
        if (!cluster || start - lastShift >= 1000 || start - firstShift >= 5000) {
          firstShift = start;
          cluster = 0;
        }
        lastShift = start;
        cluster += value;
        if (cluster > cls) { cls = cluster; record('clsMax', cls); }
        break;
      }
      case 'event': {
        const id = e.interactionId;
        if (!live() || !id || !Number.isSafeInteger(id) || id < 1) break;
        const duration = e.duration;
        if (!live() || !Number.isFinite(duration) || duration < 0 ||
            (!interactions.has(id) && interactions.size >= 200)) break;
        interactions.set(id, Math.max(interactions.get(id) ?? 0, duration));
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
            let active = false;
            const observer = new Observer(list => {
              if (!active || !live()) return;
              try {
                const entries = list.getEntries();
                if (!live()) return;
                for (const e of entries) {
                  consume(e, type);
                  if (!live()) break;
                }
              } catch { /* ignore incomplete host data */ }
            });
            const disconnect = () => { active = false; observer.disconnect(); };
            active = true;
            try {
              observer.observe({ type, buffered: true, ...(type === 'event' ? { durationThreshold: 16 } : {}) });
            } catch {
              disconnect();
              continue;
            }
            cleanup.push(disconnect);
            observed.push(type);
          } catch { /* unsupported type on this engine */ }
        }
      }
    } catch { /* preserve manual navigation */ }
  }
  return { ...api, route: () => visit('route'), capabilities: () => live() ? observed.slice() : [] };
}
