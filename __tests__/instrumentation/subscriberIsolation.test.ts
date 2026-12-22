// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { instrumentFetch, _resetFetchInstrumentation } from '../../src/instrumentation/fetch';
import { instrumentXHR, _resetXHRInstrumentation } from '../../src/instrumentation/xhr';
import { instrumentMiniAppRequest } from '../../src/instrumentation/miniapp-request';
import { ObservationSession } from '../../src/observation/session';
import type { InstrumentOptions, NetworkEvent } from '../../src/instrumentation/types';

const url = 'https://example.invalid/resource';
const input = '{"value":"in"}';
const output = '{"code":42,"message":"out"}';
const policy = (allow: boolean): InstrumentOptions => ({
  shouldCapture: () => true,
  captureRequestBody: allow,
  captureResponseBody: allow,
  maxResponseBodySize: 1024,
});

function host() {
  let finish!: (failed: boolean) => void;
  const failure = new Error('offline');
  const task = {};
  const api = {
    request(options: Record<string, unknown>) {
      finish = (failed) =>
        (options[failed ? 'fail' : 'success'] as Function)(
          failed ? { errMsg: 'offline' } : { statusCode: 200, data: JSON.parse(output) },
        );
      return task;
    },
  };
  const fakeFetch = vi.fn(
    () =>
      new Promise<Response>((resolve, reject) => {
        finish = (failed) =>
          failed ? reject(failure) : resolve(Response.json(JSON.parse(output)));
      }),
  );
  class XHR extends EventTarget {
    open(_method: string, _url: string) {}
    send(_body?: string) {
      finish = (failed) => this.dispatchEvent(new Event(failed ? 'error' : 'loadend'));
    }
    responseType = 'text';
    responseText = output;
    status = 200;
  }
  vi.stubGlobal('window', { fetch: fakeFetch, XMLHttpRequest: XHR });
  vi.stubGlobal('XMLHttpRequest', XHR);
  return { api, task, failure, XHR, finish: (failed = false) => finish(failed) };
}

afterEach(() => {
  _resetFetchInstrumentation();
  _resetXHRInstrumentation();
  vi.unstubAllGlobals();
});

