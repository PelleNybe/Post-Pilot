import { AsyncLocalStorage } from 'async_hooks';
import { Injectable, Logger } from '@nestjs/common';
import { ioRedis } from '@postpilot/nestjs-libraries/redis/redis.service';

export interface PlatformRateLimitPolicy {
  /** Safe maximum posts per rolling 24-hour window per connected account */
  maxPostsPer24h: number;
  /** Safe maximum posts per rolling 1-hour window per connected account */
  maxPostsPerHour: number;
  /** Minimum spacing in seconds between consecutive posts on the same account */
  minIntervalSeconds: number;
  /** Human-readable reference note for the platform limit */
  note: string;
}

export interface ParsedRateLimitHeaders {
  limit?: number;
  remaining?: number;
  resetAtMs?: number;
  retryAfterMs?: number;
  usagePercent?: number;
}

export interface AccountQuotaStatus {
  integrationId: string;
  provider: string;
  status: 'healthy' | 'caution' | 'throttled';
  canPostNow: boolean;
  dailyLimit: number;
  hourlyLimit: number;
  effectiveDailyLimit: number;
  effectiveHourlyLimit: number;
  usedToday: number;
  usedThisHour: number;
  remainingToday: number;
  remainingThisHour: number;
  /** Lowest of local remaining quota and live API header remaining (if reported) */
  effectiveRemaining: number;
  minIntervalSeconds: number;
  adaptiveFactor: number;
  recentRateLimitHits: number;
  apiHeaderRemaining: number | null;
  apiHeaderResetAt: string | null;
  apiUsagePercent: number | null;
  cooldownUntil: string | null;
  nextAvailableAt: string | null;
  waitMs: number;
  reason: string | null;
  note: string;
}

interface IntegrationRateState {
  postTimestamps: number[];
  cooldownUntilMs: number;
  recentHits: number;
  lastHitAtMs: number;
  adaptiveFactor: number;
  apiRemaining: number | null;
  apiLimit: number | null;
  apiResetAtMs: number | null;
  apiUsagePercent: number | null;
}

