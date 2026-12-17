# Overview
Base adapter for [amqplib](https://www.npmjs.com/package/amqplib)

NPM https://www.npmjs.com/package/amqplib-base-adapter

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
| `shouldRequeue(message, error)` | no | returns `nack.requeue` | decide per failed message whether it goes back to the queue, see [Requeueing transient errors](#requeueing-transient-errors) |
| `onMessageError(message, error)` | no | does nothing | run code after a failed message is nacked or acked |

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

  shouldRequeue(message: Message, error: unknown) {
    return (error as NodeJS.ErrnoException)?.code === 'ECONNREFUSED';
  }

  async onMessageError(message: Message, error: unknown) {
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
- `handleMessage` throws and `nack.requeue` is `true` or `shouldRequeue(message, error)` returns `true`: the message is nacked with `nack.allUpTo` and `requeue: true`, then `onMessageError` is called.
- `handleMessage` throws, `nack.requeue` is `false` and `shouldRequeue` returns `false`: the message is acked and dropped, then `onMessageError` is called. By default `shouldRequeue` returns `nack.requeue`.
- The message body is not valid JSON: the message is handled as a failed one without calling `handleMessage`.

The default `nack` config is `{ allUpTo: false, requeue: true }`: a failed message goes back to the queue and is redelivered immediately. Pass `requeue: false` to drop failed messages.

A dropped message is acked, not nacked with `requeue: false`, so it never reaches the queue's dead letter exchange. The dead letter exchange gets only messages that exceed the quorum queue's `delivery-limit`, see [Requeueing transient errors](#requeueing-transient-errors).

Do not catch errors in `handleMessage` only to log them: the message is then acked and lost. The consumer already logs every failed message. Catch a specific error only when you deliberately want to ack and skip the message, and rethrow everything else.

## Requeueing transient errors
To keep a message that failed because of a transient error (e.g. a database is down), set `nack.requeue: false`, override `shouldRequeue` and return `true` for that error. The message is nacked with `requeue: true` and goes back to the queue. Other failed messages are acked and dropped. With `nack.requeue: true` every failed message is requeued, whatever `shouldRequeue` returns.

```typescript
class ConsumerExample extends BaseConsumer {
  async handleMessage(message: any) {
    await Model.create(message);
  }

  shouldRequeue(message: Message, error: unknown) {
    return error instanceof MongoNetworkError;
  }
}

const consumer = new ConsumerExample({
  ...config,
  nack: { allUpTo: false, requeue: false },
});
```

Notes:
- The message is redelivered immediately, and with `prefetch` it comes back to the same consumer. Wait for the cause to go away before handling the redelivered message, otherwise the consumer spins in a loop.
- A quorum queue counts redeliveries in the `x-delivery-count` header. RabbitMQ 4.x drops the message after the queue's `delivery-limit` (20 by default), or dead letters it if the queue has a dead letter exchange. To retry after a pause, see [Wait queue](#wait-queue).
- Make `handleMessage` idempotent: a requeued message is processed again from the start.
- If `shouldRequeue` throws, the consumer logs the error with type `amqp-hook-failed` and uses `nack.requeue`: nacks with requeue or acks; `onMessageError` still runs.
- Errors thrown by `onMessageSuccess` and `onMessageError` are logged and do not affect ack/nack.

### Wait queue
Pass `requeue` in the consumer config to declare a wait queue for messages that exceeded the `delivery-limit`:

```typescript
const consumer = new ConsumerExample({
  ...config,
  nack: { allUpTo: false, requeue: false },
  requeue: {
    exchange: 'delay.ex',
    exchangeType: 'topic',
    routingKey: 'requeue.example',
    queue: 'example.queue.dlq',
    ttlMs: 5 * 60 * 1000,
  },
});
```

On every (re)connect, before the consumer queue, the consumer declares `exchange` and a quorum `queue` bound to it by `routingKey`. The wait queue has `x-message-ttl` = `ttlMs` and dead letters through the default exchange back to the consumer queue. The consumer queue does not consume from it.

A queue's arguments cannot be changed after it is declared, so the dead letter exchange of the consumer queue is set by a RabbitMQ policy, not by the library:

| Key | Value |
| --- | --- |
| `dead-letter-exchange` | `requeue.exchange` |
| `dead-letter-routing-key` | `requeue.routingKey` |
| `dead-letter-strategy` | `at-least-once` |
| `overflow` | `reject-publish` |
| `delivery-limit` | `20` |

After `delivery-limit` redeliveries the broker moves the message to the wait queue; after `ttlMs` it comes back to the consumer queue with a fresh delivery count, and the broker adds the round to the `x-death` header. Rounds are not limited. Redeliveries within a round are immediate, so the pause of `ttlMs` starts only after the `delivery-limit` attempts.

Anchor the policy pattern with `$` (e.g. `^example\.queue$`), otherwise it also matches the wait queue.

`queue`, `exchangeType` and `ttlMs` cannot be changed once the queue and the exchange are declared: the broker rejects the setup with `PRECONDITION_FAILED` and the consumer does not start. Delete the wait queue first, or use a new name.

Create the policy only after a consumer of a version that acks dropped messages is deployed: with an older version a dropped message is nacked with `requeue: false` and goes to the dead letter exchange too.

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
   git tag v1.7.0
   git push origin v1.7.0
   ```
3. The `Publish to npm` workflow checks that the tag matches `package.json`, cleans `dist`, runs the tests and publishes the package.

The workflow publishes through npm Trusted Publishing, no token is needed. It is configured on npmjs.com in the package settings: Trusted Publisher → GitHub Actions, repository `iseekyouu/amqplib-base-adapter`, workflow `publish.yml`. Once it works, set publishing access to "Require two-factor authentication and disallow tokens" and revoke old publish tokens.

Manual publishing (fallback) from a clean `master`: `npm login` with 2FA, then `yarn push`. `prepublishOnly` cleans `dist`, builds and runs the tests before publishing.
