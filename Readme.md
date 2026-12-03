# Overview
Base adapter for [amqplib](https://www.npmjs.com/package/amqplib)

NPM (https://www.npmjs.com/package/amqplib-base-adapter)

With all connection logic and logs!

As logger it uses winston.

You can find producer and consumer example in /examples directory

Requires Node.js 18 or later.

## Config
In the `BaseConsumerConfig` and `BaseProducerConfig` you could pass an array or an object to `rmq`
```typescript
const ExampleConfig = {
  ...
  rmq: [
    {
      host: env.RMQ_CLUSTER_ADDRESS_1,
      password: env.RMQ_CLUSTER_PASSWORD_1,
      port: env.RMQ_CLUSTER_PORT_1,
      username: env.RMQ_CLUSTER_USERNAME_1,
    },
    {
      host: env.RMQ_CLUSTER_ADDRESS_2,
      password: env.RMQ_CLUSTER_PASSWORD_2,
      port: env.RMQ_CLUSTER_PORT_2,
      username: env.RMQ_CLUSTER_USERNAME_2,
    },
  ],
  ...
};
```

## Overridable methods
### Consumer (`BaseConsumer`)
| Method | Required | Default | Override to |
| --- | --- | --- | --- |
| `handleMessage(content, message)` | yes | — | process a message |
| `onMessageSuccess(message)` | no | does nothing | run code after a message is acked |
| `onMessageError(message, error)` | no | does nothing | run code after a message is nacked, e.g. call `retryLater(message)`, see [Retrying transient errors](#retrying-transient-errors) |

Helpers to call from your code:

| Method | Does |
| --- | --- |
| `retryLater(message)` | publishes a copy of the message to the retry queue, needs `retryQueue` in the config; from `onMessageError` it also needs `nack.requeue: false` |
| `getRetryCount(message)` | returns how many times the message was sent to the retry queue, `0` for a new message |

To shut a consumer down, call `await consumer.stop()`: it closes the channel and the connection, and the broker requeues unacknowledged messages.

### Producer (`BaseProducer`)
| Method | Required | Default | Override to |
| --- | --- | --- | --- |
| `publish()` | only with `run()` | throws "not implemented" | publish a batch when the producer is started with `run()` |
| `onSendError(error)` | no | does nothing | react to a failed `send()` |

### Connection events (consumer, producer and `Initializer`)
| Method | Default | Override to |
| --- | --- | --- |
| `onClose()` | logs, the connection manager reconnects | log with your logger or stop the process |
| `onError(error)` | logs | log with your logger or stop the process |
| `onConnectionFailed(error)` | logs | log with your logger |
| `onBlocked(error)` | logs | log with your logger |
| `onDisconnected(error)` | logs | log with your logger |

The connection manager reconnects by itself, so overriding the connection events is optional. Override `onClose` and `onError` with `process.exit` only if your service relies on a restart instead of reconnection.

## Consumer example
```typescript
import { BaseConsumer, BaseConsumerConfig, Message } from 'amqplib-base-adapter';

const ConsumerExampleConfig: BaseConsumerConfig = {
  queue: 'example.queue',
  exchange: 'example_exchange',
  exchangeType: 'topic',
  routingKey: 'example_route',
  prefetch: 1,
  nack: { allUpTo: false, requeue: false },
  retryQueue: { ttlMs: 30000 },
  rmq: {
    host: env.RMQ_CLUSTER_ADDRESS,
    password: env.RMQ_CLUSTER_PASSWORD,
    port: env.RMQ_CLUSTER_PORT,
    username: env.RMQ_CLUSTER_USERNAME,
  },
  environment: env.ENVIRONMENT,
};

class ConsumerExample extends BaseConsumer {
  async handleMessage(message: any) {
    this.logger.info({ message });
  }

  async onMessageSuccess(message: Message) {
    this.logger.info('[ConsumerExample] message processed', { deliveryTag: message.fields.deliveryTag });
  }

  async onMessageError(message: Message, error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === 'ECONNREFUSED') {
      await this.retryLater(message);
      return;
    }
    this.logger.error('[ConsumerExample] message rejected', { deliveryTag: message.fields.deliveryTag, error });
  }

  onClose() {
    this.logger.error('[ConsumerExample] Connection closed, reconnecting', { errorCode: this.errorCode });
  }

  onError(error: any) {
    this.logger.error('[ConsumerExample] Connection error', error, { errorCode: this.errorCode });
  }

  onConnectionFailed(error: Error) {
    this.logger.error('[ConsumerExample] Connection failed:', error);
  }

  onBlocked(error: Error) {
    this.logger.error('[ConsumerExample] Connection blocked:', error);
  }

  onDisconnected(error: Error) {
    this.logger.error('[ConsumerExample] Connection disconnected:', error);
  }
}

const consumerExample = new ConsumerExample(ConsumerExampleConfig);
void consumerExample.run();
```

## Ack and nack
- `handleMessage` resolves: the message is acked, then `onMessageSuccess` is called.
- `handleMessage` throws: the message is nacked with the `nack` config, then `onMessageError` is called.
- The message body is not valid JSON: the message is nacked without calling `handleMessage`.

The default `nack` config is `{ allUpTo: false, requeue: true }`: a failed message goes back to the queue and is redelivered immediately. Pass `requeue: false` to drop it, or to send it to a dead letter exchange if the queue has one.

Do not catch errors in `handleMessage` only to log them: the message is then acked and lost. The consumer already logs every failed message. Catch a specific error only when you deliberately want to ack and skip the message, and rethrow everything else.

## Retrying transient errors
To keep a message that failed because of a transient error (e.g. a database is down), send it to a retry queue. RabbitMQ holds it there for a while and puts it back to the consumer queue.

1. Pass `retryQueue: { ttlMs }` in the config. `run()` then creates the queue `<queue>.retry` with `x-message-ttl` = `ttlMs` and no consumers. If `ttlMs` is not set or is not a positive number, 30000 ms is used, and an invalid value is logged with type `amqp-invalid-config`. Optional `retryQueue.arguments` are merged over the default `{ 'x-queue-type': 'quorum' }`, e.g. `{ 'x-max-length': 100000 }`. `ttlMs` and the dead letter settings cannot be overridden by `arguments`.
2. In `onMessageError`, call `await this.retryLater(message)` for transient errors. It publishes a copy of the message to `<queue>.retry` and increments the `x-retry-count` header.
3. When the TTL expires, RabbitMQ dead-letters the message through the default exchange straight to `<queue>`, and the consumer gets it again.

```typescript
class ConsumerExample extends BaseConsumer {
  async handleMessage(message: any) {
    await Model.create(message);
  }

  async onMessageError(message: Message, error: unknown) {
    if (error instanceof MongoNetworkError && this.getRetryCount(message) < 100) {
      await this.retryLater(message);
    }
  }
}

const consumer = new ConsumerExample({
  ...config,
  nack: { allUpTo: false, requeue: false },
  retryQueue: { ttlMs: 30000 },
});
```

Notes:
- The message comes back through the default exchange by queue name, not through the original exchange. Other queues bound to the same exchange and routing key do not get it again.
- Use `nack: { requeue: false }` with retries. With `requeue: true` the message is already back in the queue when `onMessageError` runs, so `retryLater` does not publish a copy and logs an error with type `amqp-retry-skipped`. The message is redelivered immediately, without a delay and without the `x-retry-count` header.
- `retryLater` can also be called from `handleMessage` with any `nack` config: the message is acked after `handleMessage` returns. Do not throw after `retryLater` there, otherwise the message is also nacked and, with `requeue: true`, processed twice.
- The original message is nacked before `onMessageError` runs. If the copy does not reach the retry queue (e.g. the process stops before it is sent), the message is lost. The error of `retryLater` is logged with type `amqp-hook-failed`.
- There is no retry limit by default. Limit it with `getRetryCount(message)`.
- Make `handleMessage` idempotent: a retried message is processed again from the start.
- The order of messages is not kept: a retried message comes back after the ones published later.
- `ttlMs` is fixed when the retry queue is created. To change it, delete `<queue>.retry` first, otherwise `run()` fails with `PRECONDITION_FAILED`.
- Errors thrown by `onMessageSuccess` and `onMessageError` are logged and do not affect ack/nack.

## Producer
A producer can be used in two ways.

| | Sending on demand | One-shot run |
| --- | --- | --- |
| When to use | a service publishes a message on every event (request, job, consumed message) | a script or a scheduled job connects, publishes a batch and exits |
| Start | `await producer.ensureConnection()` before sending | `await producer.run()` |
| What you implement | nothing | `publish()` with the batch logic |
| Sending | `await producer.send(payload)` from your code | `await this.send(payload)` inside `publish()` |
| Connection | stays open and is reused by every `send()` | `run()` connects, calls `publish()`, then closes the connection |

In both modes send messages with `send(payload, { exchange, routingKey })`:
- pass a plain object: `send()` serializes it to JSON itself, so do not call `JSON.stringify` or `Buffer.from`;
- `exchange` and `routingKey` default to the ones from the config;
- it returns `true` when the message is published and `false` on error. On error it logs the error and calls `onSendError`, it never throws.

### Sending on demand
```typescript
import { BaseProducer, BaseProducerConfig } from 'amqplib-base-adapter';

const ProducerExampleConfig: BaseProducerConfig = {
  exchange: 'example_exchange',
  exchangeType: 'topic',
  routingKey: 'example_route',
  rmq: {
    host: env.RMQ_CLUSTER_ADDRESS,
    password: env.RMQ_CLUSTER_PASSWORD,
    port: env.RMQ_CLUSTER_PORT,
    username: env.RMQ_CLUSTER_USERNAME,
  },
  environment: env.ENVIRONMENT,
};

class EventsProducer extends BaseProducer {
  async onSendError(error: unknown) {
    this.logger.error('[EventsProducer] send failed', { error });
  }
}

const eventsProducer = new EventsProducer(ProducerExampleConfig);

async function onUserCreated(userId: number) {
  await eventsProducer.ensureConnection();
  const sent = await eventsProducer.send({ event: 'user_created', userId });

  if (!sent) {
    throw new Error(`user_created event for user ${userId} was not published`);
  }
}
```

`publish()` is not needed here. Its default implementation throws, so calling `run()` on such a producer fails with a clear error instead of silently doing nothing.

### One-shot run
```typescript
class ProducerExample extends BaseProducer {
  async publish() {
    const sent = await this.send({ test: 'testdata1' });
    this.logger.info('[ProducerExample] publish result', { sent });
  }

  async onSendError(error: unknown) {
    this.logger.error('[ProducerExample] send failed', { error });
  }

  onClose() {
    this.logger.error('[ProducerExample] Connection closed, reconnecting', { errorCode: this.errorCode });
  }

  onError(error: any) {
    this.logger.error('[ProducerExample] Connection error', error, { errorCode: this.errorCode });
  }

  onConnectionFailed(error: Error) {
    this.logger.error('[ProducerExample] Connection failed:', error);
  }

  onBlocked(error: Error) {
    this.logger.error('[ProducerExample] Connection blocked:', error);
  }

  onDisconnected(error: Error) {
    this.logger.error('[ProducerExample] Connection disconnected:', error);
  }
}

const producerExample = new ProducerExample(ProducerExampleConfig);
void producerExample.run();
```

## Tests
```bash
yarn test
```

Tests use the built-in `node:test` runner and do not need a running RabbitMQ.

## Publishing
1. Bump `version` in `package.json` in the pull request.
2. After the pull request is merged, tag the merge commit and push the tag:
   ```bash
   git switch master && git pull --ff-only
   git tag v1.5.0
   git push origin v1.5.0
   ```
3. The `Publish to npm` workflow checks that the tag matches `package.json`, cleans `dist`, runs the tests and publishes the package.

The workflow publishes through npm Trusted Publishing, no token is needed. It is configured on npmjs.com in the package settings: Trusted Publisher → GitHub Actions, repository `iseekyouu/amqplib-base-adapter`, workflow `publish.yml`. Once it works, set publishing access to "Require two-factor authentication and disallow tokens" and revoke old publish tokens.

Manual publishing (fallback) from a clean `master`: `npm login` with 2FA, then `yarn push`. `prepublishOnly` cleans `dist`, builds and runs the tests before publishing.
