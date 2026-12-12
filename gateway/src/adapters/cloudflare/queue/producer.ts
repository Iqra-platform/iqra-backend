import type { GatewayEvent } from '../../../core/types';
import type { EventSink } from '../../../ports/services';

export class QueueEventSink implements EventSink {
  constructor(private readonly queue: Pick<Queue<GatewayEvent>, 'sendBatch'>) {}

  async sendBatch(messages: readonly GatewayEvent[]): Promise<void> {
    if (messages.length) await this.queue.sendBatch(messages.map(body => ({ body, contentType: 'json' })));
  }
}
