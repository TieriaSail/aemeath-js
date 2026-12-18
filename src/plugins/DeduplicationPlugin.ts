import type { AemeathInterface, AemeathPlugin } from '../types';
import { POLICY, createPolicy, type DeduplicationOptions, type Policy } from './deduplication/policy';

export type { DeduplicationOptions } from './deduplication/policy';

/**
 * Per-logger policy shared by SafeGuard and Upload. Installation only publishes
 * a capability through the plugin registry. No log mutation, timers or storage.
 */
export class DeduplicationPlugin implements AemeathPlugin {
  readonly name = 'deduplication';
  readonly version = '1.0.0';
  private readonly policy: Policy;

  constructor(options: DeduplicationOptions) {
    this.policy = createPolicy(options);
  }

  [POLICY](): Policy {
    return this.policy;
  }

  install(_logger: AemeathInterface): void {
    // Consumers resolve the registered instance at admission, in either install order.
  }
}
