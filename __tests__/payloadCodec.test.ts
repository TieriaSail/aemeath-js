import { describe, expect, it } from 'vitest';
import { gzipSync, gunzipSync, deflateSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { decodePayload, encodePayload, gzipJson } from '../src/payload-codec';
import fixtures from '../docs/fixtures/whole-v1.json';

describe('standalone whole-v1', () => {
  it('reads the independently generated fixtures without changing the evidence', async () => {
    expect(await decodePayload(fixtures.valid)).toEqual({ status: 'ok', value: fixtures.value });
    for (const [evidence, status] of [
      [fixtures.corrupt, 'corrupt'], [fixtures.unknownVersion, 'unsupported-version'],
      [{ ...fixtures.valid, codec: 'gzip-json@2' }, 'unsupported-codec'],
      [{ customFormat: 'old' }, 'corrupt'], [null, 'corrupt'],
    ] as const) {
      const result = await decodePayload(evidence);
      expect(result.status).toBe(status);
      expect('evidence' in result && result.evidence).toBe(evidence);
    }
  });

  it.each([0, 1, 9] as const)('interoperates with native gzip for level %i', async level => {
    const value = { large: '中🙂'.repeat(153000), noisy: randomBytes(120000).toString('base64'), rows: Array(1000).fill([1, 'é']) };
    const envelope = encodePayload(value, gzipJson({ level }));
    const json = JSON.stringify(value);
    expect(envelope.rawBytes).toBe(Buffer.byteLength(json));
    expect(gunzipSync(Buffer.from(envelope.data, 'base64')).toString()).toBe(json);
    expect(await decodePayload(envelope)).toEqual({ status: 'ok', value });
  });

  it('rejects invalid UTF-8, bad JSON, wrong lengths, CRC, ISIZE, truncation, padding and multiple members', async () => {
    const { valid } = fixtures;
    const input = Buffer.from(valid.data, 'base64');
    const badSize = Buffer.from(input);
    badSize.writeUInt32LE(0xffffffff, badSize.length - 4);
    for (const bytes of [badSize, Buffer.concat([input, input]), Buffer.concat([input, Buffer.from([0])]),
      input.subarray(0, -1), deflateSync(JSON.stringify(fixtures.value))]) {
      expect((await decodePayload({ ...valid, data: bytes.toString('base64') })).status).toBe('corrupt');
    }
    for (const data of [valid.data.slice(0, -1), valid.data.slice(0, -2) + '= ', 'AA=A', '!!!!', '', 'AB==']) {
      expect((await decodePayload({ ...valid, data })).status).toBe('corrupt');
    }
    for (const raw of [Buffer.from([34, 0xff, 34]), Buffer.from('not-json')]) {
      const data = gzipSync(raw).toString('base64');
      expect((await decodePayload({ ...valid, rawBytes: raw.length, data })).status).toBe('corrupt');
    }
    expect((await decodePayload({ ...valid, rawBytes: 1 })).status).toBe('corrupt');
  });

  it('bounds actual expansion regardless of declared lengths, supports preflight and in-flight abort', async () => {
    const large = encodePayload({ body: 'x'.repeat(1024 ** 2) });
    expect((await decodePayload({ ...large, rawBytes: 1 }, { maxBytes: 65536 })).status).toBe('resource-limit');
    expect((await decodePayload(large, { maxEncodedBytes: 10 })).status).toBe('resource-limit');
    expect((await decodePayload({ ...large, rawBytes: Number.MAX_SAFE_INTEGER })).status).toBe('resource-limit');
    const controller = new AbortController();
    const pending = decodePayload(large, { signal: controller.signal });
    setTimeout(() => controller.abort(), 0);
    expect((await pending).status).toBe('aborted');
    expect((await decodePayload(large, { signal: controller.signal })).status).toBe('aborted');
  });

  it('requires explicit registration for a custom codec and canonical Base64', async () => {
    const codec = { name: 'identity@1', encode: (b: Uint8Array) => b, decode: (b: Uint8Array) => b };
    for (const value of [0, false, '👀', null, {}, []]) {
      const envelope = encodePayload(value, codec);
      expect((await decodePayload(envelope)).status).toBe('unsupported-codec');
      expect(await decodePayload(envelope, { codec })).toEqual({ status: 'ok', value });
    }
    expect((await decodePayload({ ...encodePayload(0, codec), data: 'MB==' }, { codec })).status).toBe('corrupt');
  });
});
