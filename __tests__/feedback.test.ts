import { expect, it, vi } from 'vitest';
import { createFeedbackIndex, ObservationSession, type LinkV1 } from '../src/observation';

const yes = () => true;
const access = { allowed:yes, allowExport:yes };
function setup() {
  let id = 0, now = 0;
  const session = new ObservationSession({ scope:'demo', identityEpoch:1, grant:{ mode:'send', policyVersion:'p' },
    id:() => 'i' + ++id, wall:() => 1000 + now, monotonic:() => now });
  const visit = session.startView('same')!;
  return { session, visit, advance() { now += 10; } };
}

it('preserves origin and observed view without exporting free text or allowing duplicate feedback IDs', () => {
  const { session, visit, advance } = setup();
  const index = createFeedbackIndex(session,access);
  const request = session.startAction('load')!.request()!;
  advance();
  const next = session.startView('same')!;
  const link = request.completion()!;
  expect(index.mark('case-1', { ...link, extra:'PRIVATE' } as LinkV1)).toBe(true);
  expect(index.mark('case-1')).toBe(false);
  expect(index.mark('case-2', { ...link, runtimeId:'foreign' })).toBe(false);
  expect(index.mark('case-3', { ...link, elapsedMs:999 })).toBe(false);
  const file = index.exportJSON()!;
  expect(file).not.toContain('PRIVATE');
  expect(JSON.parse(file).points[0].link).toMatchObject({ viewId:visit.link.viewId,
    observedViewId:next.link.viewId, resourceId:request.link.resourceId });
  session.changeIdentity(2);
  expect(index.exportJSON()).toBeUndefined();
});
it('makes late callbacks inert after replacement, throw or detach without destroying the borrowed session', () => {
  const { session } = setup();
  const index = createFeedbackIndex(session,access);
  const reads: (() => LinkV1 | undefined)[] = [];
  const release = vi.fn(() => { throw Error('cleanup'); });
  const port = { version:1 as const, connect(read: () => LinkV1 | undefined) { reads.push(read); return release; } };
  const first = index.attach(port)!;
  expect(reads[0]()).toBeDefined();
  index.attach(port);
  first();
  expect(reads[0]()).toBeUndefined();
  expect(reads[1]()).toBeDefined();
  expect(index.attach({ version:1, connect(read) { reads.push(read); throw Error(); } })).toBeUndefined();
  expect(reads[2]()).toBeUndefined();
  expect(release).toHaveBeenCalledTimes(2);
  expect(index.mark('still-here')).toBe(true);
  index.dispose();
  expect(session.snapshot()).toBeDefined();
});
it('isolates missing, denied, throwing and incompatible peers', () => {
  const snapshot = vi.fn();
  const denied = createFeedbackIndex({ snapshot }, { ...access, allowed:() => false });
  expect(denied.mark('case')).toBe(false);
  expect(snapshot).not.toHaveBeenCalled();
  const { session } = setup();
  const index = createFeedbackIndex(session,{...access,allowExport:() => false});
  const connect = vi.fn();
  expect(index.attach()).toBeUndefined();
  expect(index.attach({version:2 as 1,connect})).toBeUndefined();
  expect(connect).not.toHaveBeenCalled();
  expect(index.mark('local')).toBe(true);
  expect(index.exportJSON()).toBeUndefined();
  session.destroy();
  expect(index.mark('closed')).toBe(false);
  expect(createFeedbackIndex({ snapshot() { throw Error(); } },access).exportJSON()).toBeUndefined();
});

it('never attributes an unavailable completion to the current view', () => {
  const { session } = setup();
  const index = createFeedbackIndex(session,access);
  expect(index.mark('lost',undefined)).toBe(false);
  expect(index.mark('current')).toBe(true);
  expect(JSON.parse(index.exportJSON()!).points.map((p:{ id:string }) => p.id)).toEqual(['current']);
});

it('isolates a throwing peer version getter from the borrowed session', () => {
  const { session } = setup();
  const index = createFeedbackIndex(session,access);
  const broken = { get version(): 1 { throw Error('peer unavailable'); }, connect:vi.fn() };
  expect(index.attach(broken)).toBeUndefined();
  expect(broken.connect).not.toHaveBeenCalled();
  expect(index.mark('local')).toBe(true);
});

it.each(['link', 'export'])('rechecks %s permission after a borrowed read', revoked => {
  const { session } = setup();
  let allowed = true, exporting = true, revoke = false;
  const index = createFeedbackIndex({ snapshot() {
    if (revoke) {
      if (revoked === 'link') allowed = false;
      else exporting = false;
    }
    return session.snapshot();
  } },{ allowed:() => allowed, allowExport:() => exporting });
  expect(index.mark('before')).toBe(true);
  revoke = true;
  expect(index.exportJSON()).toBeUndefined();
  revoke = false;
  allowed = exporting = true;
  expect(!!index.exportJSON()).toBe(revoked === 'export');
});

it.each([true, false])('retires the index when the final export check withdraws access (export %s)', permit => {
  const { session } = setup();
  let allowed = true, exports = 0;
  const release = vi.fn();
  const index = createFeedbackIndex(session, {
    allowed: () => allowed,
    allowExport() {
      if (++exports === 2) { allowed = false; return permit; }
      return true;
    },
  });
  expect(index.attach({ version:1, connect:() => release })).toBeTypeOf('function');
  expect(index.mark('before')).toBe(true);
  expect(index.exportJSON()).toBeUndefined();
  expect(release).toHaveBeenCalledTimes(1);
  allowed = true;
  expect(index.exportJSON()).toBeUndefined();
  expect(session.snapshot()).toBeDefined();
});

it('stops before a borrowed read when the export check withdraws access', () => {
  const { session } = setup();
  let allowed = true;
  const snapshot = vi.fn(session.snapshot);
  const index = createFeedbackIndex({ snapshot }, {
    allowed:() => allowed, allowExport() { allowed = false; return true; },
  });
  expect(index.exportJSON()).toBeUndefined();
  expect(snapshot).not.toHaveBeenCalled();
});

it('releases a peer that withdraws access during connect and ignores its late read', () => {
  const { session } = setup();
  let allowed = true, late!: () => LinkV1 | undefined;
  const release = vi.fn();
  const index = createFeedbackIndex(session, { ...access, allowed:() => allowed });
  const detach = index.attach({ version:1, connect(read) {
    late = read;
    allowed = false;
    return release;
  } });
  expect(detach).toBeUndefined();
  expect(release).toHaveBeenCalledTimes(1);
  allowed = true;
  expect(late()).toBeUndefined();
  expect(index.mark('old')).toBe(false);
  expect(session.snapshot()).toBeDefined();
});
