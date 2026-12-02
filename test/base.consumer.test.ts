import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AmqpConnectionManager, ChannelWrapper } from 'amqp-connection-manager';
import { ConsumeMessage } from 'amqplib';
import { Logger } from 'winston';
import { BaseConsumer, BaseConsumerConfig } from '../src/base.consumer';

const config: BaseConsumerConfig = {
  queue: 'test.queue',
  exchange: 'test_exchange',
  exchangeType: 'topic',
  routingKey: 'test_route',
  prefetch: 1,
  rmq: {
    host: 'localhost',
    port: 5672,
    username: 'guest',
    password: 'guest',
  },
};

const retryConfig: Partial<BaseConsumerConfig> = {
  retryQueue: { ttlMs: 30000 },
  nack: { allUpTo: false, requeue: false },
};

const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger;

const createMessage = (content: string, headers?: Record<string, unknown>): ConsumeMessage => ({
  content: Buffer.from(content),
  fields: {},
  properties: { contentType: 'application/json', headers },
} as unknown as ConsumeMessage);

type Published = { exchange: string, routingKey: string, content: Buffer, options: any };

class TestConsumer extends BaseConsumer {
  acks: ConsumeMessage[] = [];

  nacks: { message: ConsumeMessage, allUpTo: boolean, requeue: boolean }[] = [];

  published: Published[] = [];

  assertedQueues: { queue: string, options: any }[] = [];

  handled = 0;

  successHooks = 0;

  errorHooks: unknown[] = [];

  handler: () => Promise<void> = async () => undefined;

  onMessageSuccessImpl: () => Promise<void> = async () => undefined;

  onMessageErrorImpl: (message: ConsumeMessage) => Promise<void> = async () => undefined;

  prefetchCount: number | null = null;

  closed: string[] = [];

  hookErrors: unknown[] = [];

  skippedRetries: unknown[] = [];

  consumeCallback: ((message: ConsumeMessage | null) => void) | null = null;

  private readonly rawChannel = {
    assertQueue: async (queue: string, options: any) => { this.assertedQueues.push({ queue, options }); },
    assertExchange: async () => undefined,
    prefetch: async (count: number) => { this.prefetchCount = count; },
    bindQueue: async () => undefined,
    consume: async (queue: string, callback: (message: ConsumeMessage | null) => void) => {
      this.consumeCallback = callback;
    },
  };

  constructor(overrides: Partial<BaseConsumerConfig> = {}) {
    super({ ...config, ...overrides });
    this.logger = {
      ...silentLogger,
      error: (error: unknown, meta?: { type?: string }) => {
        if (meta?.type === 'amqp-hook-failed') {
          this.hookErrors.push(error);
        }
        if (meta?.type === 'amqp-retry-skipped') {
          this.skippedRetries.push(error);
        }
      },
    } as unknown as Logger;
    this.channel = {
      close: async () => { this.closed.push('channel'); },
      ack: (message: ConsumeMessage) => { this.acks.push(message); },
      nack: (message: ConsumeMessage, allUpTo: boolean, requeue: boolean) => {
        this.nacks.push({ message, allUpTo, requeue });
      },
      publish: async (exchange: string, routingKey: string, content: Buffer, options: any) => {
        this.published.push({ exchange, routingKey, content, options });
        return true;
      },
      addSetup: async (setup: (ch: unknown) => Promise<unknown>) => {
        await setup(this.rawChannel);
      },
    } as unknown as ChannelWrapper;
  }

  connect() {
    this.connection = {
      close: async () => { this.closed.push('connection'); },
    } as unknown as AmqpConnectionManager;
  }

  async handleMessage(): Promise<void> {
    this.handled += 1;
    await this.handler();
  }

  async onMessageSuccess(): Promise<void> {
    this.successHooks += 1;
    await this.onMessageSuccessImpl();
  }

  async onMessageError(message: ConsumeMessage, error: unknown): Promise<void> {
    this.errorHooks.push(error);
    await this.onMessageErrorImpl(message);
  }

  retry(message: ConsumeMessage) {
    return this.retryLater(message);
  }

  retryCount(message: ConsumeMessage) {
    return this.getRetryCount(message);
  }
}

test('acks message and runs success hook when handler succeeds', async () => {
  const consumer = new TestConsumer();
  const message = createMessage('{"id":1}');

  await consumer.onMessage(message);

  assert.deepEqual(consumer.acks, [message]);
  assert.equal(consumer.nacks.length, 0);
  assert.equal(consumer.successHooks, 1);
  assert.equal(consumer.errorHooks.length, 0);
});

