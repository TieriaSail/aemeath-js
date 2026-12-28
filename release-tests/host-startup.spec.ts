import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const root = resolve('.');
const candidate = join(root, '.release-candidate/package');
const deps: Record<string, string> = {
  '/deps/dexie.mjs': join(dirname(require.resolve('dexie')), 'dexie.mjs'),
  '/deps/react.js': join(dirname(require.resolve('react')), 'umd/react.production.min.js'),
  '/deps/react-dom.js': join(dirname(require.resolve('react-dom')), 'umd/react-dom.production.min.js'),
  '/offline-open-contract.mjs': join(root, 'release-tests/offline-open-contract.mjs'),
  '/payload-delivery-contract.mjs': join(root, 'release-tests/payload-delivery-contract.mjs'),
  '/candidate/scripts/early-error.js': join(candidate, 'scripts/early-error.js'),
  '/early-handoff-contract.mjs': join(root, 'release-tests/early-handoff-contract.mjs'),
  '/host-contract.mjs': join(root, 'release-tests/host-contract.mjs'),
};
for (const mode of ['native', 'plugin-default', 'singleton-default', 'singleton-dependency-first', 'iife-default', 'reporter-failure', 'payload-delivery', 'early-handoff']) {
  const delivery = mode === 'payload-delivery';
  const early = mode === 'early-handoff';
  const title = early ? 'packed early errors reach the configured pipeline and survive restart'
    : delivery ? 'packed payload delivery survives IndexedDB restart and rollback'
    : `packed candidate preserves business startup: ${mode}`;
  test(title, async ({ page }) => {
    const errors: string[] = [];
    const outsideRequests: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://aemeath-release.test') {
        outsideRequests.push(url.href);
        await route.abort();
        return;
      }
      if (url.pathname === '/') {
        if (delivery) {
          await route.fulfill({ contentType: 'text/html', body: `<!doctype html><script type="module">
            import { runPayloadDeliveryContract } from '/payload-delivery-contract.mjs';
            try { window.releaseResult = await runPayloadDeliveryContract(); }
            catch (error) { window.releaseFailure = String(error.stack || error); throw error; }
          </script>` });
          return;
        }
        await route.fulfill({ contentType: 'text/html', body: `<!doctype html><div id="app"></div>
          <script type="module">
            import { ${early ? 'runEarlyHandoffContract' : 'runHostContract'} as runContract }
              from '/${early ? 'early-handoff' : 'host'}-contract.mjs';
            try {
              window.releaseResult = await runContract({ mode: ${JSON.stringify(mode)},
                loadScript: src => new Promise((resolve, reject) => {
                  const script = document.createElement('script'); script.src = src;
                  script.onload = resolve; script.onerror = reject; document.head.append(script);
                }) });
            } catch (error) { window.releaseFailure = String(error.stack || error); throw error; }
          </script>` });
      } else if (url.pathname === '/business-api') {
        await route.fulfill({ contentType: 'application/json', body: '{}' });
      } else {
        const path = deps[url.pathname] || (url.pathname.startsWith('/candidate/dist/')
          ? join(candidate, url.pathname.slice('/candidate/'.length)) : undefined);
        if (!path) { await route.abort(); return; }
        await route.fulfill({ contentType: 'application/javascript', body: readFileSync(path) });
      }
    });
    await page.goto('https://aemeath-release.test/');
    await expect.poll(async () => page.evaluate(() => {
      const state = window as unknown as { releaseResult?: unknown; releaseFailure?: string };
      return state.releaseFailure || (state.releaseResult ? 'passed' : 'pending');
    }), { timeout: 25_000 }).toBe('passed');
    expect(errors).toEqual([]);
    expect(outsideRequests).toEqual([]);
    const result = await page.evaluate(() => (window as unknown as { releaseResult: Record<string, unknown> }).releaseResult);
    if (early) {
      expect(result).toEqual({ allowed: 1, filtered: 1, recovered: 1, direct: 1 });
      return;
    }
    if (delivery) {
      expect(result).toEqual({ queued: 2, persisted: 2, replayed: 2, plain: 1, shared: 2, groups: 1 });
      return;
    }
    expect(result).toEqual({ mode, mounted: true, clicked: true, storage: true, fetch: true, xhr: true, globalEvents: true, captureControl: true });
  });
}

