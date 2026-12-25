import assert from 'node:assert/strict';
import { startWebDiagnostics } from 'aemeath-js/observation';
import mini from 'aemeath-js/diagnostics';
const options = { mode: 'local', scope: 'demo', identityEpoch: 1, policyVersion: 'p1',
  performance: true, allowExport: true };
const web = startWebDiagnostics(options);
const page = {};
const d = mini.startMiniDiagnostics(options, { getPerformance: () => ({}) }, page, 1);
d.update(page, { updateProcessId: 1, pendingStartTimestamp: 4, updateStartTimestamp: 8, updateEndTimestamp: 10 });
assert.deepEqual(JSON.parse(d.exportJSON()).points.map(p => p.value), [4,2]);
assert.equal(JSON.parse(web.exportJSON()).state, 'local');
web.stop();
d.stop();

// Simulate two router commits. Report timings only with a usable visit boundary.
let deliver, time = NaN;
class Observer {
  static supportedEntryTypes = ['resource'];
  constructor(callback) {
    deliver = duration => callback({ getEntries: () => [{ entryType:'resource',startTime:15,duration }] });
  }
  observe() {}
  disconnect() {}
}
const host = Object.assign(new EventTarget(), { PerformanceObserver:Observer, performance:{ now:() => time } });
const visits = startWebDiagnostics(options, host);
visits.route();
deliver(30);
time = 10;
visits.route();
deliver(20);
assert.deepEqual(JSON.parse(visits.exportJSON()).points.map(p => p.value), [20]);
visits.stop();

// A busy service can ask the caller to wait. A second call during the wait
// keeps the pending event without contacting the transport again.
let attempts = 0;
const remote = startWebDiagnostics({ ...options, mode: 'send', performance: false,
  post: async () => {
    attempts++;
    return { status: 503, retryAfterMs: 60000 };
  } });
assert.equal((await remote.send()).state, 'queued');
await remote.send();
assert.equal(attempts, 1);
remote.stop();
assert.equal((await remote.send()).state, 'forbidden');

// Two independent collectors can share a host. Stopping one leaves the other active.
const panes = [startWebDiagnostics(options), startWebDiagnostics(options)];
panes[0].stop();
assert.equal(panes[0].status().state, 'forbidden');
assert.equal(panes[1].status().state, 'local');
panes[1].stop();

// Unmount while waiting for a receipt. The application still owns network cancellation.
let settle;
const blocked = startWebDiagnostics({ ...options, mode: 'send',
  post: () => new Promise(resolve => { settle = resolve; }) });
const waiting = blocked.send();
blocked.stop();
assert.equal((await waiting).state, 'forbidden');
settle({ status: 503 });
