import { Logger } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';

interface ThrottlerStorageRecord {
  totalHits: number;
  timeToExpire: number;
  isBlocked: boolean;
  timeToBlockExpire: number;
}
import type Redis from 'ioredis';

/**
 * Atomic fixed-window rate limiting with optional blocking window in Redis.
 *
 * Input `ttl` and `blockDuration` are in MILLISECONDS (@nestjs/throttler v6).
 * Output `timeToExpire` and `timeToBlockExpire` are in SECONDS (used for Retry-After / Reset headers).
 *
 * Fails open when Redis is unavailable (availability of traffic) and logs an error;
 * Redis unavailability is separately surfaced as DOWN by /ready.
 */
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private lastFailureLoggedAt = 0;

  private static readonly SCRIPT = `
local hitsKey = KEYS[1]
local blockKey = KEYS[2]
local ttlMs = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local blockMs = tonumber(ARGV[3])

local blockTtl = redis.call('PTTL', blockKey)
if blockTtl > 0 then
  local current = tonumber(redis.call('GET', hitsKey) or tostring(limit))
  local hitTtl = redis.call('PTTL', hitsKey)
  if hitTtl < 0 then hitTtl = ttlMs end
  return {current + 1, math.max(1, math.ceil(hitTtl / 1000)), 1, math.max(1, math.ceil(blockTtl / 1000))}
end

local hits = redis.call('INCR', hitsKey)
if hits == 1 then
  redis.call('PEXPIRE', hitsKey, ttlMs)
end
local ttl = redis.call('PTTL', hitsKey)
if ttl < 0 then
  redis.call('PEXPIRE', hitsKey, ttlMs)
  ttl = ttlMs
end

if hits > limit then
  if blockMs > 0 then
    redis.call('SET', blockKey, 1, 'PX', blockMs)
  end
  local blockSeconds = math.max(1, math.ceil((blockMs > 0 and blockMs or ttl) / 1000))
  return {hits, math.max(1, math.ceil(ttl / 1000)), 1, blockSeconds}
end

return {hits, math.max(1, math.ceil(ttl / 1000)), 0, 0}
`;

  constructor(private readonly redis: Redis) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const base = `throttle:{${key}:${throttlerName}}`;
    const hitsKey = `${base}:hits`;
    const blockKey = `${base}:block`;

    try {
      const raw = (await this.redis.eval(
        RedisThrottlerStorage.SCRIPT,
        2,
        hitsKey,
        blockKey,
        String(ttl),
        String(limit),
        String(blockDuration),
      )) as Array<string | number>;

      return {
        totalHits: Number(raw[0]),
        timeToExpire: Number(raw[1]),
        isBlocked: Number(raw[2]) === 1,
        timeToBlockExpire: Number(raw[3]),
      };
    } catch (error) {
      const now = Date.now();
      if (now - this.lastFailureLoggedAt > 10_000) {
        this.lastFailureLoggedAt = now;
        this.logger.error(
          `Rate-limit Redis indisponible (fail-open): ${error instanceof Error ? error.message : 'erreur inconnue'}`,
        );
      }
      return {
        totalHits: 1,
        timeToExpire: Math.ceil(ttl / 1_000),
        isBlocked: false,
        timeToBlockExpire: 0,
      };
    }
  }
}
