export interface ObservationBudget {
  samplesPerMinute?: number;
  resourcesPerMinute?: number;
  logsPerMinute?: number;
  sessionBytes?: number;
}

type Detail = 'samples' | 'resources' | 'logs';

/** Budget the SDK-owned link and measurement metadata only, never business objects.
 * All strings here are validated ASCII identifiers. No host serializers are called. */
export class Budget {
  private used = { samples: 0, resources: 0, logs: 0 };
  private start?: number;
  private bytes = 0;
  private readonly limits: Record<Detail, number>;
  private readonly maximum: number;
  readonly valid: boolean;

  constructor(options: ObservationBudget = {}) {
    this.limits = {
      samples: options.samplesPerMinute ?? 600,
      resources: options.resourcesPerMinute ?? 1200,
      logs: options.logsPerMinute ?? 1200,
    };
    this.maximum = options.sessionBytes ?? 8 * 1024 * 1024;
    this.valid = [...Object.values(this.limits), this.maximum].every(n => Number.isSafeInteger(n) && n >= 0);
  }

  reset(): void {
    this.start = undefined;
    this.bytes = 0;
    this.used = { samples: 0, resources: 0, logs: 0 };
  }

  take(kind: Detail, tick: number, size: number): boolean {
    // A restarted host clock must not strand this window at the old uptime.
    // Keep its usage until a full minute passes on the new clock.
    if (this.start !== undefined && tick < this.start) this.start = tick;
    if (this.start === undefined || tick - this.start >= 60000) {
      this.start = tick;
      this.used = { samples: 0, resources: 0, logs: 0 };
    }
    if (this.used[kind] >= this.limits[kind] || size > this.maximum - this.bytes) return false;
    this.used[kind]++;
    this.bytes += size;
    return true;
  }

  status() { return { ...this.used, bytes: this.bytes }; }
}