interface RateLimitContext {
  integrationId: string;
  providerIdentifier: string;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const STATE_TTL_SECONDS = 48 * 60 * 60;
const REDIS_KEY_PREFIX = 'postpilot:social-rate-limit:v1:';

/**
 * Conservative, account-safe default posting policies per social platform.
 * Can be overridden per provider via environment variables:
 *   SOCIAL_RATE_LIMIT_<PROVIDER>_DAILY
 *   SOCIAL_RATE_LIMIT_<PROVIDER>_HOURLY
 *   SOCIAL_RATE_LIMIT_<PROVIDER>_MIN_INTERVAL_SEC
 */
export const PLATFORM_RATE_LIMITS: Record<string, PlatformRateLimitPolicy> = {
  instagram: {
    maxPostsPer24h: 25,
    maxPostsPerHour: 5,
    minIntervalSeconds: 60,
    note: 'Instagram Graph API enforces a strict rolling 24h publishing cap (25-50 posts).',
  },
  'instagram-standalone': {
    maxPostsPer24h: 25,
    maxPostsPerHour: 5,
    minIntervalSeconds: 60,
    note: 'Instagram Standalone API enforces a strict rolling 24h publishing cap.',
  },
  x: {
    maxPostsPer24h: 50,
    maxPostsPerHour: 15,
    minIntervalSeconds: 30,
    note: 'X API enforces per-15min and 24h user/app tweet limits.',
  },
  linkedin: {
    maxPostsPer24h: 20,
    maxPostsPerHour: 5,
    minIntervalSeconds: 60,
    note: 'LinkedIn throttles rapid personal posting bursts to prevent spam flags.',
  },
  'linkedin-page': {
    maxPostsPer24h: 25,
    maxPostsPerHour: 6,
    minIntervalSeconds: 60,
    note: 'LinkedIn Organization pages enforce daily and burst posting limits.',
  },
  youtube: {
    maxPostsPer24h: 6,
    maxPostsPerHour: 3,
    minIntervalSeconds: 120,
    note: 'YouTube Data API default quota (10,000 units/day) allows ~6 video uploads/day.',
  },
  tiktok: {
    maxPostsPer24h: 15,
    maxPostsPerHour: 5,
    minIntervalSeconds: 60,
    note: 'TikTok Content Posting API limits pending/daily uploads per creator account.',
  },
  facebook: {
    maxPostsPer24h: 25,
    maxPostsPerHour: 6,
    minIntervalSeconds: 60,
    note: 'Facebook Graph API enforces App/BUC usage headers and anti-spam pacing.',
  },
  threads: {
    maxPostsPer24h: 50,
    maxPostsPerHour: 10,
    minIntervalSeconds: 30,
    note: 'Threads API allows up to 250 posts/24h; conservative default prevents spam flags.',
  },
  pinterest: {
    maxPostsPer24h: 25,
    maxPostsPerHour: 6,
    minIntervalSeconds: 60,
    note: 'Pinterest flags accounts with high-velocity pinning bursts.',
  },
  reddit: {
    maxPostsPer24h: 10,
    maxPostsPerHour: 3,
    minIntervalSeconds: 300,
    note: 'Reddit enforces strict anti-spam cooldowns between submissions.',
  },
  bluesky: {
    maxPostsPer24h: 50,
    maxPostsPerHour: 15,
    minIntervalSeconds: 20,
    note: 'Bluesky ATProto enforces point-based hourly/daily write limits.',
  },
  mastodon: {
    maxPostsPer24h: 40,
    maxPostsPerHour: 10,
    minIntervalSeconds: 20,
    note: 'Mastodon instances enforce per-user 5-minute and daily status limits.',
  },
  'mastodon-custom': {
    maxPostsPer24h: 40,
    maxPostsPerHour: 10,
    minIntervalSeconds: 20,
    note: 'Custom Mastodon instances enforce per-user rate limits.',
  },
  discord: {
    maxPostsPer24h: 100,
    maxPostsPerHour: 25,
    minIntervalSeconds: 5,
    note: 'Discord enforces per-channel and global webhook rate limits.',
  },
  slack: {
    maxPostsPer24h: 100,
    maxPostsPerHour: 25,
    minIntervalSeconds: 5,
    note: 'Slack Web API enforces ~1 message/sec per channel.',
  },
  telegram: {
    maxPostsPer24h: 100,
    maxPostsPerHour: 20,
    minIntervalSeconds: 5,
    note: 'Telegram Bot API limits group/channel broadcast frequency.',
  },
  dribbble: {
    maxPostsPer24h: 15,
    maxPostsPerHour: 5,
    minIntervalSeconds: 60,
    note: 'Dribbble API enforces per-minute and daily shot limits.',
  },
  medium: {
    maxPostsPer24h: 10,
    maxPostsPerHour: 3,
    minIntervalSeconds: 120,
    note: 'Medium enforces daily publication limits.',
  },
  devto: {
    maxPostsPer24h: 10,
    maxPostsPerHour: 3,
    minIntervalSeconds: 120,
    note: 'Dev.to enforces article creation rate limits.',
  },
  hashnode: {
    maxPostsPer24h: 15,
    maxPostsPerHour: 5,
    minIntervalSeconds: 60,
    note: 'Hashnode GraphQL API enforces mutation rate limits.',
  },
  wordpress: {
    maxPostsPer24h: 50,
    maxPostsPerHour: 15,
    minIntervalSeconds: 15,
    note: 'Self-hosted WordPress REST API safe default.',
  },
  lemmy: {
    maxPostsPer24h: 15,
    maxPostsPerHour: 4,
    minIntervalSeconds: 120,
    note: 'Lemmy instances enforce post creation rate limits.',
  },
  farcaster: {
    maxPostsPer24h: 50,
    maxPostsPerHour: 15,
    minIntervalSeconds: 20,
    note: 'Farcaster/Neynar enforces signer and API key rate limits.',
  },
  nostr: {
    maxPostsPer24h: 60,
    maxPostsPerHour: 15,
    minIntervalSeconds: 15,
    note: 'Nostr relays throttle high-frequency event publishing.',
  },
  vk: {
    maxPostsPer24h: 25,
    maxPostsPerHour: 6,
    minIntervalSeconds: 60,
    note: 'VK API enforces strict wall.post daily limits (50/day max).',
  },
  gmb: {
    maxPostsPer24h: 10,
    maxPostsPerHour: 3,
    minIntervalSeconds: 120,
    note: 'Google Business Profile enforces strict per-location posting limits.',
  },
  kick: {
    maxPostsPer24h: 30,
    maxPostsPerHour: 10,
    minIntervalSeconds: 30,
    note: 'Kick API rate limit safe default.',
  },
  twitch: {
    maxPostsPer24h: 30,
    maxPostsPerHour: 10,
    minIntervalSeconds: 30,
    note: 'Twitch Helix API rate limit safe default.',
  },
  default: {
    maxPostsPer24h: 25,
    maxPostsPerHour: 6,
    minIntervalSeconds: 60,
    note: 'Conservative default social publishing limit.',
  },
};

export function parseRetryAfterMs(
  headers?: Headers | Record<string, string | null | undefined>,
  nowMs = Date.now(),
): number | undefined {
  const raw = getHeader(headers, 'retry-after');
  if (!raw) return undefined;

  const trimmed = raw.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs * 1000) : undefined;
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}

