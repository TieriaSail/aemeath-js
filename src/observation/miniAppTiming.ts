// Internal input from the host adapter. One clock, one page instance, one grant.
// A host without a stable entry identity must not merge history with live events.
type Phase = 'launch' | 'route' | 'render' | 'update';
type Timing =
  | { phase: Exclude<Phase, 'update'>; totalMs: number }
  | { phase: 'update'; waitMs: number; executionMs: number; totalMs: number };

const tick = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;

export function createMiniAppTimingWindow(owner: object, permitted: () => boolean) {
  const seen = new Set<number>();
  let closed = !owner || typeof owner !== 'object';
  let reading = false;
  function close() {
    closed = true;
    seen.clear();
  }
  function live() {
    if (closed) return false;
    if (permitted() !== true) close();
    return !closed;
  }

  function accept(instance: object, sequence: number, entry: unknown): Timing | undefined {
    if (closed || reading || instance !== owner || !Number.isSafeInteger(sequence) ||
        sequence < 0 || seen.has(sequence) || seen.size >= 256) return;
    reading = true;
    try {
      if (!entry || typeof entry !== 'object') return;
      const read = (key: string): unknown => {
        if (!live()) return;
        const prop = Object.getOwnPropertyDescriptor(entry, key);
        return prop && Object.prototype.hasOwnProperty.call(prop, 'value') ? prop.value : undefined;
      };
      const phase = read('phase');
      if (phase !== 'launch' && phase !== 'route' && phase !== 'render' && phase !== 'update') return;
      const start = read('startMs');
      if (!tick(start)) return;
      const end = read('endMs');
      if (!tick(end) || end < start) return;
      let result: Timing;
      if (phase === 'update') {
        const queued = read('queuedAtMs');
        if (!tick(queued) || queued > start) return;
        result = { phase, waitMs: start - queued, executionMs: end - start, totalMs: end - queued };
      } else {
        result = { phase, totalMs: end - start };
      }
      if (!live()) return;
      seen.add(sequence);
      return result;
    } catch {
      close();
      return;
    } finally {
      reading = false;
    }
  }
  return { accept, close };
}
