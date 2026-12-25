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

// Third-party event adapters can retain the exact listener after removal.
// The callback they receive has no host references before install or after stop.
function delivery<T>() {
  let handle: ((event: T) => void) | undefined;
  return {
    invoke: (event: T) => handle?.(event),
    set(next?: (event: T) => void) { handle = next; },
  };
}

export function startWebDiagnostics(options: DiagnosticOptions, host?: WebHost) {
  const { api, live, record, countOverflow, open, cleanup } = diagnostics(options);
  const observed: string[] = [];
  let revision = 0, accepting = false;
  let cutoff = 0, first = true, firstShift = 0, lastShift = 0, cluster = 0, cls = 0;
  const interactions = new Map<number, number>();
  function estimateInteraction() {
    const sorted = [...interactions.values()].sort((a, b) => b - a);
    return sorted[Math.floor(sorted.length / 50)];
  }
  let lcp: number | undefined;
  function consume(e: Entry, type: string, current: () => boolean) {
    // Reading one entry may synchronously stop the collector or navigate.
    if (e.entryType !== type || !current()) return;
    const start = e.startTime;
    if (!current() || !Number.isFinite(start) || start < cutoff || start > Number.MAX_SAFE_INTEGER) return;
    const emit = (metric: string, value: number) => {
      if (current()) record(metric, value);
    };
    switch (type) {
      case 'navigation':
        if (first) emit('ttfbMs', (e.responseStart ?? NaN) - start);
        break;
      case 'paint':
        if (first && e.name === 'first-contentful-paint') emit('fcpMs', start);
        break;
      case 'largest-contentful-paint':
        if (first && (lcp === undefined || lcp < start)) {
          lcp = start;
          emit('lcpCandidateMs', lcp);
        }
        break;
      case 'layout-shift': {
        const value = e.value;
        if (!current() || e.hadRecentInput !== false || !current() || value === undefined || !Number.isFinite(value) || value < 0 ||
            value > Number.MAX_SAFE_INTEGER || start < lastShift) break;
        if (!cluster || start - lastShift >= 1000 || start - firstShift >= 5000) {
          firstShift = start;
          cluster = 0;
        }
        if (cluster + value > Number.MAX_SAFE_INTEGER) break;
        lastShift = start;
        cluster += value;
        if (cluster > cls) { cls = cluster; emit('clsMax', cls); }
        break;
      }
      case 'event': {
        const id = e.interactionId;
        if (!current() || !id || !Number.isSafeInteger(id) || id < 1) break;
        const duration = e.duration;
        if (!current() || !Number.isFinite(duration) || duration < 0 || duration > Number.MAX_SAFE_INTEGER ||
            (!interactions.has(id) && interactions.size >= 200)) break;
        interactions.set(id, Math.max(interactions.get(id) ?? 0, duration));
        // Keep admission and dropped counts exact without sorting after saturation.
        if (!countOverflow()) emit('inpEstimateMs', estimateInteraction());
        break;
      }
      case 'longtask': emit('longTaskMs', e.duration); break;
      case 'resource': emit('resourceMs', e.duration); break;
    }
  }
  function visit(kind: 'restore' | 'route') {
    if (!live()) return;
    // Retire the old visit before touching the host. A failed clock read
    // cannot make the next page inherit its predecessor's measurements.
    const owner = ++revision;
    accepting = false;
    first = false;
    firstShift = lastShift = cls = cluster = 0;
    interactions.clear();
    let at: number | undefined;
    try { at = target?.performance.now(); } catch { /* keep this visit unmeasured */ }
    if (!live() || owner !== revision) return;
    const opened = open(kind);
    if (!live() || owner !== revision || at === undefined || !Number.isFinite(at) || at < cutoff || at > Number.MAX_SAFE_INTEGER) return;
    cutoff = at;
    accepting = opened;
  }
  let target: WebHost | undefined;
  if (live()) {
    cleanup.push(() => { target = undefined; interactions.clear(); });
    accepting = open('initial');
    try {
      target = host ?? (typeof window === 'undefined' ? undefined : window);
      const win = target;
      if (win) {
        function listen(key: string, handler: EventListener) {
          if (!live() || !win) return;
          const listener = delivery<Event>();
          const release = () => {
            listener.set();
            win.removeEventListener(key, listener.invoke);
          };
          try {
            win.addEventListener(key, listener.invoke);
            if (live()) {
              listener.set(event => {
                if (!live()) return;
                try { handler(event); } catch { /* ignore a malformed host event */ }
              });
              cleanup.push(release);
              return;
            }
          } catch { /* an adapter can register a callback and then throw */ }
          try { release(); } catch { /* the callback is already inert */ }
        }
        listen('pageshow', e => { if (live() && (e as PageTransitionEvent).persisted) visit('restore'); });
        listen('popstate', () => visit('route'));
        const Observer = win.PerformanceObserver;
        if (Observer) for (const type of types) {
          if (!live()) break;
          try {
            if (Observer.supportedEntryTypes && !Observer.supportedEntryTypes.includes(type)) continue;
            const listener = delivery<PerformanceObserverEntryList>();
            const observer = new Observer(listener.invoke);
            listener.set(list => {
              if (!live() || !accepting) return;
              const owner = revision;
              const current = () => live() && owner === revision;
              try {
                const entries = list.getEntries();
                if (!current() || !Array.isArray(entries)) return;
                const length = entries.length;
                for (let i = 0; i < length && current(); i++) {
                  try {
                    const entry = entries[i];
                    if (current()) consume(entry, type, current);
                  } catch { /* skip only this entry */ }
                }
              } catch { /* ignore incomplete host data */ }
            });
            const disconnect = () => { listener.set(); observer.disconnect(); };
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