export function extractRateLimitHeaders(
  headers?: Headers | Record<string, string | null | undefined>,
  nowMs = Date.now(),
): ParsedRateLimitHeaders {
  if (!headers) return {};
  const result: ParsedRateLimitHeaders = {};

  const retryAfterMs = parseRetryAfterMs(headers, nowMs);
  if (retryAfterMs !== undefined) {
    result.retryAfterMs = retryAfterMs;
  }

  // Standard, X/Twitter (v2 15m & 24h user/app), Bluesky, Mastodon, Reddit, LinkedIn headers
  const remainingCandidates = [
    getHeader(headers, 'x-user-limit-24hour-remaining'),
    getHeader(headers, 'x-app-limit-24hour-remaining'),
    getHeader(headers, 'x-rate-limit-remaining'),
    getHeader(headers, 'x-ratelimit-remaining'),
    getHeader(headers, 'ratelimit-remaining'),
  ];
  for (const val of remainingCandidates) {
    const num = parseNumericHeader(val);
    if (num !== undefined) {
      result.remaining =
        result.remaining === undefined ? num : Math.min(result.remaining, num);
    }
  }

  const limitCandidates = [
    getHeader(headers, 'x-user-limit-24hour-limit'),
    getHeader(headers, 'x-app-limit-24hour-limit'),
    getHeader(headers, 'x-rate-limit-limit'),
    getHeader(headers, 'x-ratelimit-limit'),
    getHeader(headers, 'ratelimit-limit'),
  ];
  for (const val of limitCandidates) {
    const num = parseNumericHeader(val);
    if (num !== undefined) {
      result.limit = num;
      break;
    }
  }

  const resetCandidates = [
    getHeader(headers, 'x-user-limit-24hour-reset'),
    getHeader(headers, 'x-app-limit-24hour-reset'),
    getHeader(headers, 'x-rate-limit-reset'),
    getHeader(headers, 'x-ratelimit-reset'),
    getHeader(headers, 'ratelimit-reset'),
  ];
  for (const val of resetCandidates) {
    const resetMs = parseResetHeaderMs(val, nowMs);
    if (resetMs !== undefined) {
      result.resetAtMs =
        result.resetAtMs === undefined
          ? resetMs
          : Math.max(result.resetAtMs, resetMs);
    }
  }

  // Meta / Facebook / Instagram usage headers: X-App-Usage & X-Business-Use-Case-Usage
  const appUsage = getHeader(headers, 'x-app-usage');
  if (appUsage) {
    try {
      const parsed = JSON.parse(appUsage);
      const maxPct = Math.max(
        Number(parsed.call_count || 0),
        Number(parsed.total_cputime || 0),
        Number(parsed.total_time || 0),
      );
      if (Number.isFinite(maxPct) && maxPct > 0) {
        result.usagePercent = Math.max(result.usagePercent || 0, maxPct);
      }
    } catch {
      // ignore malformed header
    }
  }

  const bucUsage = getHeader(headers, 'x-business-use-case-usage');
  if (bucUsage) {
    try {
      const parsed = JSON.parse(bucUsage);
      for (const entries of Object.values(parsed)) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          const maxPct = Math.max(
            Number(entry?.call_count || 0),
            Number(entry?.total_cputime || 0),
            Number(entry?.total_time || 0),
          );
          if (Number.isFinite(maxPct) && maxPct > 0) {
            result.usagePercent = Math.max(result.usagePercent || 0, maxPct);
          }
          const regainMins = Number(entry?.estimated_time_to_regain_access || 0);
          if (Number.isFinite(regainMins) && regainMins > 0) {
            result.retryAfterMs = Math.max(
              result.retryAfterMs || 0,
              regainMins * 60 * 1000,
            );
          }
        }
      }
    } catch {
      // ignore malformed header
    }
  }

  return result;
}

