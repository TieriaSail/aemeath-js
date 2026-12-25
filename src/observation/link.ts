/** Wire identifiers are opaque. Account names, raw URLs and credentials are not link fields. */
export interface LinkV1 {
  readonly version: 1;
  readonly scope: string;
  readonly identityEpoch: number;
  readonly runtimeId: string;
  readonly sessionId: string;
  readonly policyVersion: string;
  readonly viewId?: string;
  readonly actionId?: string;
  readonly resourceId?: string;
  readonly observedViewId?: string;
  readonly occurredAtMs: number;
  readonly elapsedMs: number;
  readonly clockEpoch: number;
  readonly clockQuality: 'monotonic' | 'estimated' | 'discontinuous';
  readonly sampleRate: number;
}

export interface ResourceObservation {
  readonly link: LinkV1;
  /** Recheck before each subsequent read, including streamed Fetch reads. */
  active(): boolean;
  allowsBody(): boolean;
  completion(): LinkV1 | undefined;
}

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
}

export function readLink(input: unknown): LinkV1 | undefined {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const field = (key: string): unknown => Object.getOwnPropertyDescriptor(input, key)?.value;
    const out: Record<string, unknown> = Object.create(null);
    out.version = 1;
    if (field('version') !== 1) return;
    for (const key of ['scope', 'runtimeId', 'sessionId', 'policyVersion']) {
      const value = field(key);
      if (!validId(value)) return;
      out[key] = value;
    }
    for (const key of ['viewId', 'actionId', 'resourceId', 'observedViewId']) {
      const prop = Object.getOwnPropertyDescriptor(input, key);
      if (!prop) continue;
      if (!validId(prop.value)) return;
      out[key] = prop.value;
    }
    for (const key of ['identityEpoch', 'clockEpoch', 'occurredAtMs', 'elapsedMs']) {
      const value = field(key);
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return;
      out[key] = value;
    }
    const clockQuality = field('clockQuality'), sampleRate = field('sampleRate');
    if (clockQuality !== 'monotonic' && clockQuality !== 'estimated' && clockQuality !== 'discontinuous') return;
    if (typeof sampleRate !== 'number' || !(sampleRate >= 0 && sampleRate <= 1)) return;
    if (out.observedViewId && !out.resourceId) return;
    return Object.freeze({ ...out, clockQuality, sampleRate }) as LinkV1;
  } catch { return; }
}
