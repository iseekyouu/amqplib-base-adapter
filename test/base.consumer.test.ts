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

const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger;

const createMessage = (content: string): ConsumeMessage => ({
  content: Buffer.from(content),
  fields: {},
  properties: { contentType: 'application/json' },
} as unknown as ConsumeMessage);

class TestConsumer extends BaseConsumer {
  acks: ConsumeMessage[] = [];

  nacks: { message: ConsumeMessage, allUpTo: boolean, requeue: boolean }[] = [];

  assertedQueues: { queue: string, options: any }[] = [];

  assertedExchanges: { exchange: string, type: string }[] = [];

  boundQueues: { queue: string, exchange: string, routingKey: string }[] = [];

  handled = 0;

  successHooks = 0;

  errorHooks: unknown[] = [];

  handler: () => Promise<void> = async () => undefined;

  onMessageSuccessImpl: () => Promise<void> = async () => undefined;

  onMessageErrorImpl: (message: ConsumeMessage) => Promise<void> = async () => undefined;

  shouldRequeueImpl: ((message: ConsumeMessage, error: unknown) => boolean) | null = null;

  prefetchCount: number | null = null;

  closed: string[] = [];

  hookErrors: unknown[] = [];

  consumeCallback: ((message: ConsumeMessage | null) => void) | null = null;

