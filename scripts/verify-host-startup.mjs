import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { runOfflineOpenContract } from '../release-tests/offline-open-contract.mjs';
import { runPayloadDeliveryContract } from '../release-tests/payload-delivery-contract.mjs';
import { runEarlyHandoffContract } from '../release-tests/early-handoff-contract.mjs';
import { runHostContract } from '../release-tests/host-contract.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2];
const candidate = join(root, '.release-candidate/package');
if (!mode) {
  for (const profile of ['native', 'plugin-default', 'singleton-default', 'singleton-dependency-first', 'iife-default', 'reporter-failure', 'early-js', 'early-cjs']) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), profile], {
      cwd: root, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(child.status, 0, `${profile}: ${child.error || ''}\n${child.stdout}\n${child.stderr}`);
    process.stdout.write(child.stdout);
  }
  const control = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'disabled-hook-control'], {
    cwd: root, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(control.error, undefined);
  assert.equal(control.status, 1, 'Disabled-hook negative control must fail');
  assert.match(control.stderr, /Global wrapper was bypassed or disabled/);
  console.log('Host gate correctly rejected disabled callback instrumentation');
} else {
  const require = createRequire(import.meta.url);
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'https://aemeath-release.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  for (const [name, value] of Object.entries({ window: w, document: w.document, XMLHttpRequest: w.XMLHttpRequest,
    Event: w.Event, CustomEvent: w.CustomEvent, indexedDB: new IDBFactory(), IDBKeyRange })) {
    Object.defineProperty(globalThis, name, { value, configurable: true });
    if (name === 'indexedDB' || name === 'IDBKeyRange') w[name] = value;
  }
  for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent', 'requestAnimationFrame']) {
    Object.defineProperty(globalThis, name, { get: () => w[name], configurable: true });
  }
  const deps = {
    '/deps/dexie.mjs': join(dirname(require.resolve('dexie')), 'dexie.mjs'),
    '/deps/react.js': join(dirname(require.resolve('react')), 'umd/react.production.min.js'),
    '/deps/react-dom.js': join(dirname(require.resolve('react-dom')), 'umd/react-dom.production.min.js'),
  };
  const businessResponse = async () => new Response('{}', { status: 200 });
  w.fetch = businessResponse;
  globalThis.fetch = businessResponse;
  // jsdom prerequisite emulates network; the browser gate uses real fetch/XHR
  // against fulfilled browser requests, and native IndexedDB.
  w.XMLHttpRequest.prototype.send = function() {
    Object.defineProperty(this, 'status', { value: 200 });
    this.onload?.(new w.Event('load'));
  };
  try {
    if (mode === 'early-js' || mode === 'early-cjs') {
      Object.defineProperty(globalThis, 'localStorage', { value: w.localStorage, configurable: true });
      const result = await runEarlyHandoffContract({
        format: mode.slice(6),
        loadModule: ref => import(pathToFileURL(join(candidate, ref.slice('/candidate/'.length)))),
        loadScript: async ref => w.eval(readFileSync(join(candidate, ref.slice('/candidate/'.length)), 'utf8')),
      });
      assert.deepEqual(result, { allowed: 1, filtered: 1, recovered: 1, direct: 1 });
      console.log('Packed ' + mode, result);
    } else {
      const result = await runHostContract({ mode: mode === 'disabled-hook-control' ? 'plugin-default' : mode,
        loadModule: async ref => {
          const exports = await import(pathToFileURL(deps[ref] || join(candidate, ref.slice('/candidate/'.length))));
          if (mode === 'disabled-hook-control' && exports.BrowserApiErrorsPlugin) {
            return { ...exports, BrowserApiErrorsPlugin: class extends exports.BrowserApiErrorsPlugin {
              constructor() { super({ eventTarget: false }); }
            } };
          }
          return exports;
        },
        loadScript: async ref => w.eval(readFileSync(deps[ref] || join(candidate, ref.slice('/candidate/'.length)), 'utf8')),
      });
      if (mode === 'plugin-default') {
        const result = await runOfflineOpenContract({ format: 'cjs', loadModule: ref =>
          import(pathToFileURL(join(candidate, ref.slice('/candidate/'.length)))) });
        console.log(`Packed CJS offline open: ${JSON.stringify(result)}`);
        for (const format of ['js', 'cjs']) {
          const receipts = await runPayloadDeliveryContract({ format, loadModule: ref =>
            import(pathToFileURL(join(candidate, ref.slice('/candidate/'.length)))) });
          assert.deepEqual(receipts, { queued: 2, persisted: 2, replayed: 2, plain: 1, shared: 2, groups: 1 });
          console.log(`Packed ${format} delivery and rollback: ${JSON.stringify(receipts)}`);
        }
      }
      console.log(`Packed host startup ${mode}: ${JSON.stringify(result)}`);
    }
  } finally { w.close(); }
}
