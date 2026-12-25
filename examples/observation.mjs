// Run from the source checkout with npm run example:observation.
// 在源码目录运行 npm run example:observation。所有回执均在内存模拟。
import assert from 'node:assert/strict';
import { AemeathLogger, LogLevelEnum } from 'aemeath-js';
import { createFeedbackIndex, ObservationSession, ObservationPlugin, eventTransport } from 'aemeath-js/observation';

const session = new ObservationSession({ scope: 'demo', identityEpoch: 1, automaticActions: ['play'] });
const logger = new AemeathLogger({ enableConsole: false });
const entries = [];
logger.on('log', entry => { entries.push(entry); });
logger.use(new ObservationPlugin(session.forLog));
try {
  // Existing logging and caller context survive without observation permission.
  logger.info('before');
  assert.equal(entries[0].context?.link, undefined);
  assert.equal(session.startView('player'), undefined);
  assert.ok(session.authorize({ mode: 'send', policyVersion: 'p1' }));
  const page = session.startView('player');
  logger.info('ready');
  assert.equal(entries[1].context.link.viewId, page.link.viewId);
  logger.info('application', { context: { link: 'owned' } });
  assert.equal(entries[2].context.link, 'owned');

  // A UI adapter and the business handler can share the same event.
  const click = {};
  const play = session.autoAction('play', click);
  assert.equal(play, session.startAction('play', click));
  const first = play.request();
  const second = play.request();
  assert.notEqual(first.link.resourceId, second.link.resourceId);
  assert.equal(first.link.actionId, second.link.actionId);
  const measurement = play.end('success');
  assert.equal(play.end('failure'), undefined);
  assert.ok(session.startDuration('decode').end().sampleId);
  const next = session.startView('details');
  const completion = first.completion();
  assert.equal(completion.viewId, page.link.viewId);
  assert.equal(completion.observedViewId, next.link.viewId);
  assert.equal(session.lastView().view.completed, 0);

  // Test doubles only. In production the receiver must confirm a durable write.
  const log = { requestId: 'attempt1', logId: 'event1', level: LogLevelEnum.INFO,
    message: 'play', timestamp: Date.now(), context: { link: measurement.link } };
  const partial = eventTransport(async () => ({ status: 200 }));
  assert.equal((await partial(log)).shouldRetry, true);
  const retry = eventTransport(async ({ batchId, events }) => ({
    status: 200, body: { version: 1, batchId, results: [
      { logId: events[0].logId, status: 'duplicate', durable: true, sameContent: true },
    ] },
  }));
  assert.equal((await retry({ ...log, requestId: 'attempt2' })).success, true);

  let exportEnabled = false;
  const feedback = createFeedbackIndex(session, { allowed:() => true, allowExport:() => exportEnabled });
  assert.ok(feedback.mark('demo-1', completion));
  assert.equal(feedback.exportJSON(), undefined); // A paused export keeps the current in-memory index.
  exportEnabled = true;
  assert.equal(JSON.parse(feedback.exportJSON()).points[0].link.viewId, page.link.viewId);
  // A disconnected recorder can retain its reader, but it cannot read the next session.
  // 解绑后，旧录制器保存的回调不能读取下一次会话。
  let read;
  const detach = feedback.attach({ version: 1, connect(snapshot) {
    read = snapshot;
    return () => {};
  } });
  assert.equal(read().sessionId, session.snapshot().sessionId);
  detach();
  assert.equal(read(), undefined);
  feedback.dispose();
  assert.ok(session.snapshot());
  session.changeIdentity(2);
  assert.equal(second.completion(), undefined);
  assert.equal(session.forLog(), undefined);
  console.log('Aemeath OK · consent, caller context, two requests, receipt and account change');
} finally {
  logger.destroy();
  session.destroy();
}

// A timed session rotates after a backwards tick, even without a foreground event.
let tick = 100;
const timed = new ObservationSession({ scope:'demo', identityEpoch:1, idleTimeoutMs:1000,
  grant:{ mode:'send',policyVersion:'p1' }, wall:() => tick, monotonic:() => tick });
const previousView = timed.startView('list');
const pendingRead = timed.startResource();
tick = 120;
assert.ok(pendingRead.active());
tick = 110;
assert.equal(pendingRead.completion(), undefined);
assert.notEqual(timed.startView('detail').link.sessionId, previousView.link.sessionId);
timed.destroy();

// Ending an action retires the handle. In-flight requests live until the session pauses.
// 动作结束后不能再挂新请求。已发出的请求可以继续，暂停后旧句柄失效。
const demo = new ObservationSession({ scope: 'demo', identityEpoch: 1,
  grant: { mode: 'send', policyVersion: 'p1' } });
const action = demo.startAction('open');
const pending = action.request();
action.end('success');
assert.equal(action.request(), undefined);
assert.equal(pending.active(), true);
demo.pause();
demo.resume();
assert.equal(pending.completion(), undefined);
assert.equal(demo.startResource().active(), true);
demo.destroy();