describe.each(['fetch', 'xhr', 'request'])('%s subscriber boundaries', (kind) => {
  it('isolates a rejected async observer without reading unrelated then getters', async () => {
    const { api, task, XHR, finish, failure } = host();
    const subscribe = (handler: (event: NetworkEvent) => void) => {
      if (kind === 'fetch') return instrumentFetch(handler, policy(false));
      if (kind === 'xhr') return instrumentXHR(handler, policy(false));
      return instrumentMiniAppRequest(api, handler, policy(false));
    };
    let calls = 0;
    const failing = async () => {
      calls++;
      await Promise.resolve();
      throw new Error('observer only');
    };
    const getter = vi.fn(() => { throw new Error('unexpected conversion'); });
    const other = vi.fn(() => Object.defineProperty({}, 'then', { get: getter }));
    const remove = [subscribe(failing), subscribe(other)];
    try {
      let pending: Promise<Response> | undefined;
      if (kind === 'fetch') pending = window.fetch(url);
      else if (kind === 'xhr') {
        const xhr = new XHR();
        xhr.open('GET', url);
        xhr.send();
      } else expect(api.request({ url, fail: vi.fn() })).toBe(task);
      finish(true);
      if (pending) await expect(pending).rejects.toBe(failure);
      // Let the runner report any unhandled rejection before teardown.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(calls).toBe(1);
      expect(other).toHaveBeenCalledOnce();
      expect(getter).not.toHaveBeenCalled();
    } finally {
      for (const stop of remove) stop();
    }
  });

  it.each([false, true])(
    'projects only the initial, still permitted fields (failure=%s)',
    async (failed) => {
      const { api, task, XHR, failure, finish } = host();
      const initial = [window.fetch, XHR.prototype.send, api.request];
      const off: Array<() => void> = [];
      function subscribe(options: InstrumentOptions) {
        const events: NetworkEvent[] = [];
        const handler = (event: NetworkEvent) => {
          events.push(event);
        };
        const stop =
          kind === 'fetch'
            ? instrumentFetch(handler, options)
            : kind === 'xhr'
              ? instrumentXHR(handler, options)
              : instrumentMiniAppRequest(api, handler, options);
        off.push(stop);
        return { stop, events };
      }
      const full = subscribe(policy(true));
      const denied = subscribe(policy(false));
      const muted = subscribe({ ...policy(true), shouldCapture: () => false });
      const removed = subscribe(policy(true));
      const changing = policy(true);
      const revoked = subscribe(changing);
      const initiallyOff = policy(false);
      const expanded = subscribe(initiallyOff);
      expect([window.fetch, XHR.prototype.send, api.request]).not.toEqual(initial);
      let response: Promise<Response> | undefined;
      if (kind === 'fetch') response = window.fetch(url, { method: 'POST', body: input });
      else if (kind === 'xhr') {
        const xhr = new XHR();
        xhr.open('POST', url);
        xhr.send(input);
      } else expect(api.request({ url, data: JSON.parse(input) })).toBe(task);
      removed.stop();
      const late = subscribe(policy(true));
      changing.captureRequestBody = changing.captureResponseBody = false;
      initiallyOff.captureRequestBody = initiallyOff.captureResponseBody = true;
      finish(failed);
      if (response) {
        if (failed) await expect(response).rejects.toBe(failure);
        else expect(await (await response).text()).toBe(output);
      }
      await vi.waitFor(() => expect(full.events).toHaveLength(1));
      expect(full.events[0]!.requestBody).toEqual({ value: 'in' });
      if (!failed) expect(full.events[0]!.responseCode).toBe(42);
      for (const { events } of [denied, revoked, expanded]) {
        expect(events).toHaveLength(1);
        expect(events[0]).not.toBe(full.events[0]);
        for (const field of [
          'requestBody',
          'responseBody',
          'responseCode',
          'responseMessage',
          'responseBodyTruncated',
        ]) {
          expect(events[0]).not.toHaveProperty(field);
        }
      }
      expect([...late.events, ...removed.events, ...muted.events]).toEqual([]);
      off.reverse().forEach((stop) => stop());
      expect([window.fetch, XHR.prototype.send, api.request]).toEqual(initial);
    },
  );
});

it('does not use another subscriber’s XHR limit or parse fields beyond that limit', () => {
  const { XHR, finish } = host();
  const small = vi.fn();
  const large = vi.fn();
  instrumentXHR(small, { ...policy(true), maxResponseBodySize: 4 });
  instrumentXHR(large, policy(true));
  const xhr = new XHR();
  xhr.open('GET', url);
  xhr.send();
  finish();
  expect(small.mock.calls[0]![0].responseBody).toBe(output.slice(0, 4));
  expect(small.mock.calls[0]![0].responseCode).toBeUndefined();
  expect(large.mock.calls[0]![0].responseMessage).toBe('out');
});

it('does not turn a failed XHR send into a second observer or leak a reused request', () => {
  const { XHR, finish } = host();
  const failure = new Error('invalid send');
  const send = XHR.prototype.send;
  const observed = vi.fn();
  let reject = true;
  XHR.prototype.send = function () {
    if (reject) throw failure;
    return send.call(this);
  };
  instrumentXHR(observed, policy(true));
  const xhr = new XHR();
  xhr.open('POST', url);
  expect(() => xhr.send(input)).toThrow(failure);
  reject = false;
  xhr.open('GET', url);
  xhr.send();
  finish();
  expect(observed).toHaveBeenCalledTimes(1);
  expect(observed.mock.calls[0]![0].requestBody).toBeUndefined();
});

