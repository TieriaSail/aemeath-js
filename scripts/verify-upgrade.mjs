// Migration rehearsal. Only previously reviewed, pinned archives may supply old code.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { exerciseQueue } from '../release-tests/upgrade-contract.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const sha = data => createHash('sha256').update(data).digest('hex');
const name = 'aemeath-js';
const approved = new Map([
  ['1fdc1d722fac8d200b03109a785e4f9499f8dff16f0159aa98c62b006d1fa8ff', '2.14.0-beta.1'],
  ['731cc6afac9abc2bb969f617cf3cea056ff063256667a508a0baed8c6ff42f79', '2.15.0-beta.0'],
]);

// Exercise the package's own export map. The checkout only supplies runtime dependencies.
export async function withPackages(previous, test) {
  const work = mkdtempSync(join(tmpdir(), name + '-upgrade-'));
  const load = (bytes, version) => {
    const dir = mkdtempSync(join(work,'consumer-'));
    execFileSync('tar',['-xzf','-','-C',dir],{input:bytes});
    const file = join(dir,'package/package.json');
    assert.equal(json(file).name,name);
    assert.equal(json(file).version,version);
    symlinkSync(join(root,'node_modules'),join(dir,'node_modules'),'dir');
    const require = createRequire(file);
    return { version, dist: join(dir, 'package/dist'), get:(suffix = '') => require(name + suffix) };
  };
  try {
    const manifest = json(join(root,'.release-candidate/manifest.json'));
    const archive = readFileSync(join(root,'.release-candidate/package.tgz'));
    assert.equal(manifest.name,name);
    assert.equal(manifest.version,json(join(root,'package.json')).version);
    assert.equal(manifest.archiveHash,sha(archive));
    assert.equal(manifest.lockHash,sha(readFileSync(join(root,'package-lock.json'))));
    assert.equal(manifest.commit,execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim());
    if (process.env.GITHUB_ACTIONS === 'true') {
      assert.equal(manifest.workspaceClean, true);
      assert.equal(manifest.commit, process.env.GITHUB_SHA);
      assert.equal(manifest.archiveHash, process.env.CANDIDATE_SHA256);
    }
    const bytes = readFileSync(previous);
    const version = approved.get(sha(bytes));
    assert.ok(version, 'Unknown historical archive');
    const older = load(bytes,version);
    const current = load(archive,manifest.version);
    console.log(name,version,'→',current.version,manifest.archiveHash);
    await test(older,current);
  } finally { rmSync(work,{recursive:true,force:true}); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const prepare = process.argv[2] === '--prepare-browser';
  const files = process.argv.slice(prepare ? 3 : 2);
  assert.ok(files.length, 'Pass at least one approved 2.x package.tgz path');
  const remaining = new Set(approved.values());
  for (const file of files) {
    await withPackages(file, async (older, current) => {
      assert.ok(remaining.delete(older.version), 'Duplicate historical version');
      await run(older, current);
      if (prepare) {
        const dest = join(root, '.release-candidate/upgrade', older.version, 'dist');
        cpSync(older.dist, dest, { recursive: true, force: false, errorOnExist: true });
      }
    });
  }
  if (prepare) assert.equal(remaining.size, 0, 'Missing historical version');
}

async function run(older,current) {
  for (const [from,to] of [[older,current],[current,older]]) {
    await verifyOffline(from, to, 'localstorage');
    // fake-indexeddb requires Node 18+. CI runs the full rehearsal on Node 22.
    if (Number(process.versions.node.split('.')[0]) >= 18) await verifyOffline(from, to, 'indexeddb');
    const state = new Map();
    const key = 'queue-fixture';
    const saved = () => JSON.parse(state.get(key) ?? '[]');
    const boot = (sdk,onUpload) => {
      const { AemeathLogger, UploadPlugin } = sdk.get();
      const platform = sdk.get('/platform/noop').createNoopAdapter();
      platform.storage = {
        getItem:k => state.get(k) ?? null, setItem:(k,v) => state.set(k,v), removeItem:k => state.delete(k),
      };
      const client = new AemeathLogger({ platform,enableConsole:false });
      const uploader = new UploadPlugin({ onUpload, cache:{ key,enabled:true }, saveOnUnload:false,
        queue:{ uploadInterval:60000, deduplicationDelay:0 } });
      client.use(uploader);
      return { client, uploader };
    };
    const writer = boot(from,async () => ({ success:false, shouldRetry:true }));
    try { writer.client.info('pending-upgrade'); }
    finally { writer.client.destroy(); }
    // Inspect the real writer's output. Never handcraft or repair the queue here.
    assert.equal(saved().length,1);
    const { logId } = saved()[0].log;
    assert.ok(logId);
    const delivered = [];
    for (let restart=0; restart<2; restart++) {
      const reader = boot(to,async e => {
        delivered.push([e.logId,e.message]);
        return { success:true };
      });
      try {
        await reader.uploader.flush();
        await new Promise(resolve=>setTimeout(resolve,25));
        assert.deepEqual(delivered,[[logId,'pending-upgrade']]);
      } finally { reader.client.destroy(); }
      assert.deepEqual(saved(),[]);
    }
    console.log('PASS',from.version,'→',to.version,'queue replay once across two restarts');
  }
}

async function verifyOffline(from, to, storage) {
  const key = 'migration-' + storage + '-' + from.version + '-' + to.version;
  const values = new Map();
  const previous = new Map();
  function replace(key, value) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  function exercise(pkg, write) {
    const platform = pkg.get('/platform/noop').createNoopAdapter();
    platform.storage = {
      getItem: k => values.get(k) ?? null,
      setItem: (k, v) => values.set(k, v),
      removeItem: k => values.delete(k),
    };
    return exerciseQueue(pkg.get(), key, storage, write, platform);
  }
  try {
    const host = { onLine: false };
    replace('navigator', host);
    if (storage === 'indexeddb') {
      const { IDBFactory, IDBKeyRange } = await import('fake-indexeddb');
      replace('indexedDB', new IDBFactory());
      replace('IDBKeyRange', IDBKeyRange);
    }
    const written = await exercise(from, true);
    host.onLine = true;
    assert.deepEqual(await exercise(to, false), written);
    assert.deepEqual(await exercise(from, false), []);
    console.log('PASS', from.version, '→', to.version, '→', from.version, storage, 'two IDs, no duplicates');
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}
