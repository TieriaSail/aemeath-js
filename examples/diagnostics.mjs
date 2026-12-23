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