it.each(['success', 'fail', 'complete'])(
  'preserves miniapp %s receiver, arguments, return and business exception',
  (key) => {
    const receiver = {};
    let requestThis: unknown;
    let captured!: Record<string, unknown>;
    const api = {
      request(options: Record<string, unknown>) {
        requestThis = this;
        captured = options;
      },
    };
    const businessError = new Error('business');
    const callback = vi.fn(function (this: unknown, _res: object, value: unknown) {
      if (value === businessError) throw businessError;
      return this;
    });
    const observed = vi.fn(() => {
      throw new Error('diagnostic');
    });
    const stop = instrumentMiniAppRequest(api, observed, policy(true));
    api.request.call(receiver, { url, [key]: callback });
    const res = { statusCode: 200, data: { code: 4 } };
    const invoke = (value: unknown) => (captured[key] as Function).call(receiver, res, value);
    expect(invoke(7)).toBe(receiver);
    expect(requestThis).toBe(receiver);
    expect(callback).toHaveBeenCalledWith(res, 7);
    expect(() => invoke(businessError)).toThrow(businessError);
    expect(callback).toHaveBeenCalledTimes(2);
    if (key !== 'complete') expect(observed).toHaveBeenCalled();
    stop();
  },
);

it('never reads data just to forward options or to serve a filtered subscriber', () => {
  const getter = vi.fn(() => 'private');
  const observer = vi.fn();
  const api = {
    request(options: Record<string, unknown>) {
      (options.success as Function)(
        Object.defineProperty({ statusCode: 200 }, 'data', { get: getter }),
      );
    },
  };
  instrumentMiniAppRequest(api, observer, policy(false));
  instrumentMiniAppRequest(api, vi.fn(), { ...policy(true), shouldCapture: () => false });
  api.request(Object.defineProperty({ url }, 'data', { get: getter, enumerable: true }));
  expect(observer).toHaveBeenCalledOnce();
  expect(getter).not.toHaveBeenCalled();
});

it('does not let filter errors or stale wrappers intercept business calls', async () => {
  const { XHR, finish } = host();
  const broken = {
    ...policy(true),
    shouldCapture: () => {
      throw new Error('filter');
    },
  };
  instrumentXHR(vi.fn(), broken);
  const xhr = new XHR();
  xhr.open('GET', url);
  xhr.send();
  finish();
  const old = instrumentFetch(vi.fn(), policy(true));
  const previous = window.fetch;
  window.fetch = (...args) => previous(...args);
  old();
  const observer = vi.fn();
  const stop = instrumentFetch(observer, policy(false));
  const p = window.fetch(url);
  finish();
  await p;
  expect(observer).toHaveBeenCalledTimes(1);
  stop();
});

it('forwards extracted and explicit calls exactly once, including synchronous native failures', async () => {
  const sentinel = new TypeError('native receiver');
  const ok = {};
  const calls: unknown[][] = [];
  const native = function (this: unknown, ...args: unknown[]) {
    calls.push([this, ...args]);
    if (this !== ok) throw sentinel;
    return Promise.resolve(new Response('ok'));
  };
  vi.stubGlobal('window', { fetch: native });
  const observed = vi.fn();
  const stop = instrumentFetch(observed, policy(false));
  const patched = window.fetch;
  expect(patched).not.toBe(native);
  for (const receiver of [undefined, null, {}, ok]) {
    for (const fn of [native, patched]) {
      if (receiver === ok) {
        expect((await Reflect.apply(fn, receiver, [url])).status).toBe(200);
      } else {
        let failure: unknown;
        try {
          Reflect.apply(fn, receiver, [url]);
        } catch (error) {
          failure = error;
        }
        expect(failure).toBe(sentinel);
      }
      expect(calls[calls.length - 1]).toEqual([receiver, url]);
    }
  }
  expect(calls).toHaveLength(8);
  expect(observed).toHaveBeenCalledOnce();
  stop();
});

it('retains the original thrown callback error even when diagnostic reads fail', () => {
  const original = new Error('callback');
  const error = new Error('read');
  const api = {
    request(o: Record<string, unknown>) {
      return (o.success as Function)({
        get statusCode() {
          throw error;
        },
      });
    },
  };
  const stop = instrumentMiniAppRequest(api, vi.fn(), policy(true));
  let thrown: unknown;
  try {
    api.request({
      url,
      success() {
        throw original;
      },
    });
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBe(original);
  stop();
});

it('honors a tighter Fetch filter installed while the response body is being read', async () => {
  let finish!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => {
        controller.enqueue(new TextEncoder().encode(output));
        controller.close();
      };
    },
  });
  const original = new Response(body, { headers: { 'content-type': 'application/json' } });
  vi.stubGlobal('window', { fetch: async () => original });
  const options = policy(true);
  const observed = vi.fn();
  const stop = instrumentFetch(observed, options);
  const response = await window.fetch(url);
  options.shouldCaptureResponseBody = () => false;
  finish();
  expect(await response.text()).toBe(output);
  await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
  const event = observed.mock.calls[0]![0];
  expect(event.status).toBe(200);
  expect(event).not.toHaveProperty('responseBody');
  expect(event).not.toHaveProperty('responseCode');
  stop();
});

