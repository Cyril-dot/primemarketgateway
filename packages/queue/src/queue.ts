/**
 * Reliable job queue over Upstash Redis (HTTP/REST).
 *
 * WHY A QUEUE AT ALL
 *
 * A gateway calling our webhook gets a handful of seconds before it declares
 * the delivery failed and retries. Neon's compute scales to zero, so the first
 * Postgres query after an idle period pays a cold start. Put those two facts
 * together and a quiet Sunday morning turns the ingress endpoint into a retry
 * storm on the one service that must never wobble.
 *
 * So ingress does exactly this: verify the source, push the raw body onto this
 * queue, return 200. The worker does the slow work afterwards, where a cold
 * start costs nothing.
 *
 * WHY REST RATHER THAN THE REDIS PROTOCOL
 *
 * Upstash's REST transport is connectionless, so there is no pool to exhaust
 * and no socket to go stale between serverless invocations — the same reason
 * we use Neon's HTTP driver. The cost is that BRPOP-style blocking reads are
 * not available, so the worker polls. For webhook volumes that is fine; the
 * poll interval is the only latency you pay.
 *
 * THE RELIABILITY PATTERN
 *
 * A naive `RPOP` loses the job if the worker dies mid-processing. Instead:
 *
 *   LMOVE      queue → processing   atomically claim (RIGHT → LEFT)
 *   ...work...
 *   LREM       processing           acknowledge
 *
 * A crash leaves the job in `processing`, where `recoverStale()` finds it and
 * puts it back. Nothing is lost, and the cost is that a job can be delivered
 * twice — which is fine, because every consumer downstream is idempotent. That
 * is the whole reason the ledger keys on business events rather than delivery
 * ids.
 */

import { Redis } from '@upstash/redis';

export interface QueueJob<T = unknown> {
  readonly id: string;
  readonly type: string;
  readonly payload: T;
  readonly enqueuedAt: string;
  readonly attempts: number;
}

export interface QueueConfig {
  readonly url: string;
  readonly token: string;
  /** Namespace, so test and live never share a queue. */
  readonly prefix?: string;
}

export class QueueError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'QueueError';
  }
}

const DEFAULT_MAX_ATTEMPTS = 8;

export class RedisQueue {
  private readonly redis: Redis;
  private readonly prefix: string;

