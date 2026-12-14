import {
  SocialAbstract,
  RefreshToken,
  BadBody,
  RateLimitExceeded,
} from './social.abstract';
import { socialRateLimitService } from './social-rate-limit.service';

jest.mock('@postpilot/helpers/utils/ssrf-validator', () => ({
  validateUrlForSSRF: jest.fn().mockResolvedValue(undefined),
}));

class TestProvider extends SocialAbstract {
  identifier = 'test-provider';
  override maxConcurrentJob = 2;
}

describe('SocialAbstract', () => {
  let provider: TestProvider;

  beforeEach(() => {
    provider = new TestProvider();
    socialRateLimitService.clearMemoryState();
    jest.clearAllMocks();
  });

  it('enforces maxConcurrentJob semaphore limit across parallel runInConcurrent calls', async () => {
    let active = 0;
    let peak = 0;

    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        provider.runInConcurrent(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          return i;
        })
      )
    );

    expect(peak).toBe(2);
  });

  it('bypasses semaphore limit when ignoreConcurrency is true', async () => {
    let active = 0;
    let peak = 0;

    await Promise.all(
      Array.from({ length: 4 }, () =>
        provider.runInConcurrent(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
        }, true)
      )
    );

    expect(peak).toBe(4);
  });

  it('treats any 2xx status as success and throws RefreshToken on 401', async () => {
    const origFetch = global.fetch;
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ status: 204, text: jest.fn() } as any)
      .mockResolvedValueOnce({
        status: 401,
        text: jest.fn().mockResolvedValue('{"error":"expired"}'),
      } as any)
      .mockResolvedValueOnce({
        status: 400,
        text: jest.fn().mockResolvedValue('{"error":"bad"}'),
      } as any);

    const okRes = await provider.fetch('https://api.example.com/ok');
    expect(okRes.status).toBe(204);

    await expect(
      provider.fetch('https://api.example.com/unauth')
    ).rejects.toThrow(RefreshToken);

    await expect(
      provider.fetch('https://api.example.com/bad')
    ).rejects.toThrow(BadBody);

    global.fetch = origFetch;
  });

  it('records response headers and throws RateLimitExceeded with cooldown on 429 Retry-After', async () => {
    const origFetch = global.fetch;
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        headers: new Headers({
          'x-ratelimit-limit': '50',
          'x-ratelimit-remaining': '7',
        }),
        text: jest.fn(),
      } as any)
      .mockResolvedValueOnce({
        status: 429,
        headers: new Headers({ 'Retry-After': '120' }),
        text: jest.fn().mockResolvedValue('{"error":"rate_limit_exceeded"}'),
      } as any);

    await socialRateLimitService.runWithIntegrationContext(
      'int-fetch-1',
      'x',
      async () => {
        await provider.fetch('https://api.example.com/ok');
        const midQuota = await socialRateLimitService.getAccountQuotaStatus(
          'int-fetch-1',
          'x',
        );
        expect(midQuota.apiHeaderRemaining).toBe(7);

        await expect(
          provider.fetch('https://api.example.com/limited', {}, 'rate-test'),
        ).rejects.toThrow(RateLimitExceeded);
      },
    );

    const afterQuota = await socialRateLimitService.getAccountQuotaStatus(
      'int-fetch-1',
      'x',
    );
    expect(afterQuota.canPostNow).toBe(false);
    expect(afterQuota.recentRateLimitHits).toBe(1);
    expect(afterQuota.waitMs).toBeGreaterThanOrEqual(110_000);

    global.fetch = origFetch;
  });
});
