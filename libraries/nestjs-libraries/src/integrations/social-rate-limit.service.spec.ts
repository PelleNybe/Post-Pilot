import {
  PLATFORM_RATE_LIMITS,
  extractRateLimitHeaders,
  parseRetryAfterMs,
  socialRateLimitService,
} from './social-rate-limit.service';

describe('SocialRateLimitService', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    socialRateLimitService.clearMemoryState();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('returns platform defaults and conservative fallback for unknown providers', () => {
    expect(socialRateLimitService.getPolicy('youtube').maxPostsPer24h).toBe(
      PLATFORM_RATE_LIMITS.youtube.maxPostsPer24h,
    );
    expect(socialRateLimitService.getPolicy('youtube').maxPostsPer24h).toBe(6);

    const fallback = socialRateLimitService.getPolicy('some-new-platform');
    expect(fallback.maxPostsPer24h).toBeGreaterThan(0);
    expect(fallback.maxPostsPerHour).toBeGreaterThan(0);
    expect(fallback.minIntervalSeconds).toBeGreaterThan(0);
  });

  it('supports environment overrides per provider', () => {
    process.env.SOCIAL_RATE_LIMIT_X_DAILY = '12';
    process.env.SOCIAL_RATE_LIMIT_X_HOURLY = '4';
    process.env.SOCIAL_RATE_LIMIT_X_MIN_INTERVAL_SEC = '90';

    const policy = socialRateLimitService.getPolicy('x');
    expect(policy.maxPostsPer24h).toBe(12);
    expect(policy.maxPostsPerHour).toBe(4);
    expect(policy.minIntervalSeconds).toBe(90);
  });

  it('enforces minimum spacing, hourly limit, and 24-hour rolling cap', async () => {
    const baseNow = 1_700_000_000_000;
    const integrationId = 'int-youtube-1';

    // Default youtube policy: 6/day, 3/hour, 120s min spacing
    const initial = await socialRateLimitService.getAccountQuotaStatus(
      integrationId,
      'youtube',
      baseNow,
    );
    expect(initial.canPostNow).toBe(true);
    expect(initial.remainingToday).toBe(6);
    expect(initial.remainingThisHour).toBe(3);
    expect(initial.status).toBe('healthy');

    // Record 1st post -> hits min interval of 120s immediately after
    await socialRateLimitService.recordPostPublished(integrationId, baseNow);
    const afterMinWaitCheck = await socialRateLimitService.getAccountQuotaStatus(
      integrationId,
      'youtube',
      baseNow + 30_000,
    );
    expect(afterMinWaitCheck.canPostNow).toBe(false);
    expect(afterMinWaitCheck.waitMs).toBe(90_000);
    expect(afterMinWaitCheck.status).toBe('throttled');

    // Space 3 posts cleanly beyond minInterval -> hits hourly limit (3/hour)
    await socialRateLimitService.recordPostPublished(
      integrationId,
      baseNow + 150_000,
    );
    await socialRateLimitService.recordPostPublished(
      integrationId,
      baseNow + 300_000,
    );

    const afterHourly = await socialRateLimitService.getAccountQuotaStatus(
      integrationId,
      'youtube',
      baseNow + 500_000,
    );
    expect(afterHourly.usedThisHour).toBe(3);
    expect(afterHourly.remainingThisHour).toBe(0);
    expect(afterHourly.canPostNow).toBe(false);
    expect(afterHourly.waitMs).toBeGreaterThan(0);

    // Space 3 more posts in a later hour within 24h -> hits daily limit (6/24h)
    await socialRateLimitService.recordPostPublished(
      integrationId,
      baseNow + 4_000_000,
    );
    await socialRateLimitService.recordPostPublished(
      integrationId,
      baseNow + 4_200_000,
    );
    await socialRateLimitService.recordPostPublished(
      integrationId,
      baseNow + 4_400_000,
    );

    const afterDaily = await socialRateLimitService.getAccountQuotaStatus(
      integrationId,
      'youtube',
      baseNow + 9_000_000,
    );
    expect(afterDaily.usedToday).toBe(6);
    expect(afterDaily.remainingToday).toBe(0);
    expect(afterDaily.canPostNow).toBe(false);
    expect(afterDaily.reason).toContain('24h');
  });

  it('parses Retry-After numeric seconds and HTTP dates', () => {
    const now = 1_700_000_000_000;
    expect(parseRetryAfterMs({ 'retry-after': '120' }, now)).toBe(120_000);

    const futureIso = new Date(now + 45_000).toUTCString();
    const parsedDate = parseRetryAfterMs({ 'Retry-After': futureIso }, now);
    expect(parsedDate).toBeGreaterThanOrEqual(44_000);
    expect(parsedDate).toBeLessThanOrEqual(46_000);
  });

  it('parses X user-limit headers and Meta usage headers', async () => {
    const now = 1_700_000_000_000;
    const xResetSec = Math.floor((now + 1800_000) / 1000);

    const parsedX = extractRateLimitHeaders(
      new Headers({
        'x-user-limit-24hour-limit': '50',
        'x-user-limit-24hour-remaining': '2',
        'x-user-limit-24hour-reset': String(xResetSec),
      }),
      now,
    );
    expect(parsedX.limit).toBe(50);
    expect(parsedX.remaining).toBe(2);
    expect(parsedX.resetAtMs).toBe(xResetSec * 1000);

    // Lower live API header remaining tightens effectiveRemaining and sets caution status
    await socialRateLimitService.recordResponseHeaders(
      'int-x-1',
      {
        'x-user-limit-24hour-limit': '50',
        'x-user-limit-24hour-remaining': '2',
        'x-user-limit-24hour-reset': String(xResetSec),
      },
      now,
    );
    const xQuota = await socialRateLimitService.getAccountQuotaStatus(
      'int-x-1',
      'x',
      now,
    );
    expect(xQuota.apiHeaderRemaining).toBe(2);
    expect(xQuota.effectiveRemaining).toBe(2);
    expect(xQuota.status).toBe('caution');

    // Meta >= 90% usage triggers proactive 15m cooldown
    await socialRateLimitService.recordResponseHeaders(
      'int-ig-1',
      {
        'x-app-usage': JSON.stringify({
          call_count: 94,
          total_cputime: 20,
          total_time: 15,
        }),
      },
      now,
    );
    const igQuota = await socialRateLimitService.getAccountQuotaStatus(
      'int-ig-1',
      'instagram',
      now + 1000,
    );
    expect(igQuota.apiUsagePercent).toBe(94);
    expect(igQuota.canPostNow).toBe(false);
    expect(igQuota.status).toBe('throttled');
    expect(igQuota.waitMs).toBeGreaterThan(10 * 60_000);
  });

  it('applies AIMD backoff on rate-limit hits and recovers gradually on success', async () => {
    const now = 1_700_000_000_000;
    const integrationId = 'int-li-1';

    const hit1 = await socialRateLimitService.recordRateLimitHit(
      integrationId,
      undefined,
      now,
    );
    expect(hit1.adaptiveFactor).toBe(0.75);
    expect(hit1.waitMs).toBeGreaterThanOrEqual(5 * 60_000);

    const throttled = await socialRateLimitService.getAccountQuotaStatus(
      integrationId,
      'linkedin',
      now + 1000,
    );
    expect(throttled.canPostNow).toBe(false);
    expect(throttled.adaptiveFactor).toBe(0.75);
    expect(throttled.effectiveDailyLimit).toBe(Math.floor(20 * 0.75));

    // Success gradually nudges adaptiveFactor back upward (+0.05 capped at 1)
    await socialRateLimitService.recordPostPublished(
      integrationId,
      now + hit1.waitMs + 1000,
    );
    const recovered = await socialRateLimitService.getAccountQuotaStatus(
      integrationId,
      'linkedin',
      now + hit1.waitMs + 120_000,
    );
    expect(recovered.adaptiveFactor).toBeCloseTo(0.8, 2);
  });

  it('propagates active integration context via AsyncLocalStorage', async () => {
    expect(socialRateLimitService.getActiveContext()).toBeUndefined();

    const inside = await socialRateLimitService.runWithIntegrationContext(
      'int-ctx-1',
      'threads',
      async () => {
        return socialRateLimitService.getActiveContext();
      },
    );

    expect(inside).toEqual({
      integrationId: 'int-ctx-1',
      providerIdentifier: 'threads',
    });
    expect(socialRateLimitService.getActiveContext()).toBeUndefined();
  });
});
