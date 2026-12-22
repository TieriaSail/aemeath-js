import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const packageName = 'aemeath-js';
const owner = 'TieriaSail/' + packageName;

// 3.x is development-only. Revisit the allowlist after all six phases
// and a separate maintainer decision. A tag alone cannot enable publication.
function line(version) {
  assert.equal(typeof version, 'string');
  if (/^2\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-beta\.(?:0|[1-9]\d*)$/.test(version)) {
    return { branch: 'dev', channel: 'beta' };
  }
  throw new Error('Release version is outside the 2.x maintenance policy');
}

export function route(version, tag, branch, commit, tip) {
  const target = line(version);
  assert.equal(tag, 'v' + version, 'Tag must match the exact package version');
  assert.equal(branch, target.branch, 'Wrong release branch');
  assert.match(commit, /^[a-f0-9]{40}$/);
  assert.equal(commit, tip, 'Release is not the current branch tip');
  return target.channel;
}

function remoteTip(branch) {
  const ref = 'refs/heads/' + branch;
  const rows = execFileSync('git', ['ls-remote', '--exit-code', '--refs', 'origin', ref],
    { encoding: 'utf8', timeout: 20000 }).trim().split('\n');
  assert.equal(rows.length, 1);
  const [sha, found] = rows[0].split('\t');
  assert.equal(found, ref);
  return sha;
}

// Invoked after the same run's immutable candidate and reports are verified.
export function releaseChannel(manifest, env = process.env, getTip = remoteTip) {
  assert.equal(env.GITHUB_ACTIONS, 'true');
  assert.equal(env.GITHUB_EVENT_NAME, 'push');
  assert.equal(env.GITHUB_REF_TYPE, 'tag');
  assert.equal(env.GITHUB_REPOSITORY, owner);
  assert.equal(manifest.name, packageName);
  assert.equal(manifest.workspaceClean, true);
  assert.equal(manifest.commit, env.GITHUB_SHA);
  assert.match(manifest.archiveHash, /^[a-f0-9]{64}$/);
  assert.equal(manifest.archiveHash, env.CANDIDATE_SHA256);
  const { branch } = line(manifest.version);
  return route(manifest.version, env.GITHUB_REF_NAME, branch, manifest.commit, getTip(branch));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = JSON.parse(readFileSync('.release-candidate/manifest.json', 'utf8'));
  const channel = releaseChannel(manifest);
  appendFileSync(process.env.GITHUB_OUTPUT, 'channel=' + channel + '\n');
}
