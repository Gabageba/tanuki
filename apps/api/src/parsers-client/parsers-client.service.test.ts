import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_ERROR_CODE, SORT_ORDER, SOURCE_AUTH_FAMILY } from '@tanuki/contracts';
import {
  CookieJar,
  NotFoundError,
  SOURCE_ID,
  SourceAuthRequiredError,
  SourceSessionStorageError,
  SourceTokenExpiredError,
  currentSourceAccount,
  type SourceAccountScope,
} from '@tanuki/parsers';
import { ParsersClientService } from './parsers-client.service';

const setup = (tokenStoreDir?: string) => {
  const values = new Map<string, unknown>();
  const parser = {
    info: { domain: 'v1.puremanga.me' },
    getHomeSection: vi.fn(async () => ({ items: [], hasNextPage: false })),
    getList: vi.fn(),
    getDetails: vi.fn(),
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
    { LIBSOCIAL_TOKEN_STORE_DIR: tokenStoreDir },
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

  it('uses the PureManga service session only for the full reading probe', async () => {
    const tokenStoreDir = await mkdtemp(join(tmpdir(), 'tanuki-puremanga-probe-'));
    try {
      const { service, parser } = setup(tokenStoreDir);
      parser.getList.mockResolvedValue([{ url: 'book', chapters: null }]);
      parser.getDetails.mockResolvedValue({ chapters: [{ url: CHAPTER_URL }] });
      parser.getPages.mockImplementation(async () => {
        const account = currentSourceAccount(SOURCE_AUTH_FAMILY.INUKO);
        const cookie = await account?.jar?.getCookieString('https://v1.puremanga.me/');
        if (cookie === '__otaku_session=test-probe-session') return PAGES;
        throw new SourceAuthRequiredError('Login required', SOURCE_ID.PUREMANGA);
      });

      await expect(service.probe(SOURCE_ID.PUREMANGA)).resolves.toContain(
        'puremanga-probe.session is missing',
      );
      await writeFile(join(tokenStoreDir, 'puremanga-probe.session'), 'test-probe-session\n', {
        mode: 0o600,
      });
      await expect(service.probe(SOURCE_ID.PUREMANGA)).resolves.toBeNull();
      await expect(service.getPages(SOURCE_ID.PUREMANGA, CHAPTER_URL)).rejects.toMatchObject({
        code: API_ERROR_CODE.SOURCE_AUTH_REQUIRED,
      });
    } finally {
      await rm(tokenStoreDir, { recursive: true, force: true });
    }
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

describe('ParsersClientService source health isolation', () => {
  it.each([SOURCE_ID.REMANGA, SOURCE_ID.MANGALIB])(
    'does not count missing titles or expired sessions against %s',
    async (sourceId) => {
      const { service, parser, sourceHealth } = setup();
      parser.getDetails.mockRejectedValueOnce(new NotFoundError('Missing title', sourceId));
      parser.getDetails.mockRejectedValueOnce(new SourceTokenExpiredError('Expired', sourceId));

      await expect(service.getDetails(sourceId, 'missing')).rejects.toMatchObject({
        code: API_ERROR_CODE.NOT_FOUND,
      });
      await expect(service.getDetails(sourceId, 'expired')).rejects.toMatchObject({
        code: API_ERROR_CODE.SOURCE_TOKEN_EXPIRED,
      });
      expect(sourceHealth.releaseProbe).toHaveBeenCalledTimes(2);
      expect(sourceHealth.recordFailure).not.toHaveBeenCalled();
    },
  );
});