it('keeps mutable miniapp bodies private to the host and each allowed observer', () => {
  const data = { nested: { count: 1 } };
  const result = { data: { nested: { count: 2 } }, statusCode: 200 };
  const success = vi.fn();
  const api = {
    request(options: Record<string, unknown>) {
      return (options.success as Function)(result);
    },
  };
  const first = vi.fn((event: NetworkEvent) => {
    (event.requestBody as typeof data).nested.count = 3;
    (event.responseBody as typeof data).nested.count = 4;
  });
  const second = vi.fn();
  const removeFirst = instrumentMiniAppRequest(api, first, policy(true));
  const removeSecond = instrumentMiniAppRequest(api, second, policy(true));
  api.request({ url, data, success });
  expect(first).toHaveBeenCalledOnce();
  expect(first.mock.calls[0]![0].responseBody).toEqual({ nested: { count: 4 } });
  expect(success.mock.calls[0]![0]).toBe(result);
  expect(data.nested.count).toBe(1);
  expect(result.data.nested.count).toBe(2);
  expect(second.mock.calls[0]![0].requestBody).toEqual(data);
  expect(second.mock.calls[0]![0].responseBody).toEqual(result.data);
  removeSecond();
  removeFirst();
});

it('lets the host alone evaluate fetch option accessors and retains native exceptions', async () => {
  vi.stubGlobal('window', { fetch: globalThis.fetch });
  const saved = window.fetch;
  const expected = new Error('first read');
  const host = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    new Response([init?.method, init?.body].join('/')),
  );
  window.fetch = host;
  const stop = instrumentFetch(vi.fn(), policy(true));
  try {
    expect(window.fetch).not.toBe(host);
    for (const fetcher of [host, window.fetch]) {
      const getMethod = vi.fn(() => 'POST');
      const getBody = vi.fn(() => 'one');
      const init = Object.create({ get method() { return getMethod(); } }, {
        body: { enumerable: true, get: getBody },
      });
      expect(await (await fetcher('/one', init)).text()).toBe('POST/one');
      expect(getMethod).toHaveBeenCalledOnce();
      expect(getBody).toHaveBeenCalledOnce();
      const once = vi.fn().mockImplementationOnce(() => { throw expected; }).mockReturnValue('later');
      await expect(fetcher('/error', { method: 'POST', get body() { return once(); } })).rejects.toBe(expected);
      expect(once).toHaveBeenCalledOnce();
    }
    expect(host).toHaveBeenCalledTimes(4);
  } finally {
    stop();
    window.fetch = saved;
  }
});

it('keeps response filters from changing the host headers', async () => {
  vi.stubGlobal('window', { fetch: globalThis.fetch });
  const saved = window.fetch;
  const original = new Response('ok', { headers: { 'content-type': 'application/octet-stream' } });
  window.fetch = async () => original;
  const filter = vi.fn(({ headers }: { headers: Headers }) => {
    headers.set('content-type', 'text/plain');
    return false;
  });
  const stop = instrumentFetch(vi.fn(), { ...policy(true), shouldCaptureResponseBody: filter });
  const seen = vi.fn();
  const second = instrumentFetch(seen, policy(true));
  try {
    const response = await window.fetch('/file');
    expect(filter).toHaveBeenCalledOnce();
    expect(response).toBe(original);
    expect(await response.text()).toBe('ok');
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    await vi.waitFor(() => expect(seen).toHaveBeenCalledOnce());
    expect(seen.mock.calls[0]![0]).not.toHaveProperty('responseBody');
    second();
  } finally {
    stop();
    window.fetch = saved;
  }
});

