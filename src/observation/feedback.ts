import { readLink, validId, type LinkV1 } from './link';

export interface FeedbackAccess {
  allowed(): boolean;
  allowExport(): boolean;
}
export interface RecordingPort {
  readonly version: 1;
  connect(read: () => LinkV1 | undefined): () => void;
}
interface FeedbackPoint {
  id: string;
  link: LinkV1;
  recordingId?: string;
}

function matches(a: LinkV1, b: LinkV1) {
  return a.scope === b.scope && a.identityEpoch === b.identityEpoch && a.policyVersion === b.policyVersion &&
    a.sessionId === b.sessionId && a.runtimeId === b.runtimeId;
}

/** Borrows the session. No listener, clock, logger or recorder is installed by this adapter. */
export function createFeedbackIndex(source: { snapshot(): unknown }, access: FeedbackAccess) {
  const points = new Map<string, FeedbackPoint>();
  let owner: LinkV1 | undefined;
  let closed = false, reading = false, switching = false;
  let detach: (() => void) | undefined;

  function dispose() {
    if (closed) return;
    closed = true;
    points.clear();
    owner = undefined;
    detach?.();
  }

  function granted(): boolean {
    try {
      if (!closed && access.allowed() === true) return !closed;
    } catch { /* a failed permission read ends this lease */ }
    dispose();
    return false;
  }

  function current(exporting = false) {
    if (closed || reading) return;
    reading = true;
    function permitted() {
      if (!granted()) return false;
      if (!exporting) return true;
      const permittedExport = access.allowExport() === true;
      // Export approval and the lifetime of the underlying link are independent.
      return granted() && permittedExport;
    }
    try {
      if (!permitted()) return;
      const link = readLink(source.snapshot());
      // A borrowed provider can change consent synchronously.
      if (!permitted()) return;
      if (!link || (owner && !matches(owner, link))) {
        if (owner) dispose();
        return;
      }
      owner = link;
      return link;
    } catch { dispose(); return; }
    finally { reading = false; }
  }

  function attach(port?: RecordingPort) {
    if (closed || switching) return;
    switching = true;
    try {
      detach?.();
      if (closed || !port || port.version !== 1 || !current()) return;
      let active = true;
      let release: (() => void) | undefined;
      const disconnect = () => {
        if (!active) return;
        active = false;
        if (detach === disconnect) detach = undefined;
        try { release?.(); } catch { /* remote cleanup cannot stop local diagnostics */ }
      };
      detach = disconnect;
      try {
        release = port.connect(() => {
          if (!active) return;
          const link = current();
          return active ? link : undefined;
        });
        if (!active || closed) {
          if (typeof release === 'function') release();
          return;
        }
        if (typeof release !== 'function') { disconnect(); return; }
        // The peer may complete registration after the host withdrew access.
        if (!granted() || !active) return;
        return disconnect;
      } catch { disconnect(); return; }
    } catch { return; } // The peer may expose a throwing version accessor.
    finally { switching = false; }
  }

  return {
    attach, dispose,
    /** A completion carries the original view and time, plus an optional observedViewId. */
    mark(id: string, origin?: LinkV1, recordingId?: string): boolean {
      if (!validId(id) || (recordingId !== undefined && !validId(recordingId)) ||
          points.has(id) || points.size >= 128) return false;
      const now = current();
      if (!now) return false;
      // A missing completion must not silently become the current visit.
      const link = arguments.length === 1 ? now : readLink(origin);
      if (!link?.viewId || !matches(now, link) || link.clockEpoch > now.clockEpoch ||
          (link.clockEpoch === now.clockEpoch && link.elapsedMs > now.elapsedMs) ||
          closed || points.has(id) || points.size >= 128) return false;
      points.set(id, { id, link, ...(recordingId ? { recordingId } : {}) });
      return true;
    },
    exportJSON(): string | undefined {
      return current(true) ? JSON.stringify({ version: 1, kind: 'feedback', points: [...points.values()] }) : undefined;
    },
  };
}