test('nacks with default config and runs error hook when handler throws', async () => {
  const consumer = new TestConsumer();
  const error = new Error('bad message');
  consumer.handler = async () => { throw error; };
  const message = createMessage('{"id":1}');

  await consumer.onMessage(message);

  assert.equal(consumer.acks.length, 0);
  assert.deepEqual(consumer.nacks, [{ message, allUpTo: false, requeue: true }]);
  assert.deepEqual(consumer.errorHooks, [error]);
});

test('nacks with configured nack options', async () => {
  const consumer = new TestConsumer({ nack: { allUpTo: true, requeue: false } });
  consumer.handler = async () => { throw new Error('bad message'); };
  const message = createMessage('{"id":1}');

  await consumer.onMessage(message);

  assert.deepEqual(consumer.nacks, [{ message, allUpTo: true, requeue: false }]);
});

test('nacks invalid JSON without calling handler', async () => {
  const consumer = new TestConsumer();
  const message = createMessage('not json');

  await consumer.onMessage(message);

  assert.equal(consumer.handled, 0);
  assert.deepEqual(consumer.nacks, [{ message, allUpTo: false, requeue: true }]);
  assert.equal(consumer.errorHooks.length, 1);
});

test('does not throw when error hook fails', async () => {
  const consumer = new TestConsumer();
  consumer.handler = async () => { throw new Error('bad message'); };
  consumer.onMessageErrorImpl = async () => { throw new Error('hook failed'); };

  await assert.doesNotReject(consumer.onMessage(createMessage('{"id":1}')));
  assert.equal(consumer.nacks.length, 1);
  assert.equal(consumer.hookErrors.length, 1);
});

test('does not nack after ack when success hook fails', async () => {
  const consumer = new TestConsumer();
  consumer.onMessageSuccessImpl = async () => { throw new Error('hook failed'); };

  await assert.doesNotReject(consumer.onMessage(createMessage('{"id":1}')));
  assert.equal(consumer.acks.length, 1);
  assert.equal(consumer.nacks.length, 0);
  assert.equal(consumer.errorHooks.length, 0);
});

test('ignores null message sent on consumer cancel', async () => {
  const consumer = new TestConsumer();

  await consumer.onMessage(null);

  assert.equal(consumer.handled, 0);
  assert.equal(consumer.acks.length, 0);
  assert.equal(consumer.nacks.length, 0);
});

test('run sets up channel with prefetch 1 and only the consumer queue', async () => {
  const consumer = new TestConsumer();

  await consumer.run();

  assert.equal(consumer.prefetchCount, 1);
  assert.deepEqual(consumer.assertedQueues.map(({ queue }) => queue), ['test.queue']);
  assert.ok(consumer.consumeCallback);
});

test('run asserts retry queue that dead-letters back to the consumer queue', async () => {
  const consumer = new TestConsumer({ retryQueue: { ttlMs: 30000 } });

  await consumer.run();

  const retryQueue = consumer.assertedQueues.find(({ queue }) => queue === 'test.queue.retry');
  assert.deepEqual(retryQueue?.options, {
    durable: true,
    messageTtl: 30000,
    deadLetterExchange: '',
    deadLetterRoutingKey: 'test.queue',
    arguments: { 'x-queue-type': 'quorum' },
  });
});

test('run merges retry queue arguments over the defaults', async () => {
  const consumer = new TestConsumer({
    retryQueue: { ttlMs: 30000, arguments: { 'x-queue-type': 'classic', 'x-max-length': 1000 } },
  });

  await consumer.run();

  const retryQueue = consumer.assertedQueues.find(({ queue }) => queue === 'test.queue.retry');
  assert.deepEqual(retryQueue?.options.arguments, { 'x-queue-type': 'classic', 'x-max-length': 1000 });
  assert.equal(retryQueue?.options.messageTtl, 30000);
  assert.equal(retryQueue?.options.deadLetterRoutingKey, 'test.queue');
});

const invalidRetryQueues = [{}, { ttlMs: 0 }, { ttlMs: -1 }, { ttlMs: undefined }, { ttlMs: Number.NaN }];

