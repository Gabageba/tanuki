import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_ERROR_CODE, SORT_ORDER, SOURCE_AUTH_FAMILY } from '@tanuki/contracts';
import {
  CookieJar,
  SOURCE_ID,
  SourceAuthRequiredError,
  SourceSessionStorageError,
  SourceTokenExpiredError,
  currentSourceAccount,
  type SourceAccountScope,
} from '@tanuki/parsers';
import { ParsersClientService } from './parsers-client.service';

const setup = () => {
  const values = new Map<string, unknown>();
  const parser = {
    getHomeSection: vi.fn(async () => ({ items: [], hasNextPage: false })),
    getPages: vi.fn(),
  };
  const registry = {
    ready: async () => {},
    get: () => parser,
    listSources: vi.fn(() => [{ month: new Date().toISOString().slice(0, 7) }]),
  };
  const cache = {
    getOrSet: vi.fn(async <T>(key: string, _ttl: unknown, fetch: () => Promise<T>) => {
      if (!values.has(key)) values.set(key, await fetch());
      return { value: values.get(key), stale: false, fromCache: true };
    }),
  };
  const sourceHealth = {
    canAttempt: () => true,
    recordSuccess: vi.fn(),
    releaseProbe: vi.fn(),
    recordFailure: vi.fn(),
  };
  const sourceAccess = { resolveScope: vi.fn<() => Promise<SourceAccountScope | undefined>>() };
  const dependencies = [
    registry,
    cache,
    sourceHealth,
    { recordSuccess: vi.fn() },
    { run: async (_sourceId: string, task: () => Promise<unknown>) => task() },
    sourceAccess,
  ] as unknown as ConstructorParameters<typeof ParsersClientService>;
  return {
    service: new ParsersClientService(...dependencies),
    parser,
    registry,
    cache,
    sourceHealth,
    sourceAccess,
  };
};

afterEach(() => vi.useRealTimers());

describe('ParsersClientService selections cache', () => {
  it('isolates order, concrete month and page, reusing the same combination', async () => {
    const { service, parser } = setup();
    const request = { page: 1, variant: '2026-11', order: SORT_ORDER.LIKES };
    await service.getHomeSection('nudemoon', 'popular', request);
    await service.getHomeSection('nudemoon', 'popular', request);
    await service.getHomeSection('nudemoon', 'popular', { ...request, order: SORT_ORDER.VIEWS });
    await service.getHomeSection('nudemoon', 'popular', { ...request, variant: '2026-10' });
    await service.getHomeSection('nudemoon', 'popular', { ...request, page: 2 });
    expect(parser.getHomeSection).toHaveBeenCalledTimes(4);
  });

  it('rebuilds metadata in a new calendar month without a process restart', async () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-12-31T23:59:59Z');
    const { service, registry } = setup();
    expect((await service.getSources()).data.items[0]).toEqual({ month: '2026-12' });
    vi.setSystemTime('2027-01-01T00:00:00Z');
    expect((await service.getSources()).data.items[0]).toEqual({ month: '2027-01' });
    expect(registry.listSources).toHaveBeenCalledTimes(2);
  });
});

describe('ParsersClientService Inuko chapter access', () => {
  const CHAPTER_URL = 'book/chapter';
  const PAGES = [{ url: 'https://static.inuko.me/page' }];

  it('uses the linked session for reading and keeps its pages out of the guest cache', async () => {
    const { service, parser, cache, sourceHealth, sourceAccess } = setup();
    const account = { jar: new CookieJar() };
    sourceAccess.resolveScope.mockResolvedValueOnce({ [SOURCE_AUTH_FAMILY.INUKO]: account });
    parser.getPages.mockImplementation(async () => {
      if (currentSourceAccount(SOURCE_AUTH_FAMILY.INUKO) === account) return PAGES;
      throw new SourceAuthRequiredError('Login required', SOURCE_ID.PUREMANGA);
    });

    await expect(service.getPages(SOURCE_ID.PUREMANGA, CHAPTER_URL)).resolves.toMatchObject({
      data: { items: PAGES },
    });
    expect(cache.getOrSet).not.toHaveBeenCalled();

    await expect(service.getPages(SOURCE_ID.PUREMANGA, CHAPTER_URL)).rejects.toMatchObject({
      code: API_ERROR_CODE.SOURCE_AUTH_REQUIRED,
    });
    expect(sourceHealth.recordFailure).not.toHaveBeenCalled();
  });

  it('resolves the session once for both the cache decision and the request', async () => {
    const { service, parser, sourceAccess } = setup();
    sourceAccess.resolveScope
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue({ [SOURCE_AUTH_FAMILY.INUKO]: { jar: new CookieJar() } });
    parser.getPages.mockImplementation(async () => {
      expect(currentSourceAccount(SOURCE_AUTH_FAMILY.INUKO)).toBeUndefined();
      return PAGES;
    });

    await service.getPages(SOURCE_ID.PUREMANGA, CHAPTER_URL);
    expect(sourceAccess.resolveScope).toHaveBeenCalledExactlyOnceWith(SOURCE_ID.PUREMANGA, {
      forReading: true,
    });
  });
});

describe('ParsersClientService ReManga service authentication', () => {
  it.each([
    [
      new SourceTokenExpiredError('Expired', SOURCE_ID.REMANGA),
      API_ERROR_CODE.SOURCE_TOKEN_EXPIRED,
    ],
    [
      new SourceSessionStorageError('Cannot save session', SOURCE_ID.REMANGA),
      API_ERROR_CODE.SOURCE_UNAVAILABLE,
    ],
  ])('reports %s without recording a source failure', async (error, code) => {
    const { service, parser, sourceHealth } = setup();
    parser.getPages.mockRejectedValue(error);

    await expect(
      service.getPages(SOURCE_ID.REMANGA, '/api/v2/titles/chapters/42/'),
    ).rejects.toMatchObject({
      code,
    });
    expect(sourceHealth.releaseProbe).toHaveBeenCalledWith(SOURCE_ID.REMANGA);
    expect(sourceHealth.recordFailure).not.toHaveBeenCalled();
  });
});
