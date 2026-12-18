import {
  initAemeath,
  type AemeathInitOptions,
  type DeliveryGroup,
  type SubmissionSnapshot,
} from 'aemeath-js';
import { SubmissionPlugin } from 'aemeath-js/plugins/SubmissionPlugin';

// Call once during startup. Supply the same upload, privacy and storage settings
// that you already use. The ticket plugin never changes the deduplication policy.
export function observeSubmissions(options: AemeathInitOptions, onGroup: (group: DeliveryGroup) => void) {
  const logger = initAemeath(options);
  const submissions = new SubmissionPlugin({ maxPending: 256, timeoutMs: 60_000 });
  logger.use(submissions);
  logger.on('delivery:group', group => {
    if (group.state === 'delivered') onGroup(group);
  });
  return submissions;
}

// Subscribe before waiting for the final outcome. The initial update includes
// synchronous filtering. Keep the original until your required milestone.
export async function sendSample(submissions: SubmissionPlugin, value: number, onUpdate: (s: SubmissionSnapshot) => void) {
  const ticket = submissions.submit('track', 'sensor.sample', { context: { value } });
  const unsubscribe = ticket.subscribe(onUpdate);
  try {
    const result = await ticket.done;
    return { confirmed: result.stage === 'delivered', retryable: result.retryable, result };
  } finally {
    unsubscribe();
  }
}
