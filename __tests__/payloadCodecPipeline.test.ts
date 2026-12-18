import { afterEach, describe, expect, it, vi } from 'vitest';
import { BeforeSendPlugin } from '../src/plugins/BeforeSendPlugin';
import { PayloadCodecPlugin } from '../src/plugins/PayloadCodecPlugin';
import { initAemeath, resetAemeath } from '../src/singleton';
import { createNoopAdapter } from '../src/platform/noop';
import type { LogEntry } from '../src/types';

const quiet = {
  platform: createNoopAdapter(), enableConsole: false, errorCapture: false,
  browserApiErrors: false, network: { enabled: false }, offlinePersistence: false as const,
};
const codec = {
  name: 'identity-json@1',
  encode: (bytes: Uint8Array) => bytes,
  decode: (bytes: Uint8Array) => bytes,
};
const payloadCodec = { codec, levels: ['info', 'track'], split: false } as const;
afterEach(() => { resetAemeath(); vi.restoreAllMocks(); });

describe('whole payload boundary', () => {
  it('seals exactly one sanitized and redacted record after all ordinary hooks', () => {
    const encode = vi.fn(codec.encode);
    const logger = initAemeath({
      ...quiet, payloadSanitize: { maxBytes: false },
      payloadCodec: { ...payloadCodec, codec: { ...codec, encode } },
      beforeSend(entry) {
        expect(entry.context?.image).toMatch(/^\[omitted:data-url/);
        delete entry.context!.token;
        return entry;
      },
    });
    const seen: LogEntry[] = [];
    logger.use({ name: 'last', priority: 9999, install() {}, afterLog(entry) { entry.context!.tail = 1; } });
    logger.on('log', entry => seen.push(entry));
    logger.track('summary', { context: { token: 'sensitive', image: 'data:image/png;base64,' + 'a'.repeat(900) } });
    expect(encode).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ payloadMode: 'whole-v1', context: { $ap: { codec: codec.name } } });
    const body = JSON.parse(new TextDecoder().decode(encode.mock.calls[0]![0]));
    expect(body.tail).toBe(1);
    expect(body.token).toBeUndefined();
    expect(body.image).toMatch(/^\[omitted:data-url/);
  });

  it('does not reserve application keys or interpret literal placeholder strings', () => {
    const encode = vi.fn(codec.encode);
    const logger = initAemeath({
      ...quiet, payloadCodec: { ...payloadCodec, codec: { ...codec, encode } },
    });
    const fields: Record<string, unknown> = {};
    const alphabet = 'abcdefghijklmnopqrstuvwxyz';
    for (const a of alphabet) for (const b of alphabet) {
      const key = '$' + a + b;
      if (key !== '$ap') fields[key] = { version: 1 };
    }
    const body = { ...fields, text: '[omitted:walk-budget-exceeded]', nested: { $ap: 'ordinary' } };
    logger.track('custom context', { context: body });
    expect(encode).toHaveBeenCalledTimes(1);
    expect(JSON.parse(new TextDecoder().decode(encode.mock.calls[0]![0]))).toEqual(body);
  });

  it.each(['depth', 'budget'] as const)('does not acknowledge an incomplete %s traversal, even after 50 other strips', limit => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const encode = vi.fn(codec.encode);
    const logger = initAemeath({
      ...quiet, payloadCodec: { ...payloadCodec, codec: { ...codec, encode } },
      upload: async () => ({ success: true }),
    });
    const drops = vi.fn();
    const failures = vi.fn();
    const queued = vi.fn();
    logger.on('payload:codec-error', failures);
    logger.on('upload:drop', drops);
    logger.on('upload:enqueued', queued);
    const attachments = Array(55).fill('data:image/png;base64,' + 'a'.repeat(900));
    const rows = limit === 'depth'
      ? Array.from({ length: 15 }).reduce<unknown>(value => ({ value }), 'private')
      : Array.from({ length: 50_001 }, () => ({ value: 'private' }));
    expect(() => logger.track('secret', { context: { attachments, rows } })).not.toThrow();
    expect(queued).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
    expect(failures).toHaveBeenCalledTimes(1);
    expect(drops).toHaveBeenCalledTimes(1);
    expect(drops.mock.calls[0]![0]).toMatchObject({
      reason: 'no-retry', log: { logId: failures.mock.calls[0]![0].logId },
    });
    expect(JSON.stringify([drops.mock.calls, failures.mock.calls])).not.toMatch(/private|secret/);
    expect(logger.getDeliveryStatus().totalPending).toBe(0);
    logger.info('next', { context: { attachments } });
    expect(queued).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it('tracks incomplete traversal per call across temporary level changes and nested logs', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const seen: LogEntry[] = [];
    const dropped = vi.fn();
    const logger = initAemeath({
      ...quiet, payloadCodec,
      beforeSend(entry) {
        if (entry.message !== 'outer') return entry;
        logger.track('inner', { context: { value: 1 } });
        return { ...entry, level: 'track' as LogEntry['level'] };
      },
    });
    logger.on('upload:drop', dropped);
    logger.on('log', entry => seen.push(entry));
    logger.use({
      name: 'temporary-level', priority: 500, install() {},
      afterLog(entry) {
        return entry.message === 'outer' ? { ...entry, level: 'warn' as LogEntry['level'] } : entry;
      },
    });
    const deep = Array.from({ length: 15 }).reduce<unknown>(value => ({ value }), 1);
    logger.track('outer', { context: { deep } });
    expect(seen.map(log => log.message)).toEqual(['inner']);
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(seen[0]?.payloadMode).toBe('whole-v1');
  });

  it.each([false, true])('keeps placeholders outside selected levels, codec enabled=%s', enabled => {
    const seen: LogEntry[] = [];
    const logger = initAemeath({
      ...quiet, payloadSanitize: { maxBytes: false }, payloadCodec: enabled ? payloadCodec : false,
    });
    logger.on('log', entry => seen.push(entry));
    const deep = Array.from({ length: 15 }).reduce<unknown>(value => ({ value }), 1);
    logger.warn('unselected', { context: { deep } });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0]?.context)).toContain('[omitted:depth>12]');
    expect(seen[0]?.payloadMode).toBeUndefined();
  });

  it('does not restore plaintext on a failed redaction', () => {
    const logger = initAemeath({ ...quiet, payloadCodec, beforeSend() { throw new Error('secret'); } });
    const seen = vi.fn();
    const drop = vi.fn();
    logger.on('log', seen);
    logger.on('upload:drop', drop);
    logger.info('secret', { context: { token: 'secret' } });
    expect(seen).not.toHaveBeenCalled();
    expect(drop).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(drop.mock.calls)).not.toContain('secret');
  });
});