test('run asserts retry queue with default 30 s ttl when ttlMs is missing or invalid', async () => {
  for (const retryQueue of invalidRetryQueues) {
    const consumer = new TestConsumer({ retryQueue: retryQueue as { ttlMs: number } });

    await consumer.run();

    const asserted = consumer.assertedQueues.find(({ queue }) => queue === 'test.queue.retry');
    assert.equal(asserted?.options.messageTtl, 30000);
    assert.equal(asserted?.options.deadLetterRoutingKey, 'test.queue');
  }
});

test('retryLater publishes with default ttl config', async () => {
  const consumer = new TestConsumer({ ...retryConfig, retryQueue: { ttlMs: 0 } });

  await consumer.retry(createMessage('{"id":1}'));

  assert.equal(consumer.published.length, 1);
  assert.equal(consumer.published[0].routingKey, 'test.queue.retry');
});

test('run routes consumed messages to onMessage', async () => {
  const consumer = new TestConsumer();
  await consumer.run();
  const message = createMessage('{"id":1}');

  consumer.consumeCallback?.(message);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(consumer.handled, 1);
  assert.deepEqual(consumer.acks, [message]);
});

test('retryLater publishes message to retry queue through default exchange', async () => {
  const consumer = new TestConsumer(retryConfig);
  const message = createMessage('{"id":1}', { traceId: 'abc' });

  await consumer.retry(message);

  assert.equal(consumer.published.length, 1);
  const [published] = consumer.published;
  assert.equal(published.exchange, '');
  assert.equal(published.routingKey, 'test.queue.retry');
  assert.equal(published.content, message.content);
  assert.deepEqual(published.options, {
    persistent: true,
    contentType: 'application/json',
    headers: { traceId: 'abc', 'x-retry-count': 1 },
  });
});

test('retryLater increments retry count header', async () => {
  const consumer = new TestConsumer(retryConfig);
  const message = createMessage('{"id":1}', { 'x-retry-count': 2 });

  await consumer.retry(message);

  assert.equal(consumer.published[0].options.headers['x-retry-count'], 3);
});

test('getRetryCount returns 0 for a message that was not retried', () => {
  const consumer = new TestConsumer();

  assert.equal(consumer.retryCount(createMessage('{"id":1}')), 0);
  assert.equal(consumer.retryCount(createMessage('{"id":1}', { 'x-retry-count': 4 })), 4);
});

test('retryLater throws without retryQueue in config', async () => {
  const consumer = new TestConsumer();

  await assert.rejects(consumer.retry(createMessage('{"id":1}')), /retryQueue/);
  assert.equal(consumer.published.length, 0);
});

test('retryLater does not publish and logs an error when nack.requeue is true', async () => {
  const consumer = new TestConsumer({ retryQueue: { ttlMs: 30000 } });
  consumer.handler = async () => { throw new Error('db is down'); };
  consumer.onMessageErrorImpl = (message) => consumer.retry(message);
  const message = createMessage('{"id":1}');

  await consumer.onMessage(message);

  assert.deepEqual(consumer.nacks, [{ message, allUpTo: false, requeue: true }]);
  assert.equal(consumer.published.length, 0);
  assert.equal(consumer.skippedRetries.length, 1);
  assert.equal(consumer.hookErrors.length, 0);
});

test('retryLater from handleMessage publishes even with requeue: true', async () => {
  const consumer = new TestConsumer({ retryQueue: { ttlMs: 30000 } });
  const message = createMessage('{"id":1}');
  consumer.handler = async () => { await consumer.retry(message); };

  await consumer.onMessage(message);

  assert.deepEqual(consumer.acks, [message]);
  assert.equal(consumer.nacks.length, 0);
  assert.equal(consumer.published.length, 1);
  assert.equal(consumer.skippedRetries.length, 0);
});

test('error hook can retry a failed message', async () => {
  const consumer = new TestConsumer(retryConfig);
  consumer.handler = async () => { throw new Error('db is down'); };
  consumer.onMessageErrorImpl = (message) => consumer.retry(message);
  const message = createMessage('{"id":1}');

  await consumer.onMessage(message);

  assert.deepEqual(consumer.nacks, [{ message, allUpTo: false, requeue: false }]);
  assert.equal(consumer.published.length, 1);
  assert.equal(consumer.published[0].routingKey, 'test.queue.retry');
});

test('stop closes channel and connection', async () => {
  const consumer = new TestConsumer();
  await consumer.run();

  await consumer.stop();

  assert.deepEqual(consumer.closed, ['channel', 'connection']);
});