  constructor(cfg: QueueConfig) {
    if (!cfg.url || !cfg.token) {
      throw new QueueError('Upstash URL and token are required. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.');
    }
    this.redis = new Redis({ url: cfg.url, token: cfg.token });
    this.prefix = cfg.prefix ?? 'primemarketpay';
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): RedisQueue {
    const url = env.UPSTASH_REDIS_REST_URL;
    const token = env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) {
      throw new QueueError(
        [
          'Upstash Redis is not configured.',
          '',
          'Add these to your .env, from the REST API section of the Upstash console:',
          '',
          '  UPSTASH_REDIS_REST_URL=https://xxx.upstash.io',
          '  UPSTASH_REDIS_REST_TOKEN=Axxxx...',
        ].join('\n'),
      );
    }
    return new RedisQueue({ url, token, prefix: env.QUEUE_PREFIX });
  }

  private key(name: string, suffix = ''): string {
    return `${this.prefix}:q:${name}${suffix}`;
  }

  /**
   * Enqueue a job.
   *
   * `dedupeKey` gives at-most-once ENQUEUE for a window. Gateways redeliver the
   * same callback, and while the downstream consumer is idempotent anyway,
   * there is no point paying for the same work five times. The dedupe is a
   * cost optimisation, not a correctness guarantee — correctness lives in the
   * consumer.
   */
  async enqueue<T>(
    queueName: string,
    type: string,
    payload: T,
    opts: { dedupeKey?: string; dedupeTtlSeconds?: number } = {},
  ): Promise<{ enqueued: boolean; jobId: string }> {
    const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

    if (opts.dedupeKey) {
      const dedupeKey = `${this.prefix}:dedupe:${queueName}:${opts.dedupeKey}`;
      // SET NX: only the first caller within the TTL wins.
      const won = await this.redis.set(dedupeKey, jobId, { nx: true, ex: opts.dedupeTtlSeconds ?? 86_400 });
      if (won === null) return { enqueued: false, jobId: '' };
    }

    const job: QueueJob<T> = {
      id: jobId,
      type,
      payload,
      enqueuedAt: new Date().toISOString(),
      attempts: 0,
    };

    try {
      await this.redis.lpush(this.key(queueName), JSON.stringify(job));
      return { enqueued: true, jobId };
    } catch (err) {
      // The caller MUST treat this as fatal and return non-2xx to the gateway,
      // so the gateway retries. Swallowing it loses the payment silently.
      throw new QueueError(`Failed to enqueue to ${queueName}`, { cause: err });
    }
  }

  /**
   * Atomically claim the oldest job. Returns null when the queue is empty.
   *
   * LMOVE rather than RPOPLPUSH: Redis deprecated RPOPLPUSH in 6.2 and the
   * Upstash client only exposes the modern command. Direction RIGHT → LEFT
   * reproduces the old semantics — we LPUSH on enqueue, so the oldest job is
   * at the right-hand end.
   */
  async claim<T>(queueName: string): Promise<QueueJob<T> | null> {
    const raw = await this.redis.lmove(this.key(queueName), this.key(queueName, ':processing'), 'right', 'left');
    if (raw === null || raw === undefined) return null;
    return parseJob<T>(raw);
  }

  /** Acknowledge. Removes the job from the processing list. */
  async ack(queueName: string, job: QueueJob): Promise<void> {
    await this.redis.lrem(this.key(queueName, ':processing'), 1, JSON.stringify(job));
  }

  /**
   * Report failure. Re-queues with an incremented attempt count, or moves the
   * job to the dead-letter list once `maxAttempts` is exhausted.
   *
   * Dead-lettered jobs are NOT discarded. Each one is a payment we failed to
   * process, and someone has to look at it.
   */
  async fail(queueName: string, job: QueueJob, error: string, maxAttempts = DEFAULT_MAX_ATTEMPTS): Promise<'retried' | 'dead_lettered'> {
    await this.redis.lrem(this.key(queueName, ':processing'), 1, JSON.stringify(job));

    const next = { ...job, attempts: job.attempts + 1 };

    if (next.attempts >= maxAttempts) {
      await this.redis.lpush(this.key(queueName, ':dead'), JSON.stringify({ ...next, lastError: error, deadAt: new Date().toISOString() }));
      return 'dead_lettered';
    }

    await this.redis.lpush(this.key(queueName), JSON.stringify(next));
    return 'retried';
  }

  /**
   * Return jobs stranded in `processing` by a crashed worker.
   *
   * Run this on worker startup and periodically. Without it, a job claimed by a
   * process that then died sits in the processing list forever — the payment is
   * neither completed nor visibly failed, which is the worst of both.
   */
  async recoverStale(queueName: string, olderThanMs = 300_000): Promise<number> {
    const processing = (await this.redis.lrange(this.key(queueName, ':processing'), 0, -1)) as unknown as string[];
    const cutoff = Date.now() - olderThanMs;
    let recovered = 0;

    for (const raw of processing) {
      const job = parseJob(raw);
      if (!job) continue;
      if (new Date(job.enqueuedAt).getTime() > cutoff) continue;

      await this.redis.lrem(this.key(queueName, ':processing'), 1, raw);
      await this.redis.lpush(this.key(queueName), JSON.stringify({ ...job, attempts: job.attempts + 1 }));
      recovered++;
    }

    return recovered;
  }

  async depth(queueName: string): Promise<{ pending: number; processing: number; dead: number }> {
    const p = this.redis.pipeline();
    p.llen(this.key(queueName));
    p.llen(this.key(queueName, ':processing'));
    p.llen(this.key(queueName, ':dead'));
    const [pending, processing, dead] = (await p.exec()) as unknown as number[];
    return { pending, processing, dead };
  }

  /** Inspect dead-lettered jobs. Every one is an unprocessed payment. */
  async deadLetters(queueName: string, limit = 50): Promise<unknown[]> {
    const raw = (await this.redis.lrange(this.key(queueName, ':dead'), 0, limit - 1)) as unknown as string[];
    return raw.map((r) => {
      try {
        return typeof r === 'string' ? JSON.parse(r) : r;
      } catch {
        return { unparseable: r };
      }
    });
  }

  async ping(): Promise<number> {
    const t0 = Date.now();
    await this.redis.ping();
    return Date.now() - t0;
  }

  /** Test-mode housekeeping. Refuses to touch anything outside a test prefix. */
  async purge(queueName: string): Promise<void> {
    if (!this.prefix.includes('test')) {
      throw new QueueError(`Refusing to purge with prefix "${this.prefix}". Purging a live queue discards unprocessed payments.`);
    }
    await this.redis.del(this.key(queueName), this.key(queueName, ':processing'), this.key(queueName, ':dead'));
  }
}

/**
 * The Upstash client auto-parses JSON responses, so a stored string may come
 * back already deserialised. Handling both shapes here rather than at every
 * call site — this bites people once and is invisible in types.
 */
function parseJob<T>(raw: unknown): QueueJob<T> | null {
  try {
    if (typeof raw === 'string') return JSON.parse(raw) as QueueJob<T>;
    if (raw && typeof raw === 'object') return raw as QueueJob<T>;
    return null;
  } catch {
    return null;
  }
}

export const QUEUES = {
  /** Raw provider callbacks awaiting verification and ledger work. */
  CALLBACKS: 'callbacks',
  /** Outbound webhooks to merchants. */
  MERCHANT_WEBHOOKS: 'merchant_webhooks',
  /** Charges in `unknown` awaiting a status query. */
  STATUS_POLLS: 'status_polls',
} as const;
