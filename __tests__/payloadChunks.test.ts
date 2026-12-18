import { describe, expect, it, vi } from 'vitest';
import {
  decodePayload, decodePayloadChunks, encodePayload, gzipJson, reassemblePayload,
  splitPayload, type PayloadChunk,
} from '../src/payload-codec';
import { jsonBytes } from '../src/utils/payloadSanitize';

const body = { series: 'demo', values: '微风🌲'.repeat(540) };
const envelope = encodePayload(body, gzipJson({ level: 0 }));
const options = { groupId: 'sample-1', maxBytes: 640 };
const parts = () => splitPayload(envelope, options);

describe('compressed byte chunks', () => {
  it('bounds each serialized envelope, preserves byte boundaries, and decodes once in any order', async () => {
    const chunks = parts();
    expect(chunks.length).toBeGreaterThan(3);
    for (const [i, part] of chunks.entries()) {
      expect(jsonBytes(part)).toBeLessThanOrEqual(options.maxBytes);
      expect(part.index).toBe(i + 1);
      expect(part.total).toBe(chunks.length);
      if (i < chunks.length - 1) expect(part.data).not.toContain('=');
    }
    expect(chunks.map(p => p.data).join('')).toBe(envelope.data);
    const input = [...chunks].reverse().concat({ ...chunks[0]! });
    expect(reassemblePayload(input)).toEqual({ status: 'ok', groupId: options.groupId, envelope });
    const codec = gzipJson();
    const decode = vi.fn(codec.decode);
    expect(await decodePayloadChunks(input, { codec: { ...codec, decode } })).toEqual({
      status: 'ok', groupId: options.groupId, value: body,
    });
    expect(decode).toHaveBeenCalledTimes(1);
    expect((await decodePayload(chunks[0])).status).toBe('corrupt');
  });

  it('reports missing indices and rejects conflicting copies or mixed groups', async () => {
    const all = parts();
    const [first, ...rest] = all;
    expect(reassemblePayload(rest)).toMatchObject({ status: 'incomplete', missing: [1], groupId: options.groupId });
    const other = { ...first!, data: 'AAAA' + first!.data.slice(4) };
    for (const input of [[...all, other], [{ ...first!, groupId: 'second' }, ...rest],
      [{ ...first!, rawBytes: 1 }, ...rest], [{ ...first!, codec: 'test@1' }, ...rest]]) {
      expect((await decodePayloadChunks(input)).status).toBe('conflict');
    }
    expect(reassemblePayload([other, ...rest]).status).toBe('corrupt');
    expect(reassemblePayload([]).status).toBe('incomplete');
  });

  it('checks encoded limits, canonical data, counts, expanded limits and cancellation before decoding', async () => {
    const all = parts();
    const [first, ...rest] = all;
    const codec = gzipJson();
    const decode = vi.fn(codec.decode);
    const opts = { codec: { ...codec, decode } };
    const signal = new AbortController();
    signal.abort();
    expect((await decodePayloadChunks(all, { ...opts, signal: signal.signal })).status).toBe('aborted');
    expect((await decodePayloadChunks(all, { ...opts, maxEncodedBytes: 50 })).status).toBe('resource-limit');
    expect((await decodePayloadChunks(all, { ...opts, maxBytes: 1 })).status).toBe('resource-limit');
    expect(reassemblePayload([{ ...first, total: 129 }]).status).toBe('resource-limit');
    expect(reassemblePayload([{ ...first, kind: 'chunk-v2' }]).status).toBe('unsupported-version');
    expect(reassemblePayload(Array(513).fill(first)).status).toBe('resource-limit');
    for (const bad of [null, undefined, {}, { get data() { throw Error(); } }, { ...first, index: 0 },
      { ...first, index: 1.2 }, { ...first, data: 'x' }, { ...first, data: '!!!!' },
      { ...first, groupId: '' }, { ...first, data: 'AA==' }, { ...first, crc32: 'zzzzzzzz' }]) {
      const input = [bad, ...rest];
      const result = await decodePayloadChunks(input, opts);
      expect(result.status).toBe('corrupt');
      if (result.status !== 'ok') expect(result.evidence).toBe(input);
    }
    expect(decode).not.toHaveBeenCalled();
  });

  it('keeps a one-chunk standalone value readable and supports custom codecs', async () => {
    const codec = { name: 'identity@1', encode: (x: Uint8Array) => x, decode: (x: Uint8Array) => x };
    const one = splitPayload(encodePayload({ n: 3 }, codec), options);
    expect(one).toHaveLength(1);
    expect((await decodePayloadChunks(one)).status).toBe('unsupported-codec');
    expect(await decodePayloadChunks(one, { codec })).toMatchObject({ status: 'ok', value: { n: 3 } });
    const changed: PayloadChunk = { ...one[0]!, crc32: '00000000' };
    expect((await decodePayloadChunks([changed], { codec })).status).toBe('corrupt');
  });

  it('never truncates data when the header or part count exceeds the budget', () => {
    for (const override of [{ maxBytes: 70 }, { maxBytes: NaN }, { maxBytes: 640.5 }, { maxParts: 1 },
      { maxParts: 129 }, { maxParts: 0 }, { groupId: ' ' }]) {
      expect(() => splitPayload(envelope, { ...options, ...override })).toThrow();
    }
    expect(() => splitPayload({ ...envelope, data: '!!!!' }, options)).toThrow();
  });

  it('reads each decode limit once and never turns a broken option into a rejected promise', async () => {
    const calls = { raw: 0, binary: 0, signal: 0 };
    const options = {
      get maxBytes() { if (++calls.raw !== 1) throw Error(); return 100_000; },
      get maxEncodedBytes() { if (++calls.binary !== 1) throw Error(); return 100_000; },
      get signal() { if (++calls.signal !== 1) throw Error(); return undefined; },
    };
    expect(await decodePayloadChunks(parts(), options)).toMatchObject({ status: 'ok', value: body });
    expect(calls).toEqual({ raw: 1, binary: 1, signal: 1 });
    expect((await decodePayloadChunks(parts(), { get codec(): never { throw Error(); } })).status).toBe('corrupt');
  });

  it('rejects alternate cut positions with the same joined data and checksum', () => {
    const input = parts();
    const first = input[0]!, second = input[1]!;
    input[0] = { ...first, data: first.data + second.data.slice(0, 4) };
    input[1] = { ...second, data: second.data.slice(4) };
    expect(reassemblePayload(input).status).toBe('corrupt');
  });
});
