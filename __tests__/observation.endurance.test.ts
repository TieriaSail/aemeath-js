import { expect, it, vi } from 'vitest';
import { createFeedbackIndex, ObservationSession, type LinkV1 } from '../src/observation';

const access = { allowed: () => true, allowExport: () => true };
const options = { scope: 'demo', identityEpoch: 1, grant: { mode: 'send', policyVersion: 'p' } } as const;
const key = '__AEMEATH_EARLY_OBSERVATION__';
type Bridge = { capture(token: object): void; take(token: object): LinkV1 | undefined };

it.each(['take', 'capture', 'during capture', 'during take'] as const)(
  'invalidates a retained early bridge on detach: %s', when => {
    let interrupt: (() => void) | undefined;
    const s = new ObservationSession({ ...options, wall: () => { interrupt?.(); return 10; } });
    const off = s.attachEarly();
    const bridge: Bridge = Object.getOwnPropertyDescriptor(window, key)!.value;
    try {
      const token = {};
      if (when === 'during capture') interrupt = off;
      if (when !== 'capture') bridge.capture(token);
      if (when === 'during take') interrupt = off;
      else off();
      if (when === 'capture') bridge.capture(token);
      expect(bridge.take(token)).toBeUndefined();
      expect(s.status().budget.logs).toBe(when === 'capture' ? 0 : 1);
      expect(Object.getOwnPropertyDescriptor(window, key)).toBeUndefined();
    } finally { off(); s.destroy(); }
  });

it('keeps a replacement bridge live when a retired owner is detached twice', () => {
  const a = new ObservationSession(options), b = new ObservationSession(options);
  const off = a.attachEarly();
  off();
  const release = b.attachEarly();
  try {
    const bridge: Bridge = Object.getOwnPropertyDescriptor(window, key)!.value;
    off();
    const token = {};
    bridge.capture(token);
    expect(bridge.take(token)?.sessionId).toBe(b.snapshot()?.sessionId);
    expect(bridge.take(token)).toBeUndefined();
  } finally { release(); a.destroy(); b.destroy(); }
});

it.each(['pause', 'identity', 'destroy'] as const)('rejects a peer if connect changes the session: %s', reason => {
  const session = new ObservationSession(options);
  session.startView('list');
  const index = createFeedbackIndex(session, access);
  const release = vi.fn();
  let late!: () => LinkV1 | undefined;
  const detach = index.attach({ version: 1, connect(read) {
    late = read;
    if (reason === 'identity') {
      session.changeIdentity(2);
      session.authorize(options.grant);
    } else session[reason]();
    return release;
  } });
  try {
    expect(detach).toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
    expect(late()).toBeUndefined();
  } finally { index.dispose(); session.destroy(); }
});

it.each(['revoke', 'rotate'] as const)('checks the current session after decoding a completion: %s', fault => {
  const session = new ObservationSession(options);
  session.startView('list');
  let allowed = true;
  const index = createFeedbackIndex(session, { ...access, allowed: () => allowed });
  const release = vi.fn();
  index.attach({ version: 1, connect: () => release });
  const origin = new Proxy(session.snapshot()!, { getOwnPropertyDescriptor(target, prop) {
    if (prop === 'version') {
      if (fault === 'revoke') allowed = false;
      else session.authorize(options.grant);
    }
    return Reflect.getOwnPropertyDescriptor(target, prop);
  } });
  try {
    expect(index.mark('case', origin)).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    allowed = true;
    expect(index.exportJSON()).toBeUndefined();
  } finally { index.dispose(); session.destroy(); }
});

it.each(['logs', 'samples', 'resources'] as const)('counts %s without running an inherited serializer', kind => {
  const s = new ObservationSession({ ...options, budget: { sessionBytes: 300 } });
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON');
  let invoked = 0, result: unknown;
  try {
    Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, value() { invoked++; return ''; } });
    result = kind === 'logs' ? [s.forLog(), s.forLog()].filter(Boolean).length :
      kind === 'samples' ? s.startDuration('work') : s.startResource();
  } finally {
    if (previous) Object.defineProperty(Object.prototype, 'toJSON', previous);
    else Reflect.deleteProperty(Object.prototype, 'toJSON');
    s.destroy();
  }
  expect(invoked).toBe(0);
  if (kind === 'logs') expect(result).toBe(1);
  else expect(result).toBeUndefined();
});
