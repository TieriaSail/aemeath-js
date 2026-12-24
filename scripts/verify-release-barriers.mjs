import { browserContracts } from './browser-contracts.mjs';
// The release gate itself must demonstrably reject missing, stale and corrupted
// evidence. Mutate private copies only, never the candidate that will be tested.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyBrowserResults } from './verify-browser-results.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const candidate = join(root, '.release-candidate');
for (const fault of ['control', 'replaced-pair', 'empty-workflow-hash', 'archive', 'commit', 'version', 'lockfile', 'dirty-worktree', 'missing-manifest', 'missing-package']) {
  const scratch = mkdtempSync(join(tmpdir(), 'aemeath-barrier-'));
  try {
    cpSync(join(candidate, 'package.tgz'), join(scratch, 'package.tgz'));
    const manifest = JSON.parse(readFileSync(join(candidate, 'manifest.json'), 'utf8'));
    const workflowHash = manifest.archiveHash;
    if (fault === 'replaced-pair') {
      // Change gzip mtime without changing the extracted package, then update its sidecar.
      const archive = readFileSync(join(scratch, 'package.tgz'));
      archive[4] ^= 1;
      writeFileSync(join(scratch, 'package.tgz'), archive);
      manifest.archiveHash = createHash('sha256').update(archive).digest('hex');
    }
    if (fault === 'archive') appendFileSync(join(scratch, 'package.tgz'), 'corruption');
    if (fault === 'commit') manifest.commit = '0'.repeat(40);
    if (fault === 'version') manifest.version = '0.0.0';
    if (fault === 'lockfile') manifest.lockHash = '0'.repeat(64);
    if (fault === 'dirty-worktree') manifest.workspaceClean = false;
    if (fault !== 'missing-manifest') writeFileSync(join(scratch, 'manifest.json'), JSON.stringify(manifest));
    if (fault === 'missing-package') rmSync(join(scratch, 'package.tgz'));
    const args = [join(root, 'scripts/release-candidate.mjs'), 'verify', scratch];
    if (fault === 'dirty-worktree') args.push('--require-clean');
    const result = spawnSync(process.execPath, args, {
      cwd: root, encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, CANDIDATE_SHA256: fault === 'empty-workflow-hash' ? '' : workflowHash },
    });
    assert.equal(result.error, undefined, `${fault}: test runner failed`);
    if (fault === 'control') {
      assert.equal(result.status, 0, result.stderr);
      console.log('Release barrier accepted the original candidate');
      continue;
    }
    assert.notEqual(result.status, 0, `${fault}: release barrier incorrectly accepted bad candidate`);
    const expected = {
      'replaced-pair': /Candidate workflow checksum mismatch/,
      'empty-workflow-hash': /Candidate workflow checksum mismatch/,
      archive: /Candidate checksum mismatch/, commit: /Candidate commit mismatch/,
      version: /Candidate version mismatch/, lockfile: /Candidate lockfile mismatch/,
      'dirty-worktree': /Candidate contains uncommitted work/,
      'missing-manifest': /ENOENT.*manifest\.json/s, 'missing-package': /ENOENT.*package\.tgz/s,
    }[fault];
    assert.match(result.stderr, expected, `${fault}: rejected for an unrelated reason`);
    console.log(`Release barrier correctly rejected ${fault}`);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// Synthetic reports verify only the result validator, never browser behavior.
const report = {
  errors: [], stats: { expected: browserContracts.length, unexpected: 0, flaky: 0, skipped: 0 },
  config: { projects: [{ name: 'chromium', retries: 0, repeatEach: 1 }] },
  suites: [{ specs: browserContracts.map(contract => ({
    title: contract.title, file: `release-tests/${contract.file}`, ok: true,
    tests: [{ projectName: 'chromium', expectedStatus: 'passed', status: 'expected',
      results: [{ status: 'passed', retry: 0, errors: [] }] }],
  })) }],
};
verifyBrowserResults(report, 'chromium');
const faults = {
  skipped: copy => { copy.suites[0].specs[0].tests[0].results[0].status = 'skipped'; },
  'expected-failure': copy => { copy.suites[0].specs[0].tests[0].expectedStatus = 'failed'; },
  'missing-upgrade-contract': copy => { copy.suites[0].specs = copy.suites[0].specs.filter(spec => spec.file !== 'release-tests/upgrade.spec.ts'); },
  'missing-crash-contract': copy => { copy.suites[0].specs = copy.suites[0].specs.filter(spec => spec.file !== 'release-tests/crash-detection.spec.ts'); },
  missing: copy => { copy.suites[0].specs.pop(); },
  duplicate: copy => { copy.suites[0].specs[1].title = copy.suites[0].specs[0].title; },
  'wrong-browser': copy => { copy.suites[0].specs[0].tests[0].projectName = 'webkit'; },
  'retry-enabled': copy => { copy.config.projects[0].retries = 1; },
  timeout: copy => { copy.suites[0].specs[0].tests[0].results[0].status = 'timedOut'; },
  'runner-error': copy => { copy.errors.push({ message: 'setup failed' }); },
};
for (const [fault, mutate] of Object.entries(faults)) {
  const copy = structuredClone(report);
  mutate(copy);
  assert.throws(() => verifyBrowserResults(copy, 'chromium'), { name: 'AssertionError' }, `${fault}: browser gate accepted incomplete evidence`);
  console.log(`Browser result validator correctly rejected ${fault} (synthetic report)`);
}