it('does not consume miniapp option and result getters before the business code', () => {
  const getter = vi.fn(() => url);
  const read = vi.fn(() => ({ count: 1 }));
  const observed = vi.fn();
  const api = {
    request(options: Record<string, unknown>) {
      const href = options.url;
      return (options.success as Function)({ statusCode: 200, href, get data() { return read(); } });
    },
  };
  const original = api.request;
  const off = instrumentMiniAppRequest(api, observed, policy(true));
  try {
    expect(api.request).not.toBe(original);
    const callback = vi.fn(result => result.data.count);
    expect(api.request({ get url() { return getter(); }, success: callback })).toBe(1);
    expect(api.request({ url, success: callback })).toBe(1);
    expect(getter).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(observed).toHaveBeenCalled();
  } finally {
    off();
  }
});

it.each(['fetch', 'open', 'send', 'request'] as const)(
  'skips a locked %s without retaining a partial patch or a stale subscriber',
  async key => {
    const { XHR, api, finish } = host();
    const target = key === 'fetch' ? window : key === 'request' ? api : XHR.prototype;
    const initial = () => [window.fetch, XHR.prototype.open, XHR.prototype.send, api.request];
    const original = initial();
    const observe = (handler: () => void) => key === 'fetch'
      ? instrumentFetch(handler, policy(false))
      : key === 'request' ? instrumentMiniAppRequest(api, handler, policy(false))
      : instrumentXHR(handler, policy(false));
    const skipped = vi.fn(), active = vi.fn();
    Object.defineProperty(target, key, { writable: false });
    const noop = observe(skipped);
    expect(initial()).toEqual(original);
    Object.defineProperty(target, key, { writable: true });
    const stop = observe(active);
    expect(initial()).not.toEqual(original);
    if (key === 'fetch') {
      const pending = window.fetch(url);
      finish();
      await pending;
    } else if (key === 'request') {
      api.request({ url, success: vi.fn() });
      finish();
    } else {
      const xhr = new XHR();
      xhr.open('GET', url);
      xhr.send();
      finish();
    }
    expect(active).toHaveBeenCalledOnce();
    expect(skipped).not.toHaveBeenCalled();
    noop();
    stop();
    expect(initial()).toEqual(original);
  },
);

it('leaves URL accessors to the host when observing fetch and XHR', async () => {
  host();
  const proto = XMLHttpRequest.prototype;
  const originalOpen = proto.open;
  const marker = new Error('host conversion');
  const href = vi.fn(() => { throw marker; });
  const target = Object.defineProperty(new URL('https://example.invalid/'), 'href', { get: href });
  window.fetch = async input => new Response((input as URL).href);
  proto.open = function (_method: string, url: string | URL) { void (url as URL).href; };
  const saved = [window.fetch, proto.open];
  const offFetch = instrumentFetch(vi.fn(), policy(false));
  const offXHR = instrumentXHR(vi.fn(), policy(false));
  try {
    expect(window.fetch).not.toBe(saved[0]);
    expect(proto.open).not.toBe(saved[1]);
    await expect(window.fetch(target)).rejects.toBe(marker);
    expect(() => new XMLHttpRequest().open('GET', target)).toThrow(marker);
    expect(href).toHaveBeenCalledTimes(2);
  } finally {
    offFetch();
    offXHR();
    proto.open = originalOpen;
  }
});

it.each(['success', 'fail'])('leaves miniapp %s metadata and nested accessors to the host', key => {
  const marker = new Error('first application read');
  const read = vi.fn(() => { throw marker; });
  const nested = vi.fn(() => 'sample');
  const field = key === 'success' ? 'statusCode' : 'errMsg';
  const result = Object.defineProperty({ data: { get value() { return nested(); } } }, field, { get: read });
  const api = { request(options: Record<string, unknown>) { return (options[key] as Function)(result); } };
  const observed = vi.fn();
  const original = api.request;
  const off = instrumentMiniAppRequest(api, observed, policy(true));
  try {
    expect(api.request).not.toBe(original);
    const cb = vi.fn((res: Record<string, unknown>) => res[field]);
    expect(() => api.request({ url, [key]: cb })).toThrow(marker);
    expect(cb).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(nested).not.toHaveBeenCalled();
  } finally { off(); }
});

