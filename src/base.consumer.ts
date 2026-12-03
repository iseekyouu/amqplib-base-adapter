import { Channel } from 'amqp-connection-manager';
import { Connector, ConnectorConfig } from './connector';
import { ConsumeMessage } from 'amqplib';

const DEFAULT_EXCHANGE = '';

const RETRY_COUNT_HEADER = 'x-retry-count';

const DEFAULT_RETRY_TTL_MS = 30_000;

type Nack = {
  allUpTo: boolean,
  requeue: boolean,
}

type RetryQueue = {
  ttlMs?: number,
  arguments?: Record<string, unknown>,
}

const DEFAULT_RETRY_QUEUE_ARGUMENTS = {
  'x-queue-type': 'quorum',
};

interface BaseConsumerConfig extends ConnectorConfig {
  queue: string,
  exchange: string,
  exchangeType: string,
  routingKey: string,
  prefetch: number
  nack?: Nack,
  retryQueue?: RetryQueue,
}

abstract class BaseConsumer extends Connector {
  private readonly queue: string;

  private readonly exchange: string;

  private readonly exchangeType: string;

  private readonly routingKey: string;

  private readonly prefetch: number;

  private readonly retryQueue?: RetryQueue & { ttlMs: number };

  // Messages that nack has already put back to the queue while onMessageError runs.
  private readonly requeuedMessages = new WeakSet<ConsumeMessage>();

  public nack: Nack;

  constructor(config: BaseConsumerConfig) {
    super(config);
    this.queue = config.queue;
    this.exchange = config.exchange;
    this.exchangeType = config.exchangeType;
    this.routingKey = config.routingKey;
    this.prefetch = config.prefetch;
    if (config.retryQueue) {
      const { ttlMs } = config.retryQueue;
      const isValidTtl = typeof ttlMs === 'number' && ttlMs > 0;
      if (ttlMs !== undefined && !isValidTtl) {
        this.logger.error(`retryQueue.ttlMs must be a positive number, using ${DEFAULT_RETRY_TTL_MS} ms`, {
          type: 'amqp-invalid-config',
          queue: this.queue,
          ttlMs,
        });
      }
      this.retryQueue = { ...config.retryQueue, ttlMs: isValidTtl ? ttlMs : DEFAULT_RETRY_TTL_MS };
    }
    this.nack = config.nack || {
      allUpTo: false,
      requeue: true,
    };
  }

  async run(): Promise<void> {
    this.connect();

    if (!this.connection || !this.channel) {
      process.exit(1);
    }

    await this.channel.addSetup(async (ch: Channel) => Promise.all([
      ch.assertQueue(this.queue, {
        arguments: {
          durable: true,
          'x-queue-type': 'quorum',
        },
      }),
      ch.assertExchange(this.exchange, this.exchangeType, { durable: true }),
      ch.prefetch(this.prefetch ? 1 : 0),
      ch.bindQueue(
        this.queue,
        this.exchange,
        this.routingKey,
      ),
      ...(this.retryQueue ? [ch.assertQueue(this.retryQueueName, {
        durable: true,
        messageTtl: this.retryQueue.ttlMs,
        deadLetterExchange: DEFAULT_EXCHANGE,
        deadLetterRoutingKey: this.queue,
        arguments: {
          ...DEFAULT_RETRY_QUEUE_ARGUMENTS,
          ...this.retryQueue.arguments,
        },
      })] : []),
      ch.consume(
        this.queue,
        (message) => { void this.onMessage(message); },
      ),
    ]));
  }

  async onMessageSuccess(message: ConsumeMessage): Promise<void> {
    return;
  }

  async onMessageError(message: ConsumeMessage, error: unknown): Promise<void> {
    return;
  }

  async onMessage(message: ConsumeMessage | null) {
    if (message === null || !this.channel) {
      return;
    }

    try {
      const content = JSON.parse(message.content.toString());
      this.logger.debug(JSON.stringify(content), {
        type: 'amqp-message',
        exchange: this.exchange,
        queue: this.queue,
        routingKey: this.routingKey,
      });

      await this.handleMessage(content, message);
    } catch (err: any) {
      this.logger.error(err, {
        exchange: this.exchange,
        queue: this.queue,
        routingKey: this.routingKey,
        content: message.content.toString(),
      });

      if (this.nack.requeue) {
        this.requeuedMessages.add(message);
      }
      this.channel.nack(message, this.nack.allUpTo, this.nack.requeue);
      await this.runHook('onMessageError', () => this.onMessageError(message, err));
      this.requeuedMessages.delete(message);
      return;
    }

    this.channel.ack(message);
    await this.runHook('onMessageSuccess', () => this.onMessageSuccess(message));
  }

  async stop(): Promise<void> {
    await this.channel?.close();
    await this.connection?.close();
  }

  protected async retryLater(message: ConsumeMessage): Promise<void> {
    if (!this.retryQueue || !this.channel) {
      throw new Error('retryLater() needs retryQueue in the consumer config');
    }

    if (this.requeuedMessages.has(message)) {
      this.logger.error('retryLater() skipped: the message is already requeued by nack', {
        type: 'amqp-retry-skipped',
        queue: this.queue,
      });
      return;
    }

    await this.channel.publish(DEFAULT_EXCHANGE, this.retryQueueName, message.content, {
      persistent: true,
      contentType: message.properties.contentType,
      headers: {
        ...message.properties.headers,
        [RETRY_COUNT_HEADER]: this.getRetryCount(message) + 1,
      },
    });
  }

  protected getRetryCount(message: ConsumeMessage): number {
    return Number(message.properties.headers?.[RETRY_COUNT_HEADER] ?? 0);
  }

  private get retryQueueName(): string {
    return `${this.queue}.retry`;
  }

  private async runHook(name: string, hook: () => Promise<void>): Promise<void> {
    try {
      await hook();
    } catch (err: any) {
      this.logger.error(err, {
        type: 'amqp-hook-failed',
        hook: name,
        queue: this.queue,
      });
    }
  }

  abstract handleMessage(content: unknown, message: ConsumeMessage): Promise<void>;
}

export { BaseConsumer };

export type { BaseConsumerConfig, ConsumeMessage as Message };