describe('codec safety and lifecycle', () => {
  it('keeps the existing unconfigured fallback and never invokes an encoder implicitly', () => {
    const logger = initAemeath({ ...quiet, beforeSend() { throw new Error('redaction'); } });
    const seen: LogEntry[] = [];
    logger.on('log', entry => seen.push(entry));
    logger.info('legacy', { context: { body: 'original' } });
    expect(logger.hasPlugin('payload-codec')).toBe(false);
    expect(seen[0]?.context).toEqual({ body: 'original' });
  });

  it('keeps only explicitly chosen scalar search fields, with no splitting on any level', () => {
    const encode = vi.fn(codec.encode);
    const logger = initAemeath({
      ...quiet,
      payloadCodec: { ...payloadCodec, codec: { ...codec, encode }, keepContextKeys: ['sampleId'] },
      beforeSend(entry) { return entry.message === 'deny' ? null : entry; },
    });
    const seen: LogEntry[] = [];
    logger.on('log', entry => seen.push(entry));
    const body = '文'.repeat(100000);
    logger.info('deny', { context: { body } });
    logger.warn('ordinary', { context: { body } });
    logger.info('selected', { context: { body, sampleId: 'A' } });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.context).toEqual({ body });
    expect(seen[1]?.context).toEqual({ sampleId: 'A', $ap: expect.any(Object) });
    expect(encode).toHaveBeenCalledTimes(1);
    expect(JSON.parse(new TextDecoder().decode(encode.mock.calls[0]![0]))).toEqual({ body, sampleId: 'A' });
  });

  it.each(['before-send', 'payload-sanitize', 'payload-codec'])('rejects removal of %s during processing', name => {
    const logger = initAemeath({ ...quiet, payloadCodec, beforeSend: entry => entry });
    const seen = vi.fn();
    logger.on('log', seen);
    logger.use({ name: 'remove', install() {}, afterLog() { logger.uninstall(name); } });
    logger.info('private', { context: { token: 'private' } });
    expect(seen).not.toHaveBeenCalled();
  });

  it.each([
    { payloadSanitize: false }, { payloadSanitize: { maxBytes: 60000 } },
    { payloadCodec: { ...payloadCodec, split: true } }, { payloadCodec: { ...payloadCodec, levels: [] } },
    { payloadCodec: { ...payloadCodec, codec: { ...codec, name: 'unversioned' } } },
  ])('blocks incompatible settings without throwing or leaking', config => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = initAemeath({ ...quiet, payloadCodec, ...config } as Parameters<typeof initAemeath>[0]);
    const seen = vi.fn();
    const failed = vi.fn();
    logger.on('payload:codec-error', failed);
    logger.on('log', seen);
    logger.info('private');
    expect(seen).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ stage: 'configuration' }));
  });

  it.each(['throw', 'promise', 'invalid', 'rewrite-id', 'rewrite-level', 'fanout', 'same-envelope', 'async-encode', 'bad-encode', 'encoder'])(
    'reports one redacted failure for %s and never restores the input', scenario => {
      const encode = vi.fn((bytes: Uint8Array) => {
        if (scenario === 'encoder') throw new Error('private');
        if (scenario === 'async-encode') return Promise.reject(new Error('private')) as never;
        if (scenario === 'bad-encode') return 'private' as never;
        return bytes;
      });
      const dropped = vi.fn();
      const logger = initAemeath({
        ...quiet, payloadCodec: { ...payloadCodec, codec: { ...codec, encode } },
        upload: async () => ({ success: true }), onDrop: dropped,
        beforeSend(entry) {
          if (scenario === 'throw') throw new Error('private');
          if (scenario === 'promise') return Promise.reject(new Error('private')) as never;
          if (scenario === 'invalid') return 123 as never;
          if (scenario === 'rewrite-id') entry.logId = 'rewritten';
          if (scenario === 'rewrite-level') entry.level = 'error' as never;
          if (scenario === 'same-envelope') entry.context = { $ap: {} };
          return entry;
        },
      });
      if (scenario === 'fanout') logger.use({ name: 'fanout', install() {}, afterLog: entry => [entry, entry] });
      const seen = vi.fn();
      const failure = vi.fn(() => logger.info('recursive'));
      logger.on('log', seen);
      logger.on('payload:codec-error', failure);
      logger.info('private', { context: { token: 'private' } });
      expect(seen).not.toHaveBeenCalled();
      expect(dropped).toHaveBeenCalledTimes(1);
      expect(failure).toHaveBeenCalledTimes(1);
      expect(JSON.stringify([dropped.mock.calls, failure.mock.calls])).not.toContain('private');
      expect(logger.getDeliveryStatus().totalPending).toBe(0);
    },
  );
});