test('packed observation preserves native calls and offline ownership across tabs', async ({ context, page }) => {
  const errors: string[] = [];
  const origin = 'https://aemeath-release.test';
  const open = async (p: typeof page) => {
    p.on('pageerror', error => errors.push(error.message));
    await p.goto(origin + '/');
  };
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      errors.push('Unexpected request');
      return route.abort();
    }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Test</title>' });
    if (url.pathname === '/offline') return route.abort('internetdisconnected');
    if (url.pathname === '/business-api') return route.fulfill({ contentType: 'application/json', body: '{"code":42}' });
    if (!url.pathname.startsWith('/candidate/dist/')) return route.abort();
    const path = join(candidate, url.pathname.slice('/candidate/'.length));
    await route.fulfill({ contentType: 'application/javascript', body: readFileSync(path) });
  });
  await open(page);
  await page.evaluate(async () => {
    const path = '/candidate/dist/observation.js';
    const { startWebDiagnostics } = await import(path);
    const before = [history.pushState, window.fetch, window.PerformanceObserver];
    const run = () => {
      const input = document.createElement('button');
      let calls = 0;
      input.addEventListener('click', function () { if (this === input) calls++; });
      input.click();
      return calls;
    };
    const native = run();
    const handle = startWebDiagnostics({ mode:'local', scope:'demo', policyVersion:'v1',
      identityEpoch:1, performance:true, allowExport:true });
    try {
      if (!native || run() !== native || !handle.capabilities().includes('resource'))
        throw Error('Missing resource observer or altered host callback');
      handle.route();
      await fetch('/business-api');
      for (let i = 0; i < 60; i++) {
        const report = JSON.parse(handle.exportJSON());
        if (report.points.some((p: { metric: string; visit: string }) => p.metric === 'resourceMs' && p.visit === 'route')) break;
        await new Promise(resolve => setTimeout(resolve, 25));
        if (i === 59) throw Error('Missing resource measurement');
      }
    } finally { handle.stop(); }
    if (handle.exportJSON() || history.pushState !== before[0] || window.fetch !== before[1] ||
        window.PerformanceObserver !== before[2] || run() !== native) throw Error('Host changed after stop');
  });
  const original = await page.evaluate(async () => {
    const load = (path: string) => import('/candidate/dist/' + path + '.js');
    const { ObservationSession, ObservationPlugin } = await load('observation');
    const { instrumentFetch } = await load('instrumentation/fetch');
    const { instrumentXHR } = await load('instrumentation/xhr');
    const { initAemeath } = await load('singleton');
    const session = new ObservationSession({ scope: 'test', identityEpoch: 1,
      grant: { mode: 'send', policyVersion: 'p1' } });
    const first = session.startView('page');
    const native = window.fetch, open = XMLHttpRequest.prototype.open;
    const exercise = async () => {
      const results: string[] = [];
      const extracted = window.fetch;
      const request = '/business-api';
      for (const call of [() => fetch(request), () => extracted(request),
        ...[window, undefined, null, {}].map(receiver => () => Reflect.apply(extracted, receiver, [request]))]) {
        try { results.push(await (await call()).text()); }
        catch (e) { results.push((e as Error).name); }
      }
      for (const receiver of [null, undefined, {}]) {
        try { Reflect.apply(XMLHttpRequest.prototype.open, receiver, ['GET', request]); results.push('ok'); }
        catch (e) { results.push((e as Error).name); }
      }
      return results;
    };
    const before = await exercise();
    type Event = { link: { viewId: string; observedViewId: string }; type: string };
    const events: Event[] = [];
    const options = { shouldCapture: () => true, startObservation: session.startResource,
      captureRequestBody: true, captureResponseBody: true, maxResponseBodySize: 1000 };
    const record = (event: Event) => events.push(event);
    const offFetch = instrumentFetch(record, options);
    const offXHR = instrumentXHR(record, options);
    if (window.fetch === native || XMLHttpRequest.prototype.open === open) throw Error('Hooks not installed');
    try {
      if (JSON.stringify(await exercise()) !== JSON.stringify(before)) throw Error('Changed native invocation');
      if (!events.some(e => e.type === 'fetch')) throw Error('Fetch not observed');
      const xhr = new XMLHttpRequest();
      const loaded = new Promise<void>((resolve, reject) => {
        xhr.onloadend = function () {
          if (this === xhr && xhr.status === 200) resolve();
          else reject(Error('Changed XHR callback'));
        };
      });
      xhr.open('GET', '/business-api');
      xhr.send();
      const second = session.startView('page');
      await loaded;
      const event = events.find(e => e.type === 'xhr');
      if (!event || event.link.viewId !== first.link.viewId || event.link.observedViewId !== second.link.viewId ||
          events.some(e => 'responseBody' in e || 'responseCode' in e)) throw Error('Bad dispatch or grant');
    } finally { offXHR(); offFetch(); }
    if (window.fetch !== native || XMLHttpRequest.prototype.open !== open) throw Error('Hooks not restored');
    const logger = initAemeath({ enableConsole: false, errorCapture: false, browserApiErrors: false,
      network: { enabled: false }, cache: { enabled: false }, queue: { suspectedOfflineThreshold: 1, concurrency: 1 },
      offlinePersistence: { storage: 'indexeddb', dbName: 'observation-test', key: 'pair' },
      upload: async () => {
        try { await fetch('/offline'); return { success: true }; }
        catch { return { success: false, retryReason: 'network' }; }
      } });
    logger.use(new ObservationPlugin(session.forLog));
    const offline = logger.getPluginInstance('offline-persistence');
    await offline.whenReady();
    if (offline.getStatus().backend !== 'indexeddb') throw Error('IndexedDB missing');
    const persisted = new Promise<string>(resolve => {
      logger.on('delivery:persisted', (e: { logId: string }) => resolve(e.logId));
    });
    logger.track('sample');
    return { logId: await persisted, link: session.forLog() };
  });
  // Only the persisted identity may survive this realm, including after a new user signs in.
  const next = await context.newPage();
  await open(next);
  await page.close();
  const restored = await next.evaluate(async () => {
    const load = (path: string) => import('/candidate/dist/' + path + '.js');
    const { initAemeath } = await load('singleton');
    const { ObservationSession, ObservationPlugin, eventTransport } = await load('observation');
    const session = new ObservationSession({ scope: 'test', identityEpoch: 2,
      grant: { mode: 'send', policyVersion: 'p2' } });
    const sent: unknown[] = [];
    const logger = initAemeath({ enableConsole: false, errorCapture: false, browserApiErrors: false,
      network: { enabled: false }, cache: { enabled: false },
      offlinePersistence: { storage: 'indexeddb', dbName: 'observation-test', key: 'pair' },
      upload: eventTransport(async (batch: { batchId: string; events: { logId: string }[] }) => {
        sent.push(...batch.events);
        return { status: 200, body: { version: 1, batchId: batch.batchId,
          results: batch.events.map(e => ({ logId: e.logId, status: 'accepted', durable: true })) } };
      }) });
    logger.use(new ObservationPlugin(session.forLog));
    const offline = logger.getPluginInstance('offline-persistence');
    await offline.whenReady();
    const deadline = Date.now() + 8000;
    while ((!sent.length || offline.getStatus().pending) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 20));
    return { sent, pending: offline.getStatus().pending };
  });
  expect(restored.pending).toBe(0);
  expect(restored.sent).toHaveLength(1);
  expect(restored.sent[0]).toMatchObject({ logId: original.logId,
    context: { link: { sessionId: original.link.sessionId, viewId: original.link.viewId, identityEpoch: 1 } } });
  // The first coordinated start must consume a persisted single-page ACK
  // before applying the smaller queue's capacity to the remaining parts.
  const handoff = await context.newPage();
  await open(handoff);
  const recovered = await handoff.evaluate(async () => {
    const load = (path: string) => import('/candidate/dist/' + path + '.js');
    const { createIndexedDbStore } = await load('plugins/offline/OfflineStore');
    const { AemeathLogger } = await load('core/Logger');
    const { OfflinePersistencePlugin } = await load('plugins/OfflinePersistencePlugin');
    const { UploadPlugin } = await load('plugins/UploadPlugin');
    const { CrossTabDeliveryPlugin } = await load('plugins/CrossTabDeliveryPlugin');
    const name = 'split-handoff';
    const store = await createIndexedDbStore(name);
    const now = Date.now();
    try {
      await store.putMany([1, 2].map(i => ({
        logId: 'part-' + i, capturedAt: now, storedAt: now, priority: 1, replayAttempts: 0,
        bytes: 100, splitId: 'example', partDelivered: i === 1 ? true : undefined,
        log: { logId: 'part-' + i, timestamp: now, message: 'test', level: 'info',
          tags: { splitId: 'example', splitIndex: i, splitTotal: 2 } },
      })));
    } finally { store.close(); }
    const logger = new AemeathLogger({ enableConsole: false });
    const cross = new CrossTabDeliveryPlugin();
    const offline = new OfflinePersistencePlugin({ dbName: name, key: name, storage: 'indexeddb' });
    const ids: string[] = [];
    try {
      logger.use(cross);
      logger.use(offline);
      logger.use(new UploadPlugin({ cache: { enabled: false }, saveOnUnload: false,
        queue: { maxSize: 1, concurrency: 1, deduplicationDelay: 10 },
        onUpload: async (log: { logId: string }) => {
          ids.push(log.logId);
          return { success: true };
        },
      }));
      await offline.whenReady();
      const limit = Date.now() + 8000;
      while ((!ids.length || offline.getStatus().bytes) && Date.now() < limit)
        await new Promise(resolve => setTimeout(resolve, 20));
      return { ids, state: cross.getStatus().state, bytes: offline.getStatus().bytes };
    } finally { logger.destroy(); }
  });
  expect(recovered).toEqual({ ids: ['part-2'], state: 'active', bytes: 0 });
  expect(errors).toEqual([]);
});
