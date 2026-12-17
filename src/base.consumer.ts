import { Channel } from 'amqp-connection-manager';
import { Connector, ConnectorConfig } from './connector';
import { ConsumeMessage } from 'amqplib';

type Nack = {
  allUpTo: boolean,
  requeue: boolean,
}

type Requeue = {
  exchange: string,
  exchangeType: string,
  routingKey: string,
  queue: string,
  ttlMs: number,
}

interface BaseConsumerConfig extends ConnectorConfig {
  queue: string,
  exchange: string,
  exchangeType: string,
  routingKey: string,
  prefetch: number
  nack?: Nack,
  requeue?: Requeue,
}

abstract class BaseConsumer extends Connector {
  private readonly queue: string;

  private readonly exchange: string;

  private readonly exchangeType: string;

  private readonly routingKey: string;

  private readonly prefetch: number;

  public nack: Nack;

  private readonly requeue?: Requeue;

  constructor(config: BaseConsumerConfig) {
    super(config);
    this.queue = config.queue;
    this.exchange = config.exchange;
    this.exchangeType = config.exchangeType;
    this.routingKey = config.routingKey;
    this.prefetch = config.prefetch;
    this.nack = config.nack || {
      allUpTo: false,
      requeue: true,
    };
    this.requeue = config.requeue;
  }

  async run(): Promise<void> {
    this.connect();

    if (!this.connection || !this.channel) {
      process.exit(1);
    }

    await this.channel.addSetup(async (ch: Channel) => {
      if (this.requeue) {
        await this.assertRequeueQueue(ch, this.requeue);
      }

      return Promise.all([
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
        ch.consume(
          this.queue,
          (message) => { void this.onMessage(message); },
        ),
      ]);
    });
  }

  private async assertRequeueQueue(ch: Channel, requeue: Requeue): Promise<void> {
    await ch.assertExchange(requeue.exchange, requeue.exchangeType, { durable: true });

    await ch.assertQueue(requeue.queue, {
      durable: true,
      messageTtl: requeue.ttlMs,
      deadLetterExchange: '',
      deadLetterRoutingKey: this.queue,
      arguments: { 'x-queue-type': 'quorum' },
    });

    await ch.bindQueue(requeue.queue, requeue.exchange, requeue.routingKey);
  }

  async onMessageSuccess(message: ConsumeMessage): Promise<void> {
    return;
  }

  async onMessageError(message: ConsumeMessage, error: unknown): Promise<void> {
    return;
  }

  shouldRequeue(message: ConsumeMessage, error: unknown): boolean {
    return this.nack.requeue;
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

      if (this.resolveRequeue(message, err) || this.nack.requeue) {
        this.channel.nack(message, this.nack.allUpTo, true);
      } else {
        this.channel.ack(message);
      }

      await this.runHook('onMessageError', () => this.onMessageError(message, err));
      return;
    }

    this.channel.ack(message);
    await this.runHook('onMessageSuccess', () => this.onMessageSuccess(message));
  }

  async stop(): Promise<void> {
    await this.channel?.close();
    await this.connection?.close();
  }

  private resolveRequeue(message: ConsumeMessage, error: unknown): boolean {
    try {
      return this.shouldRequeue(message, error);
    } catch (hookError: any) {
      this.logger.error(hookError, {
        type: 'amqp-hook-failed',
        hook: 'shouldRequeue',
        queue: this.queue,
      });

      return this.nack.requeue;
    }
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

export type { BaseConsumerConfig, ConsumeMessage as Message, Requeue };