describe('unreadable options and empty selections', () => {
  it('contains an inaccessible sanitizer setting without assuming clean-only', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const payloadSanitize = { get maxBytes(): false { throw new Error('host failure'); } };
    const logger = initAemeath({ ...quiet, payloadCodec, payloadSanitize });
    const seen = vi.fn();
    logger.on('log', seen);
    logger.info('private');
    expect(seen).not.toHaveBeenCalled();
  });

  it('does not pass a sparse set of levels as an explicitly selected policy', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = initAemeath({ ...quiet, payloadCodec: { ...payloadCodec, levels: Array(1) } });
    const seen = vi.fn();
    logger.on('log', seen);
    logger.info('private');
    expect(seen).not.toHaveBeenCalled();
  });
});

describe('configuration snapshot', () => {

  it('does not activate inherited options or probe absent proxy keys on upgrade', () => {
    for (const options of [
      Object.assign(Object.create({ payloadCodec, deduplication: { strategy: 'logId' } }), quiet),
      new Proxy(quiet, {
        get(target, key, receiver) {
          if (key === 'payloadCodec' || key === 'deduplication') throw new Error('unknown key');
          return Reflect.get(target, key, receiver);
        },
      }),
    ]) {
      const logger = initAemeath(options);
      expect(logger.hasPlugin('payload-codec')).toBe(false);
      expect(logger.hasPlugin('deduplication')).toBe(false);
      const seen: LogEntry[] = [];
      logger.on('log', log => seen.push(log));
      logger.track('legacy', { context: { key: 'original' } });
      expect(seen.map(log => log.context)).toEqual([{ key: 'original' }]);
      resetAemeath();
    }
  });

  it('keeps an active uploader on its original wire format and byte policy', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = initAemeath({ ...quiet, upload: async () => ({ success: true }), payloadSanitize: { maxBytes: 2048 } });
    const sanitizer = logger.getPluginInstance('payload-sanitize');
    const late = initAemeath({ payloadCodec, payloadSanitize: { maxBytes: false }, deduplication: { strategy: 'logId' } });
    expect(late).toBe(logger);
    expect(logger.hasPlugin('payload-codec')).toBe(false);
    expect(logger.hasPlugin('deduplication')).toBe(false);
    expect(logger.getPluginInstance('payload-sanitize')).toBe(sanitizer);
    const rejected = vi.fn();
    logger.on('payload:rejected', rejected);
    logger.track('oversize', { context: { body: 'x'.repeat(4000) } });
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ maxBytes: 2048 }));
  });

  it('reads a lazy opt-in once, before installing any plugins', () => {
    let reads = 0;
    const logger = initAemeath({
      ...quiet, get payloadCodec() { return ++reads === 1 ? payloadCodec : undefined; },
    });
    const seen: LogEntry[] = [];
    logger.on('log', entry => seen.push(entry));
    logger.info('one');
    expect(reads).toBe(1);
    expect(seen[0]?.payloadMode).toBe('whole-v1');
  });

  it('blocks an unreadable codec opt-in without throwing at startup', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = initAemeath({ ...quiet, get payloadCodec(): never { throw new Error('secret'); } });
    const seen = vi.fn();
    logger.on('log', seen);
    logger.info('private');
    expect(seen).not.toHaveBeenCalled();
  });
});