it('snapshots plain request data at dispatch without invoking application getters', () => {
  let reply!: () => unknown;
  const api = { request(options: Record<string, unknown>) {
    reply = () => (options.success as Function)(result);
  } };
  const nested = vi.fn(() => 'sample');
  const data = { list: [{ value: 1 }] };
  const result = { statusCode: 200, data: { get content() { return nested(); } } };
  const observed = vi.fn();
  const off = instrumentMiniAppRequest(api, observed, policy(true));
  try {
    api.request({ url, data, success: (r: typeof result) => r.data.content });
    data.list[0]!.value = 2;
    expect(reply()).toBe('sample');
    expect(nested).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledOnce();
    expect(observed.mock.calls[0]![0].requestBody).toEqual({ list: [{ value: 1 }] });
    expect(observed.mock.calls[0]![0].responseBody).toBeUndefined();
  } finally { off(); }
});

it('does not retain a reference to a previous request through a reused options object', () => {
  const { api, finish } = host();
  const observed = vi.fn();
  const off = instrumentMiniAppRequest(api, observed, policy(true));
  const data = { id: 7 };
  try {
    api.request({ url, data, success: vi.fn() });
    data.id = 8;
    finish();
    expect(observed.mock.calls[0]![0].requestBody).toEqual({ id: 7 });
  } finally { off(); }
});

it.each([true, false])('releases pending XHR observers when the remaining subscriber matched = %s', matches => {
  const { XHR, finish } = host();
  const first = vi.fn();
  const second = vi.fn();
  const off = instrumentXHR(first, policy(true));
  const end = instrumentXHR(second, { ...policy(false), shouldCapture: () => matches });
  try {
    const xhr = new XHR();
    const remove = vi.spyOn(xhr, 'removeEventListener');
    xhr.open('POST', url);
    xhr.send(input);
    off();
    expect(remove).toHaveBeenCalledTimes(matches ? 0 : 5);
    finish();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(matches ? 1 : 0);
    expect(remove).toHaveBeenCalledTimes(5);
  } finally {
    off();
    end();
  }
});

describe.each(['fetch', 'xhr', 'request'])('%s dispatch context', kind => {
  it.each(['navigate', 'revoke', 'switch'])('pins identity and applies %s at completion', async change => {
    const { api, task, XHR, finish } = host();
    const grant = { mode: 'send', policyVersion: 'p1' } as const;
    const session = new ObservationSession({ scope: 'sample', identityEpoch: 1, grant });
    const initial = session.startView('route')!;
    const action = session.startAction('open')!;
    const seen: NetworkEvent[] = [];
    const other: NetworkEvent[] = [];
    function attach(events: NetworkEvent[], options: InstrumentOptions) {
      const notify = (event: NetworkEvent) => { events.push(event); };
      return kind === 'fetch' ? instrumentFetch(notify, options)
        : kind === 'xhr' ? instrumentXHR(notify, options)
          : instrumentMiniAppRequest(api, notify, options);
    }
    const remove = [
      attach(seen, { ...policy(true), startObservation: action.request }),
      attach(other, policy(false)),
    ];
    try {
      let pending: Promise<Response> | undefined;
      if (kind === 'fetch') pending = window.fetch(url, { method: 'POST', body: input });
      else if (kind === 'xhr') {
        const xhr = new XHR();
        xhr.open('POST', url);
        xhr.send(input);
      } else expect(api.request({ url, data: input })).toBe(task);
      if (change === 'switch') { session.changeIdentity(2); session.authorize(grant); }
      if (change === 'revoke') session.revoke();
      const current = session.startView('route');
      finish();
      if (pending) expect((await pending).status).toBe(200);
      await vi.waitFor(() => expect(other).toHaveLength(1));
      expect(other[0]).not.toHaveProperty('link');
      if (change === 'navigate') {
        expect(seen).toHaveLength(1);
        expect(seen[0].link).toMatchObject({ viewId: initial.link.viewId, identityEpoch: 1,
          observedViewId: current!.link.viewId, actionId: action.link.actionId, resourceId: expect.any(String) });
        expect(seen[0].requestBody).toBeUndefined();
        expect(seen[0].responseBody).toBeUndefined();
      } else expect(seen).toEqual([]);
    } finally { remove.forEach(off => off()); }
  });
});


