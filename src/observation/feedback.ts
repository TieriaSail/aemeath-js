import { projectionJSON } from './projectionJSON';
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

// A peer can retain its reader long after detach. Neither callback should
// keep the borrowed session or the replacement connection reachable.
function connection(snapshot: () => LinkV1 | undefined, retired: () => void) {
  let owner: { snapshot: typeof snapshot; retired: typeof retired; release?: () => void } | undefined =
    { snapshot, retired };
  function disconnect() {
    const old = owner;
    owner = undefined;
    old?.retired();
    try { old?.release?.(); } catch { /* local feedback remains usable */ }
  }
  function read() {
    const link = owner?.snapshot();
    return owner ? link : undefined;
  }
  function register(release: () => void) {
    if (typeof release !== 'function') { disconnect(); return false; }
    if (!owner) { release(); return false; }
    owner.release = release;
    return true;
  }
  return { read, disconnect, register };
}

/** Borrows the session. No listener, clock, logger or recorder is installed by this adapter. */
export function createFeedbackIndex(source: { snapshot(): unknown }, access: FeedbackAccess) {
  const points = new Map<string, FeedbackPoint>();
  let provider: typeof source | undefined = source;
  let rights: FeedbackAccess | undefined = access;
  let owner: LinkV1 | undefined;
  let closed = false, reading = false, switching = false;
  let detach: (() => void) | undefined;

  function dispose() {
    if (closed) return;
    closed = true;
    provider = rights = undefined;
    points.clear();
    owner = undefined;
    detach?.();
  }

  function granted(): boolean {
    try {
      if (!closed && rights?.allowed() === true) return !closed;
    } catch { /* a failed permission read ends this lease */ }
    dispose();
    return false;
  }

  function current(exporting = false, prepare?: () => void) {
    if (closed || reading) return;
    reading = true;
    function permitted() {
      if (!granted()) return false;
      if (!exporting) return true;
      const permittedExport = rights?.allowExport() === true;
      // Export approval and the lifetime of the underlying link are independent.
      return granted() && permittedExport;
    }
    try {
      if (!permitted()) return;
      if (prepare) {
        prepare();
        if (!granted()) return;
      }
      const link = readLink(provider?.snapshot());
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
      const peer = connection(current, () => { detach = undefined; });
      detach = peer.disconnect;
      try {
        if (!peer.register(port.connect(peer.read))) return;
        // Registration can synchronously replace, pause or destroy the session.
        if (!current() || detach !== peer.disconnect) { peer.disconnect(); return; }
        return peer.disconnect;
      } catch { peer.disconnect(); return; }
    } catch { return; } // The peer may expose a throwing version accessor.
    finally { switching = false; }
  }

  return {
    attach, dispose,
    /** A completion carries the original view and time, plus an optional observedViewId. */
    mark(id: string, origin?: LinkV1, recordingId?: string): boolean {
      if (!validId(id) || (recordingId !== undefined && !validId(recordingId)) ||
          points.has(id) || points.size >= 128) return false;
      // Read caller-provided data before the final session check. Its
      // descriptors may synchronously revoke permission or change identity.
      const explicit = arguments.length !== 1;
      let completion: LinkV1 | undefined;
      const now = current(false, explicit ? () => { completion = readLink(origin); } : undefined);
      if (!now) return false;
      const link = explicit ? completion : now;
      if (!link || !Object.prototype.hasOwnProperty.call(link, 'viewId') ||
          !matches(now, link) || link.clockEpoch > now.clockEpoch ||
          (link.clockEpoch === now.clockEpoch && link.elapsedMs > now.elapsedMs) ||
          closed || points.has(id) || points.size >= 128) return false;
      points.set(id, { id, link, ...(recordingId ? { recordingId } : {}) });
      return true;
    },
    exportJSON(): string | undefined {
      return current(true) ? projectionJSON({ version: 1, kind: 'feedback', points: [...points.values()] }) : undefined;
    },
  };
}
