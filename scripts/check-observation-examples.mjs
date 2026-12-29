// Run after package validation. Compile both translations against the same
// archive and execute them in an isolated consumer with no network transport.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const manifest = JSON.parse(readFileSync('.release-candidate/manifest.json', 'utf8'));
const bytes = readFileSync('.release-candidate/package.tgz');
assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.archiveHash);
const cwd = mkdtempSync(join(tmpdir(), 'aemeath-js-docs-'));
const modules = join(cwd, 'node_modules');
const pkg = join(modules, 'aemeath-js');
try {
  mkdirSync(pkg, { recursive: true });
  execFileSync('tar', ['-xzf', '-', '--strip-components=1', '-C', pkg], { input: bytes });
  symlinkSync(resolve('node_modules', 'source-map-js'), join(modules, 'source-map-js'), 'dir');
  copyFileSync('examples/observation.mjs', join(cwd, 'example.mjs'));
  execFileSync(process.execPath, ['example.mjs'], { cwd, stdio: 'inherit' });

  copyFileSync('examples/diagnostics.mjs', join(cwd, 'diagnostics.mjs'));
  execFileSync(process.execPath, ['diagnostics.mjs'], { cwd, stdio: 'inherit' });
  const { runInNewContext } = await import('node:vm');
  const context = { window: { addEventListener() {} }, document: { getElementById: () => report } };
  const report = {};
  const bundle = readFileSync(join(pkg, 'dist/aemeath-js.global.js'), 'utf8');
  context.window.AemeathJs = runInNewContext(bundle + '\n;AemeathJs', context);
  runInNewContext(readFileSync('examples/diagnostics.html', 'utf8').split('<script>')[1].split('</script>')[0], context);
  assert.equal(JSON.parse(report.textContent).state, 'local');
  // Mini program declaration consumers may have no DOM or ambient Node types.
  const mini = `
    import { startMiniDiagnostics } from 'aemeath-js/diagnostics';
    import { createMiniAppAdapter } from 'aemeath-js/platform/miniapp';
    void createMiniAppAdapter;
    const session = startMiniDiagnostics({ mode: 'off' }, { getPerformance: () => ({}) }, {}, 1);
    session.stop();
  `;
  const web = `
    import type { GlobalErrorInfo, PlatformAdapter } from 'aemeath-js/platform';
    type Equal<A,B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
    type Assert<T extends true> = T;
    type Resource = NonNullable<PlatformAdapter['errorCapture']['onResourceError']>;
    type ResourceEvent = Parameters<Parameters<Resource>[0]>[0];
    type ResourceContract = Assert<Equal<ResourceEvent,Event>>;
    type MessageContract = Assert<Equal<GlobalErrorInfo['message'],string | Event>>;
  `;
  for (const [name, source, lib] of [['mini', mini, ['ES2020']], ['browser', web, ['ES2020', 'DOM']]]) {
    const files = ['mts', 'cts'].map(ext => name + '.' + ext);
    for (const file of files) writeFileSync(join(cwd, file), source);
    const config = name + '.json';
    writeFileSync(join(cwd, config), JSON.stringify({ files, compilerOptions: {
      strict: true, noEmit: true, module: 'NodeNext', target: 'ES2020', types: [], lib,
    } }));
    execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', config],
      { cwd, stdio: 'inherit' });
    console.log('Packed declarations verified', name, lib);
  }
  const sources = [];
  for (const suffix of ['', '.zh_CN']) {
    const doc = 'README' + suffix;
    const markdown = readFileSync(join(pkg, doc + '.md'), 'utf8');
    const blocks = [...markdown.matchAll(/<!-- observation-example -->\s*```ts\r?\n([\s\S]*?)\r?\n```/g)];
    assert.equal(blocks.length, 1, doc + ' needs one marked TypeScript example');
    assert.match(blocks[0][1], /aemeath-js\/observation/);
    for (const ext of ['mts', 'cts']) {
      const file = doc + '.' + ext;
      writeFileSync(join(cwd, file), blocks[0][1]);
      sources.push(file);
    }
  }
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--strict',
    '--skipLibCheck', '--module', 'NodeNext', '--target', 'ES2022', ...sources], { cwd, stdio: 'inherit' });
  for (const file of sources) {
    const { observe } = await import(pathToFileURL(join(cwd, file.replace(/ts$/, 'js'))));
    const { link, result, summary } = observe();
    assert.equal(link.actionId, result.link.actionId);
    assert.equal(summary.completed, 1);
    assert.equal(summary.ended, 1);
  }
  console.log('Packed observation examples passed in English and Chinese (ESM + CommonJS)');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