it('honors an application subclass overriding afterLog on the manual path', () => {
  class Redaction extends BeforeSendPlugin {
    override afterLog(entry: LogEntry) {
      delete entry.context!.token;
      return entry;
    }
  }
  const logger = initAemeath({ ...quiet, payloadSanitize: { maxBytes: false } });
  logger.uninstall('before-send');
  logger.use(new Redaction());
  const encode = vi.fn(codec.encode);
  logger.use(new PayloadCodecPlugin({ ...payloadCodec, codec: { ...codec, encode } }));
  logger.info('report', { context: { token: 'private', body: 42 } });
  expect(JSON.parse(new TextDecoder().decode(encode.mock.calls[0]![0]))).toEqual({ body: 42 });
});
describe('adding a codec to a logger created without upload', () => {
  it('applies the first redactor read from late configuration exactly once', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = initAemeath(quiet);
    const seen = vi.fn();
    const filter = vi.fn(() => null);
    let reads = 0;
    logger.on('log', seen);
    initAemeath({ payloadCodec, get beforeSend() { return ++reads === 1 ? filter : undefined; } });
    logger.track('sample', { context: { secret: 'private' } });
    expect(reads).toBe(1);
    expect(filter).toHaveBeenCalledTimes(1);
    expect(seen).not.toHaveBeenCalled();
  });

  it('blocks an inaccessible late redactor without throwing into the host', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = initAemeath(quiet);
    const seen = vi.fn();
    logger.on('log', seen);
    expect(() => initAemeath({
      payloadCodec, get beforeSend(): never { throw Error('inaccessible hook'); },
    })).not.toThrow();
    logger.track('sample');
    expect(seen).not.toHaveBeenCalled();
  });
});