function getHeader(
  headers: Headers | Record<string, string | null | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') {
    const val = (headers as Headers).get(name);
    return val ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

function parseNumericHeader(val?: string): number | undefined {
  if (!val) return undefined;
  const num = Number(val.trim());
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function parseResetHeaderMs(val: string | undefined, nowMs: number): number | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    // Epoch ms (> 1e12), epoch seconds (> 1e9), vs relative seconds
    if (num > 1_000_000_000_000) return Math.ceil(num);
    if (num > 1_000_000_000) return Math.ceil(num * 1000);
    return nowMs + Math.ceil(num * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  return Number.isNaN(parsedDate) ? undefined : parsedDate;
}

function emptyState(): IntegrationRateState {
  return {
    postTimestamps: [],
    cooldownUntilMs: 0,
    recentHits: 0,
    lastHitAtMs: 0,
    adaptiveFactor: 1.0,
    apiRemaining: null,
    apiLimit: null,
    apiResetAtMs: null,
    apiUsagePercent: null,
  };
}

@Injectable()
export class SocialRateLimitService {
  private readonly logger = new Logger(SocialRateLimitService.name);
  private readonly memoryStore = new Map<string, IntegrationRateState>();
  private readonly contextStorage = new AsyncLocalStorage<RateLimitContext>();

  getPolicy(providerIdentifier: string): PlatformRateLimitPolicy {
    const normalized = (providerIdentifier || 'default').toLowerCase();
    const baseKey = normalized.split('-')[0];
    const base =
      PLATFORM_RATE_LIMITS[normalized] ||
      PLATFORM_RATE_LIMITS[baseKey] ||
      PLATFORM_RATE_LIMITS.default;

    const envKey = normalized.replace(/[^a-z0-9]/g, '_').toUpperCase();
    const dailyEnv = Number(process.env[`SOCIAL_RATE_LIMIT_${envKey}_DAILY`]);
    const hourlyEnv = Number(process.env[`SOCIAL_RATE_LIMIT_${envKey}_HOURLY`]);
    const intervalEnv = Number(
      process.env[`SOCIAL_RATE_LIMIT_${envKey}_MIN_INTERVAL_SEC`],
    );

    return {
      ...base,
      maxPostsPer24h:
        Number.isFinite(dailyEnv) && dailyEnv > 0 ? dailyEnv : base.maxPostsPer24h,
      maxPostsPerHour:
        Number.isFinite(hourlyEnv) && hourlyEnv > 0 ? hourlyEnv : base.maxPostsPerHour,
      minIntervalSeconds:
        Number.isFinite(intervalEnv) && intervalEnv >= 0
          ? intervalEnv
          : base.minIntervalSeconds,
    };
  }

  runWithIntegrationContext<T>(
    integrationId: string,
    providerIdentifier: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.contextStorage.run(
      { integrationId, providerIdentifier },
      fn,
    );
  }

  getActiveContext(): RateLimitContext | undefined {
    return this.contextStorage.getStore();
  }

  private isRedisUsable(): boolean {
    return (
      !process.env.JEST_WORKER_ID &&
      Boolean(process.env.REDIS_URL) &&
      ioRedis.status === 'ready'
    );
  }

  private async loadState(
    integrationId: string,
    nowMs = Date.now(),
  ): Promise<IntegrationRateState> {
    let state: IntegrationRateState | undefined;
    if (this.isRedisUsable()) {
      try {
        const raw = await ioRedis.get(`${REDIS_KEY_PREFIX}${integrationId}`);
        if (raw) {
          state = { ...emptyState(), ...JSON.parse(raw) };
        }
      } catch {
        this.logger.warn(
          `Redis read failed for social rate limit (${integrationId}), falling back to memory`,
        );
      }
    }

    if (!state) {
      const mem = this.memoryStore.get(integrationId);
      state = mem
        ? { ...emptyState(), ...mem, postTimestamps: [...mem.postTimestamps] }
        : emptyState();
    }

    // Prune timestamps older than 24h
    state.postTimestamps = state.postTimestamps.filter((ts) => nowMs - ts < DAY_MS);

    // Clear expired API header snapshot
    if (state.apiResetAtMs && nowMs >= state.apiResetAtMs) {
      state.apiRemaining = null;
      state.apiResetAtMs = null;
      state.apiUsagePercent = null;
    }

    // Clear expired cooldown
    if (state.cooldownUntilMs && nowMs >= state.cooldownUntilMs) {
      state.cooldownUntilMs = 0;
    }

    // Decay recent 429 hits after 24h of no hits
    if (state.lastHitAtMs && nowMs - state.lastHitAtMs >= DAY_MS) {
      state.recentHits = 0;
      state.adaptiveFactor = Math.min(1.0, state.adaptiveFactor + 0.25);
    }

    return state;
  }

  private async saveState(
    integrationId: string,
    state: IntegrationRateState,
  ): Promise<void> {
    this.memoryStore.set(integrationId, state);
    if (this.isRedisUsable()) {
      try {
        await ioRedis.set(
          `${REDIS_KEY_PREFIX}${integrationId}`,
          JSON.stringify(state),
          'EX',
          STATE_TTL_SECONDS,
        );
      } catch {
        this.logger.warn(
          `Redis write failed for social rate limit (${integrationId}), state kept in memory`,
        );
      }
    }
  }

  async recordPostPublished(
    integrationId: string,
    nowMs = Date.now(),
  ): Promise<void> {
    const state = await this.loadState(integrationId, nowMs);
    state.postTimestamps.push(nowMs);
    // Gradual AIMD recovery on clean publishes
    if (state.adaptiveFactor < 1.0) {
      state.adaptiveFactor = Math.min(
        1.0,
        Math.round((state.adaptiveFactor + 0.05) * 100) / 100,
      );
    }
    if (state.apiRemaining !== null && state.apiRemaining > 0) {
      state.apiRemaining -= 1;
    }
    await this.saveState(integrationId, state);
  }

  async recordResponseHeaders(
    integrationId: string,
    headers: Headers | Record<string, string | null | undefined>,
    nowMs = Date.now(),
  ): Promise<ParsedRateLimitHeaders> {
    const parsed = extractRateLimitHeaders(headers, nowMs);
    if (
      parsed.remaining === undefined &&
      parsed.limit === undefined &&
      parsed.resetAtMs === undefined &&
      parsed.retryAfterMs === undefined &&
      parsed.usagePercent === undefined
    ) {
      return parsed;
    }

    const state = await this.loadState(integrationId, nowMs);
    if (parsed.remaining !== undefined) {
      state.apiRemaining = parsed.remaining;
    }
    if (parsed.limit !== undefined) {
      state.apiLimit = parsed.limit;
    }
    if (parsed.resetAtMs !== undefined) {
      state.apiResetAtMs = parsed.resetAtMs;
    }
    if (parsed.usagePercent !== undefined) {
      state.apiUsagePercent = parsed.usagePercent;
      // Meta/Graph usage >= 90%: proactively pause 15m to avoid account block
      if (parsed.usagePercent >= 90) {
        const proactiveCooldown = nowMs + 15 * 60 * 1000;
        state.cooldownUntilMs = Math.max(state.cooldownUntilMs, proactiveCooldown);
      }
    }
    if (parsed.retryAfterMs && parsed.retryAfterMs > 0) {
      state.cooldownUntilMs = Math.max(
        state.cooldownUntilMs,
        nowMs + parsed.retryAfterMs,
      );
    }
    await this.saveState(integrationId, state);
    return parsed;
  }

  async recordRateLimitHit(
    integrationId: string,
    retryAfterMs?: number,
    nowMs = Date.now(),
  ): Promise<{ cooldownUntilMs: number; waitMs: number; adaptiveFactor: number }> {
    const state = await this.loadState(integrationId, nowMs);
    state.recentHits += 1;
    state.lastHitAtMs = nowMs;
    // Multiplicative decrease (AIMD) so repeated 429s shrink the safe posting cap
    state.adaptiveFactor = Math.max(
      0.25,
      Math.round(state.adaptiveFactor * 0.75 * 100) / 100,
    );

    // Exponential fallback backoff: 5m -> 15m -> 45m -> 2h (capped at 2h)
    const fallbackBackoffMs = Math.min(
      2 * HOUR_MS,
      5 * 60 * 1000 * Math.pow(3, Math.min(state.recentHits - 1, 3)),
    );
    const effectiveWaitMs =
      retryAfterMs && retryAfterMs > 0
        ? Math.min(24 * HOUR_MS, retryAfterMs)
        : fallbackBackoffMs;

    state.cooldownUntilMs = Math.max(
      state.cooldownUntilMs,
      nowMs + effectiveWaitMs,
    );
    state.apiRemaining = 0;
    if (!state.apiResetAtMs || state.apiResetAtMs < state.cooldownUntilMs) {
      state.apiResetAtMs = state.cooldownUntilMs;
    }

    await this.saveState(integrationId, state);
    return {
      cooldownUntilMs: state.cooldownUntilMs,
      waitMs: Math.max(0, state.cooldownUntilMs - nowMs),
      adaptiveFactor: state.adaptiveFactor,
    };
  }

  async getAccountQuotaStatus(
    integrationId: string,
    providerIdentifier: string,
    nowMs = Date.now(),
  ): Promise<AccountQuotaStatus> {
    const policy = this.getPolicy(providerIdentifier);
    const state = await this.loadState(integrationId, nowMs);

    const effectiveDailyLimit = Math.max(
      1,
      Math.floor(policy.maxPostsPer24h * state.adaptiveFactor),
    );
    const effectiveHourlyLimit = Math.max(
      1,
      Math.floor(policy.maxPostsPerHour * state.adaptiveFactor),
    );

    const lastHourTimestamps = state.postTimestamps.filter(
      (ts) => nowMs - ts < HOUR_MS,
    );
    const usedToday = state.postTimestamps.length;
    const usedThisHour = lastHourTimestamps.length;

    const remainingToday = Math.max(0, effectiveDailyLimit - usedToday);
    const remainingThisHour = Math.max(0, effectiveHourlyLimit - usedThisHour);

    let effectiveRemaining = Math.min(remainingToday, remainingThisHour);
    if (state.apiRemaining !== null) {
      effectiveRemaining = Math.min(effectiveRemaining, state.apiRemaining);
    }

    let nextAvailableMs = nowMs;
    let reason: string | null = null;

    // 1. Active cooldown from 429 or Meta >=90% usage
    if (state.cooldownUntilMs > nowMs) {
      nextAvailableMs = Math.max(nextAvailableMs, state.cooldownUntilMs);
      reason = `Platform rate-limit cooldown active until ${new Date(state.cooldownUntilMs).toISOString()}`;
    }

    // 2. Live API header explicitly says 0 remaining
    if (state.apiRemaining !== null && state.apiRemaining <= 0) {
      const resetTarget = state.apiResetAtMs || nowMs + 15 * 60 * 1000;
      if (resetTarget > nextAvailableMs) {
        nextAvailableMs = resetTarget;
        reason = `Platform API reported 0 remaining requests until ${new Date(resetTarget).toISOString()}`;
      }
    }

    // 3. Rolling 24h cap reached
    if (remainingToday === 0 && state.postTimestamps.length > 0) {
      const oldestDay = state.postTimestamps[0];
      const resetDay = oldestDay + DAY_MS;
      if (resetDay > nextAvailableMs) {
        nextAvailableMs = resetDay;
        reason = `Daily safe limit reached (${usedToday}/${effectiveDailyLimit} posts in last 24h)`;
      }
    }

    // 4. Rolling 1h cap reached
    if (remainingThisHour === 0 && lastHourTimestamps.length > 0) {
      const oldestHour = lastHourTimestamps[0];
      const resetHour = oldestHour + HOUR_MS;
      if (resetHour > nextAvailableMs) {
        nextAvailableMs = resetHour;
        reason = `Hourly safe limit reached (${usedThisHour}/${effectiveHourlyLimit} posts in last hour)`;
      }
    }

    // 5. Minimum spacing between consecutive posts
    if (policy.minIntervalSeconds > 0 && state.postTimestamps.length > 0) {
      const lastPostTs = state.postTimestamps[state.postTimestamps.length - 1];
      const nextSpacingMs = lastPostTs + policy.minIntervalSeconds * 1000;
      if (nextSpacingMs > nextAvailableMs) {
        nextAvailableMs = nextSpacingMs;
        reason = `Minimum spacing (${policy.minIntervalSeconds}s) between posts on ${providerIdentifier}`;
      }
    }

    const waitMs = Math.max(0, nextAvailableMs - nowMs);
    const canPostNow = waitMs === 0 && effectiveRemaining > 0;

    let status: 'healthy' | 'caution' | 'throttled' = 'healthy';
    if (!canPostNow) {
      status = 'throttled';
    } else if (
      usedToday / effectiveDailyLimit >= 0.8 ||
      usedThisHour / effectiveHourlyLimit >= 0.8 ||
      (state.apiUsagePercent !== null && state.apiUsagePercent >= 75) ||
      (state.apiRemaining !== null &&
        (state.apiRemaining <= 2 ||
          (state.apiLimit !== null &&
            state.apiLimit > 0 &&
            state.apiRemaining / state.apiLimit <= 0.2))) ||
      state.adaptiveFactor < 1.0
    ) {
      status = 'caution';
    }

    return {
      integrationId,
      provider: providerIdentifier,
      status,
      canPostNow,
      dailyLimit: policy.maxPostsPer24h,
      hourlyLimit: policy.maxPostsPerHour,
      effectiveDailyLimit,
      effectiveHourlyLimit,
      usedToday,
      usedThisHour,
      remainingToday,
      remainingThisHour,
      effectiveRemaining,
      minIntervalSeconds: policy.minIntervalSeconds,
      adaptiveFactor: state.adaptiveFactor,
      recentRateLimitHits: state.recentHits,
      apiHeaderRemaining: state.apiRemaining,
      apiHeaderResetAt: state.apiResetAtMs
        ? new Date(state.apiResetAtMs).toISOString()
        : null,
      apiUsagePercent: state.apiUsagePercent,
      cooldownUntil: state.cooldownUntilMs
        ? new Date(state.cooldownUntilMs).toISOString()
        : null,
      nextAvailableAt: waitMs > 0 ? new Date(nextAvailableMs).toISOString() : null,
      waitMs,
      reason,
      note: policy.note,
    };
  }

  /** Test helper to clear in-memory state */
  clearMemoryState(): void {
    this.memoryStore.clear();
  }
}

export const socialRateLimitService = new SocialRateLimitService();
