import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { route, releaseChannel } from './release-policy.mjs';

const name = JSON.parse(readFileSync('package.json', 'utf8')).name;
const v2 = name === 'aemeath-js' ? 'dev' : 'v2-dev';
const v3 = 'codex/v3-integration';
const commit = '6'.repeat(40);
const archiveHash = 'b'.repeat(64);
const env = {
  GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'TieriaSail/' + name,
  GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'tag',
  CANDIDATE_SHA256: archiveHash, GITHUB_SHA: commit,
};
for (const [version, branch, expected] of [
  ['2.14.0-beta.0', v2, 'beta'], ['2.1.0-beta.5', v2, 'beta'],
]) {
  const manifest = { version, name, commit, archiveHash, workspaceClean: true };
  const context = { ...env, GITHUB_REF_NAME: 'v' + version };
  const tip = actual => { assert.equal(actual, branch); return commit; };
  assert.equal(releaseChannel(manifest, context, tip), expected);
  for (const bad of [
    { GITHUB_REPOSITORY: 'other/' + name }, { GITHUB_SHA: '7'.repeat(40) },
    { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF_TYPE: 'branch' },
    { GITHUB_REF_NAME: 'v' + version + '.1' }, { CANDIDATE_SHA256: '' },
    { CANDIDATE_SHA256: '8'.repeat(64) }, { GITHUB_ACTIONS: undefined },
  ]) assert.throws(() => releaseChannel(manifest, { ...context, ...bad }, tip));
  for (const bad of [{ name: 'different' }, { workspaceClean: false }]) {
    assert.throws(() => releaseChannel({ ...manifest, ...bad }, context, tip));
  }
  assert.throws(() => releaseChannel(manifest, context, () => '0'.repeat(40)));
  assert.throws(() => releaseChannel(manifest, context, () => { throw Error('offline'); }));
  for (const wrong of ['main', 'v1.x', v3]) {
    assert.throws(() => route(version, context.GITHUB_REF_NAME, wrong, commit, commit));
  }
}
// Development milestones cannot be routed to npm, even with an otherwise valid tag.
for (const n of [1, 2, 3, 4, 5]) {
  for (const suffix of ['', '.1', '.10']) {
    const version = '3.0.0-beta.' + n + suffix;
    const manifest = { version, name, commit, archiveHash, workspaceClean: true };
    const context = { ...env, GITHUB_REF_NAME: 'v' + version };
    assert.throws(() => releaseChannel(manifest, context, () => commit), /outside/);
    assert.throws(() => route(version, context.GITHUB_REF_NAME, v3, commit, commit), /outside/);
  }
}
for (const bad of [
  '1.9.1','2.0.0','3.0.0','3.1.0-beta.1','3.0.0-beta.0','3.0.0-beta.6',
  '3.0.0-beta.01','3.0.0-beta.1.0','3.0.0-beta.1.01','3.0.0-beta.1.1.1',
  '3.0.0-beta.1+local','3.0.0-beta.1\n','3.0.0-rc.1','2.0.0-rc.1',
]) {
  for (const branch of [v2,v3,'main']) {
    assert.throws(() => route(bad, 'v' + bad, branch, commit, commit));
  }
}
console.log(name, '2.x beta routes and 3.x publication block passed');
