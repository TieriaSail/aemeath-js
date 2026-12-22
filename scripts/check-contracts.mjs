import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const read = name => readFileSync(new URL('../contracts/' + name, import.meta.url));
const lines = read('SHA256SUMS').toString().trim().split(/\r?\n/);
const required = new Set(['events-v1.schema.json', 'link-v1.schema.json', 'examples.json',
  'receipts-v1.schema.json', 'segment-receipt-v1.schema.json']);
assert.equal(lines.length, required.size);
for (const line of lines) {
  const [, expected, file] = line.match(/^([0-9a-f]{64})  ([a-z0-9.-]+\.json)$/) ?? [];
  assert.ok(file && required.delete(file), 'Missing, duplicate or unknown contract');
  assert.equal(createHash('sha256').update(read(file)).digest('hex'), expected, file);
}
console.log('Protocol schemas and fixtures verified');