it('checks the request grant before inspecting a late response', async () => {
  host();
  const s = new ObservationSession({ scope: 'demo', identityEpoch: 1,
    grant: { mode: 'send', policyVersion: 'p1', bodies: true } });
  const status = vi.fn(() => 200);
  const clone = vi.fn();
  const original = Object.defineProperty(new Response('business'), 'status', { get: status });
  Object.defineProperty(original, 'clone', { value: clone });
  const raw = window.fetch = async () => original;
  const notify = vi.fn();
  const off = instrumentFetch(notify, { ...policy(true), startObservation: s.startResource });
  try {
    expect(window.fetch).not.toBe(raw);
    const pending = window.fetch(url);
    s.revoke();
    expect(await pending).toBe(original);
    expect(await original.text()).toBe('business');
    expect(status).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  } finally { off(); }
});

it.each(['xhr', 'request'])('leaves %s metadata untouched after revocation', kind => {
  const { XHR, finish } = host();
  const session = new ObservationSession({ scope: 'demo', identityEpoch: 1,
    grant: { mode: 'send', policyVersion: 'p1', bodies: true } });
  const options = { ...policy(true), startObservation: session.startResource };
  const notify = vi.fn(), business = vi.fn(), inspected = vi.fn(() => 200);
  if (kind === 'xhr') {
    const raw = XHR.prototype.send;
    const off = instrumentXHR(notify, options);
    try {
      expect(XHR.prototype.send).not.toBe(raw);
      const xhr = new XHR();
      Object.defineProperty(xhr, 'status', { get: inspected });
      xhr.addEventListener('loadend', business);
      xhr.open('GET', url);
      xhr.send();
      session.revoke();
      finish();
    } finally { off(); }
  } else {
    let complete!: Function;
    const api = { request(o: Record<string, unknown>) { complete = o.success as Function; } };
    const raw = api.request;
    const off = instrumentMiniAppRequest(api, notify, options);
    try {
      expect(api.request).not.toBe(raw);
      api.request({ url, success: business });
      session.revoke();
      complete(new Proxy({ statusCode: 200 }, {
        getOwnPropertyDescriptor(t, p) { inspected(); return Reflect.getOwnPropertyDescriptor(t, p); },
      }));
    } finally { off(); }
  }
  expect(business).toHaveBeenCalledTimes(1);
  expect(inspected).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it('preserves a late fetch failure without inspecting the rejection after logout', async () => {
  host();
  const inspected = vi.fn(() => 'PRIVATE');
  const reason = Object.defineProperty({}, 'message', { get: inspected });
  const raw = window.fetch = async () => { throw reason; };
  const session = new ObservationSession({ scope: 'demo', identityEpoch: 1,
    grant: { mode: 'send', policyVersion: 'p1' } });
  const notify = vi.fn();
  const off = instrumentFetch(notify, { ...policy(false), startObservation: session.startResource });
  try {
    expect(window.fetch).not.toBe(raw);
    const result = window.fetch(url).then(() => false, e => e === reason);
    session.changeIdentity(2);
    expect(await result).toBe(true);
    expect(inspected).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  } finally { off(); }
});

it('does not inspect an outstanding reader result after its last grant was withdrawn', async () => {
  host();
  const s = new ObservationSession({ scope: 'demo', identityEpoch: 1,
    grant: { mode: 'send', policyVersion: 'p', bodies: true } });
  const value = vi.fn(() => new Uint8Array([1]));
  const cancel = vi.fn(async () => {});
  let finish!: (v: unknown) => void;
  const read = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const response = Response.json({ ok: true });
  Object.defineProperty(response, 'clone', { value: () => ({
    headers: response.headers, body: { getReader: () => ({ read, cancel, releaseLock() {} }) },
  }) });
  const raw = window.fetch = async () => response;
  const notify = vi.fn();
  const off = instrumentFetch(notify, { ...policy(true), startObservation: s.startResource });
  try {
    expect(window.fetch).not.toBe(raw);
    expect(await window.fetch(url)).toBe(response);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    s.revoke();
    finish(Object.defineProperty({ done: false }, 'value', { get: value }));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
    expect(value).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  } finally { off(); }
});