  private readonly rawChannel = {
    assertQueue: async (queue: string, options: any) => { this.assertedQueues.push({ queue, options }); },
    assertExchange: async (exchange: string, type: string) => { this.assertedExchanges.push({ exchange, type }); },
    prefetch: async (count: number) => { this.prefetchCount = count; },
    bindQueue: async (queue: string, exchange: string, routingKey: string) => {
      this.boundQueues.push({ queue, exchange, routingKey });
    },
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
      },
    } as unknown as Logger;
    this.channel = {
      close: async () => { this.closed.push('channel'); },
      ack: (message: ConsumeMessage) => { this.acks.push(message); },
      nack: (message: ConsumeMessage, allUpTo: boolean, requeue: boolean) => {
        this.nacks.push({ message, allUpTo, requeue });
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

  shouldRequeue(message: ConsumeMessage, error: unknown): boolean {
    return this.shouldRequeueImpl ? this.shouldRequeueImpl(message, error) : super.shouldRequeue(message, error);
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

test('nacks with configured allUpTo when requeue is on', async () => {
  const consumer = new TestConsumer({ nack: { allUpTo: true, requeue: true } });
  consumer.handler = async () => { throw new Error('bad message'); };
  const message = createMessage('{"id":1}');

  await consumer.onMessage(message);

  assert.deepEqual(consumer.nacks, [{ message, allUpTo: true, requeue: true }]);
});

test('acks and runs error hook when requeue is off', async () => {
  const consumer = new TestConsumer({ nack: { allUpTo: false, requeue: false } });
  const error = new Error('bad message');
  consumer.handler = async () => { throw error; };
  const message = createMessage('{"id":1}');

  await consumer.onMessage(message);

  assert.deepEqual(consumer.acks, [message]);
  assert.equal(consumer.nacks.length, 0);
  assert.equal(consumer.successHooks, 0);
  assert.deepEqual(consumer.errorHooks, [error]);
});

test('nacks with requeue when nack.requeue is on even if shouldRequeue returns false', async () => {
  const consumer = new TestConsumer({ nack: { allUpTo: false, requeue: true } });
  consumer.handler = async () => { throw new Error('bad message'); };
  consumer.shouldRequeueImpl = () => false;
  const message = createMessage('{"id":1}');

  await consumer.onMessage(message);

  assert.equal(consumer.acks.length, 0);
  assert.deepEqual(consumer.nacks, [{ message, allUpTo: false, requeue: true }]);
});

test('nacks with requeue chosen by shouldRequeue for the failed message', async () => {
  const consumer = new TestConsumer({ nack: { allUpTo: false, requeue: false } });
  const error = new Error('db is down');
  consumer.handler = async () => { throw error; };
  const calls: { message: ConsumeMessage, error: unknown }[] = [];
  consumer.shouldRequeueImpl = (failed, failure) => {
    calls.push({ message: failed, error: failure });
    return true;
  };
  const message = createMessage('{"id":1}');

  await consumer.onMessage(message);

  assert.deepEqual(calls, [{ message, error }]);
  assert.deepEqual(consumer.nacks, [{ message, allUpTo: false, requeue: true }]);
  assert.deepEqual(consumer.errorHooks, [error]);
});

test('acks once and runs error hook once when shouldRequeue throws and requeue is off', async () => {
  const consumer = new TestConsumer({ nack: { allUpTo: false, requeue: false } });
  const error = new Error('bad message');
  consumer.handler = async () => { throw error; };
  consumer.shouldRequeueImpl = () => { throw new Error('hook failed'); };
  const message = createMessage('{"id":1}');

  await assert.doesNotReject(consumer.onMessage(message));

  assert.deepEqual(consumer.acks, [message]);
  assert.equal(consumer.nacks.length, 0);
  assert.deepEqual(consumer.errorHooks, [error]);
  assert.equal(consumer.hookErrors.length, 1);
});

test('nacks invalid JSON without calling handler', async () => {
  const consumer = new TestConsumer();
  const message = createMessage('not json');

  await consumer.onMessage(message);

  assert.equal(consumer.handled, 0);
  assert.deepEqual(consumer.nacks, [{ message, allUpTo: false, requeue: true }]);
  assert.equal(consumer.errorHooks.length, 1);
});

test('acks invalid JSON when requeue is off', async () => {
  const consumer = new TestConsumer({ nack: { allUpTo: false, requeue: false } });
  const message = createMessage('not json');

  await consumer.onMessage(message);

  assert.equal(consumer.handled, 0);
  assert.deepEqual(consumer.acks, [message]);
  assert.equal(consumer.nacks.length, 0);
});

test('nacks with requeue when shouldRequeue throws and nack.requeue is on', async () => {
  const consumer = new TestConsumer({ nack: { allUpTo: false, requeue: true } });
  consumer.handler = async () => { throw new Error('bad message'); };
  consumer.shouldRequeueImpl = () => { throw new Error('hook failed'); };
  const message = createMessage('{"id":1}');

  await assert.doesNotReject(consumer.onMessage(message));

  assert.equal(consumer.acks.length, 0);
  assert.deepEqual(consumer.nacks, [{ message, allUpTo: false, requeue: true }]);
  assert.equal(consumer.hookErrors.length, 1);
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

test('run declares the requeue queue before the consumer queue', async () => {
  const consumer = new TestConsumer({
    requeue: {
      exchange: 'delay.ex',
      exchangeType: 'topic',
      routingKey: 'requeue.test',
      queue: 'test.queue.dlq',
      ttlMs: 300000,
    },
  });

  await consumer.run();

  assert.deepEqual(consumer.assertedQueues, [
    {
      queue: 'test.queue.dlq',
      options: {
        durable: true,
        messageTtl: 300000,
        deadLetterExchange: '',
        deadLetterRoutingKey: 'test.queue',
        arguments: { 'x-queue-type': 'quorum' },
      },
    },
    {
      queue: 'test.queue',
      options: { arguments: { durable: true, 'x-queue-type': 'quorum' } },
    },
  ]);
  assert.deepEqual(consumer.assertedExchanges[0], { exchange: 'delay.ex', type: 'topic' });
  assert.deepEqual(consumer.boundQueues[0], { queue: 'test.queue.dlq', exchange: 'delay.ex', routingKey: 'requeue.test' });
  assert.ok(consumer.consumeCallback);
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

test('stop closes channel and connection', async () => {
  const consumer = new TestConsumer();
  await consumer.run();

  await consumer.stop();

  assert.deepEqual(consumer.closed, ['channel', 'connection']);
});
