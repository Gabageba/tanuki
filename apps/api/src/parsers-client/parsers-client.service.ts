import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  SOURCE_AUTH_FAMILY,
  SOURCE_STATUS_REASON,
  catalogEntryFor,
  type ResolvedSearchFilters,
  type SearchFilterCriteria,
} from '@tanuki/contracts';
import {
  SOURCE_ID,
  SourceAuthRequiredError,
  SourceContractError,
  SourceSessionStorageError,
  createInukoSessionJar,
  parseInukoSessionValue,
  runSourceContract,
  runWithSourceAccounts,
  unappliedSearchFilters,
  type FilterSelection,
  type Parser,
  type ParsersRegistry,
  type SourceAccountScope,
} from '@tanuki/parsers';
import { CacheService } from '../cache/cache.service';
import { CACHE_TTL, type CacheTtlSpec } from '../cache/cache.constants';
import { cacheKey } from '../cache/cache-keys';
import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { SourceHealthService } from '../resilience/source-health.service';
import { SourceStatusService } from '../resilience/source-status.service';
import {
  ConcurrencyLimiterService,
  QueueOverflowError,
} from '../resilience/concurrency-limiter.service';
import {
  NotFoundApiException,
  RateLimitedException,
  SourceAccountRequiredException,
  SourceAuthRequiredException,
  SourceImportUnsupportedException,
  SourceTokenExpiredException,
  SourceUnavailableException,
} from '../common/errors';
import { SourceAccessService, hasSourceAccount } from '../source-accounts/source-access.service';
import { VIEWER_KIND } from '../source-accounts/models';
import { getViewer } from '../source-accounts/viewer-context';
import { toApiException } from './parser-error.mapper';
import { runWithParserContext } from '../observability/parser-context';
import { PARSER_CALL_CONTEXT } from '../observability/models';
import { PARSERS } from './parsers.provider';
import type {
  RawBookmarkFolder,
  RawFilterGroup,
  RawHomeSection,
  RawHomeSectionPage,
  RawHomeSectionParams,
  RawTitle,
  RawPage,
  RawSourceInfo,
} from './parsers-client.types';

/**
 * Общая для всех часть деталей: без глав, купленных тем, от чьего имени шёл запрос. Если после
 * этого глав не осталось, а платные у тайтла есть, — он для остальных за пейволом.
 */
const withoutPaidChapters = (title: RawTitle): RawTitle => {
  if (!title.chapters?.some((chapter) => chapter.isPaid)) return title;
  return { ...title, chapters: title.chapters.filter((chapter) => !chapter.isPaid) };
};

const PAGE_SIZE = 30;
const PUREMANGA_PROBE_SESSION_FILENAME = 'puremanga-probe.session';
// Не переиспользуем старые ответы подборок без типа тайтла.
const SELECTIONS_CACHE_VERSION = 'v7';

export type CachedResult<T> = {
  data: T;
  stale: boolean;
  /** Внутреннее время запроса источника; cache hit сохраняет его. */
  fetchedAt?: number;
};

@Injectable()
export class ParsersClientService {
  private readonly logger = new Logger(ParsersClientService.name);

  constructor(
    @Inject(PARSERS) private readonly parsers: ParsersRegistry,
    private readonly cache: CacheService,
    private readonly sourceHealth: SourceHealthService,
    private readonly sourceStatus: SourceStatusService,
    private readonly concurrencyLimiter: ConcurrencyLimiterService,
    private readonly sourceAccess: SourceAccessService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // /sources само по себе не бьёт по внешним сайтам (статические метаданные реестра),
  // поэтому идёт напрямую в кеш, без breaker/rate-limiter — как и раньше.
  async getSources(): Promise<CachedResult<{ items: RawSourceInfo[] }>> {
    // v8 — единый viewMode вместо отдельного варианта карточки; месяц обновляет варианты.
    // v6 — у блоков `homeSections` появились `variants` вместо `isPeriodSupported` (v5 — `kind`
    // и `isPeriodSupported`, v4 — сами `homeSections`, до них — `isSearchWithFiltersSupported` и
    // `domain`); без смены ключа записи, залитые до деплоя, ещё сутки (staleSeconds) отдавались
    // бы без полей.
    const result = await this.cache.getOrSet(
      cacheKey('sources', 'all', 'v8', new Date().toISOString().slice(0, 7)),
      CACHE_TTL.sources,
      () => Promise.resolve({ items: this.parsers.listSources() }),
    );
    return { data: result.value, stale: result.stale, fetchedAt: result.fetchedAt };
  }

  /**
   * Прогоняет по источнику полный путь чтения — проверка «жив ли он на самом деле» для
   * SourceProbeService. Возвращает текст ошибки или null при успехе.
   *
   * Сознательно идёт мимо кеша и мимо breaker'а, в отличие от всего остального в этом классе:
   * через guardedFetch пробник получал бы SOURCE_UNAVAILABLE на открытом breaker'е и не смог бы
   * проверить ровно те источники, ради которых нужен. Лимитер при этом на месте — вежливость к
   * сайту от способа вызова не зависит.
   */
  async probe(sourceId: string): Promise<string | null> {
    await this.parsers.ready();
    try {
      const parser = this.parsers.get(sourceId);
      await this.concurrencyLimiter.run(sourceId, () =>
        runWithParserContext(PARSER_CALL_CONTEXT.PROBE, () =>
          sourceId === SOURCE_ID.PUREMANGA
            ? this.probePureManga(parser)
            : runSourceContract(parser),
        ),
      );
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }

  private async probePureManga(parser: Parser): Promise<void> {
    const path = join(this.env.LIBSOCIAL_TOKEN_STORE_DIR, PUREMANGA_PROBE_SESSION_FILENAME);
    const cookie = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw new Error(`PureManga probe: could not read ${PUREMANGA_PROBE_SESSION_FILENAME}`, {
        cause: error,
      });
    });

    const scope: SourceAccountScope = {};
    if (cookie !== null) {
      const session = parseInukoSessionValue(cookie);
      if (!session) {
        throw new Error(`PureManga probe: invalid cookie in ${PUREMANGA_PROBE_SESSION_FILENAME}`);
      }
      scope[SOURCE_AUTH_FAMILY.INUKO] = {
        jar: await createInukoSessionJar(parser.info.domain, session),
      };
    }

    try {
      await runWithSourceAccounts(scope, () => runSourceContract(parser));
    } catch (error) {
      if (!(
        error instanceof SourceContractError && error.cause instanceof SourceAuthRequiredError
      )) {
        throw error;
      }

      const message =
        cookie === null
          ? `PureManga probe: chapter requires login and ${PUREMANGA_PROBE_SESSION_FILENAME} is missing`
          : 'PureManga probe: chapter requires login with the configured service session';
      throw new SourceContractError(message, { cause: error });
    }
  }

  async listTitles(
    sourceId: string,
    params: {
      page: number;
      /** Размер страницы; по умолчанию — страница каталога (PAGE_SIZE). */
      limit?: number;
      order?: string;
      direction?: string;
      query?: string;
      force?: boolean;
      filters?: FilterSelection[];
    },
  ): Promise<CachedResult<{ items: RawTitle[] }>> {
    const limit = params.limit ?? PAGE_SIZE;
    // Mirrors parse-filter-query's own wire format (including its `min..max` range syntax) —
    // not parsed back, just kept consistent so a cache key is recognizable next to the request
    // that produced it.
    const filtersKey = (params.filters ?? [])
      .map((f) =>
        'range' in f
          ? `${f.groupId}:${f.range.min ?? ''}..${f.range.max ?? ''}`
          : `${f.groupId}:${f.exclude ? '!' : ''}${f.key}`,
      )
      .sort()
      .join(',');
    const key = cacheKey(
      'catalog',
      sourceId,
      params.page,
      limit,
      params.order ?? '',
      params.direction ?? '',
      params.query ?? '',
      filtersKey,
    );
    return this.fetchCached(
      key,
      CACHE_TTL.catalog,
      sourceId,
      async (parser) => ({
        items: await parser.getList({
          offset: params.page * limit,
          limit,
          order: params.order,
          direction: params.direction,
          query: params.query,
          filters: params.filters,
        }),
      }),
      { force: params.force },
    );
  }

  /**
   * Критерии поиска (тип, статус) в виде фильтров источника. Сети не касается; источник без
   * соответствия (или без парсера, умеющего его) возвращает всё выбранное как неприменённое.
   */
  resolveSearchFilters(sourceId: string, criteria: SearchFilterCriteria): ResolvedSearchFilters {
    const parser = this.parsers.get(sourceId);
    return parser.resolveSearchFilters?.(criteria) ?? unappliedSearchFilters(criteria);
  }

  /** Блоки главной сайта — один ответ на источник, общий для всех: какие блоки показывать,
   *  решают настройки на фронте. */
  async getHome(sourceId: string): Promise<CachedResult<{ sections: RawHomeSection[] }>> {
    const key = cacheKey(
      'selections',
      SELECTIONS_CACHE_VERSION,
      sourceId,
      new Date().toISOString().slice(0, 7),
    );
    return this.fetchCached(key, CACHE_TTL.selections, sourceId, async (parser) => ({
      sections: (await parser.getHome?.()) ?? [],
    }));
  }

  /**
   * Порция одного блока главной — для блоков, которые сайт отдаёт порциями или по вариантам.
   * null — парсер этот блок отдельно не листает: он берётся из getHome одной порцией.
   */
  async getHomeSection(
    sourceId: string,
    sectionId: string,
    params: RawHomeSectionParams,
  ): Promise<CachedResult<{ page: RawHomeSectionPage | null }>> {
    const key = cacheKey(
      'selections',
      SELECTIONS_CACHE_VERSION,
      sourceId,
      sectionId,
      params.variant ?? '',
      params.order ?? '',
      params.page,
    );
    return this.fetchCached(key, CACHE_TTL.selections, sourceId, async (parser) => ({
      page: (await parser.getHomeSection?.(sectionId, params)) ?? null,
    }));
  }

  async getFilters(sourceId: string): Promise<CachedResult<{ groups: RawFilterGroup[] }>> {
    const key = cacheKey('filters', sourceId);
    return this.fetchCached(key, CACHE_TTL.filters, sourceId, async (parser) => ({
      groups: (await parser.getFilters?.()) ?? [],
    }));
  }

  /**
   * Список глав у тайтла с платными главами зависит от аккаунта: купленные видит только
   * купивший. В общий кеш такие главы не попадают, а человеку с аккаунтом детали такого тайтла
   * всегда достаются живым запросом — со всеми его покупками.
   */
  async getDetails(
    sourceId: string,
    url: string,
    options?: { force?: boolean },
  ): Promise<CachedResult<RawTitle>> {
    const key = cacheKey('details', sourceId, sourceId === 'remanga' ? 'auth-v2' : '', url);
    const scope = await this.sourceAccess.resolveScope(sourceId);
    const fetch = (parser: Parser) => parser.getDetails(url);

    // ReManga's protected title and chapter metadata depends on the viewer's Bearer token.
    // Never write or read that account-scoped response through the shared details cache.
    if (sourceId === 'remanga' && hasSourceAccount(scope)) {
      const fetchedAt = Date.now();
      return { data: await this.guardedFetch(sourceId, fetch, scope), stale: false, fetchedAt };
    }

    const result = await this.cache.getOrSet(
      key,
      CACHE_TTL.details,
      () => this.guardedFetch(sourceId, fetch, scope),
      { ...options, toShared: withoutPaidChapters },
    );
    if (!hasSourceAccount(scope) || !result.fromCache || !result.value.hasPaidChapters) {
      return { data: result.value, stale: result.stale, fetchedAt: result.fetchedAt };
    }

    try {
      const fetchedAt = Date.now();
      return { data: await this.guardedFetch(sourceId, fetch, scope), stale: false, fetchedAt };
    } catch (error) {
      if (error instanceof SourceAccountRequiredException) throw error;
      // Источник не ответил — общая версия без покупок лучше, чем ошибка.
      return { data: result.value, stale: true, fetchedAt: result.fetchedAt };
    }
  }

  /**
   * isPaid — глава платная (или её нет в общих деталях): её страницы получает только тот, кто
   * её открыл, и в общий кеш они не кладутся.
   */
  async getPages(
    sourceId: string,
    chapterUrl: string,
    options?: { isPaid?: boolean },
  ): Promise<CachedResult<{ items: RawPage[] }>> {
    const fetch = async (parser: Parser) => ({ items: await parser.getPages(chapterUrl) });
    const canHaveAccountPages =
      sourceId === SOURCE_ID.REMANGA ||
      catalogEntryFor(sourceId).authFamily === SOURCE_AUTH_FAMILY.INUKO;
    const readingScope = this.sourceAccess.resolveScope(sourceId, { forReading: true });
    if (options?.isPaid || canHaveAccountPages) {
      const scope = await readingScope;
      if (options?.isPaid || hasSourceAccount(scope)) {
        return { data: await this.guardedFetch(sourceId, fetch, scope), stale: false };
      }
    }
    const key = cacheKey('pages', sourceId, chapterUrl);
    return this.fetchCached(key, CACHE_TTL.pages, sourceId, fetch, { resolvedScope: readingScope });
  }

  /**
   * Закладки пользователя на источнике — всегда живым запросом от его аккаунта: они личные, в
   * кеш не кладутся. Без своего аккаунта (анонимная сессия) читать нечего.
   */
  async getBookmarks(sourceId: string): Promise<RawBookmarkFolder[]> {
    let parser: Parser;
    try {
      parser = this.parsers.get(sourceId);
    } catch (error) {
      throw toApiException(error, sourceId);
    }
    if (!parser.getBookmarks) throw new SourceImportUnsupportedException(sourceId);

    const scope = await this.sourceAccess.resolveScope(sourceId);
    if (!hasSourceAccount(scope)) throw new SourceAccountRequiredException(sourceId);
    return this.guardedFetch(sourceId, (fetchParser) => fetchParser.getBookmarks!(), scope);
  }

  private async fetchCached<T>(
    key: string,
    ttl: CacheTtlSpec,
    sourceId: string,
    doFetch: (parser: Parser) => Promise<T>,
    options?: { force?: boolean; resolvedScope?: Promise<SourceAccountScope | undefined> },
  ): Promise<CachedResult<T>> {
    // До кеша: закрытый для зрителя источник не читается и из общего кеша.
    const scope = await (options?.resolvedScope ?? this.sourceAccess.resolveScope(sourceId));
    const result = await this.cache.getOrSet(
      key,
      ttl,
      () => this.guardedFetch(sourceId, doFetch, scope),
      { force: options?.force },
    );
    return { data: result.value, stale: result.stale, fetchedAt: result.fetchedAt };
  }

  private async guardedFetch<T>(
    sourceId: string,
    doFetch: (parser: Parser) => Promise<T>,
    scope: SourceAccountScope | undefined,
  ): Promise<T> {
    // Прогрев реестра (SSO-логины) идёт в фоне, чтобы не задерживать старт сервера. Первые
    // запросы к источнику ждут его здесь — иначе они ушли бы анонимными.
    await this.parsers.ready();

    if (!this.sourceHealth.canAttempt(sourceId)) {
      throw new SourceUnavailableException(
        sourceId,
        this.sourceHealth.getRetryAfterSeconds(sourceId),
      );
    }

    // The parser lookup itself can throw (UnknownSourceError/NotImplementedError) — that's
    // not a source-health signal, it's a config/rollout state, so it's mapped and rethrown
    // before entering the breaker/limiter accounting below.
    let parser: Parser;
    try {
      parser = this.parsers.get(sourceId);
    } catch (error) {
      throw toApiException(error, sourceId);
    }

    try {
      // Scope входит внутри лимитера: отложенный в очереди вызов выполняется в контексте того,
      // кто освободил слот, а не того, кто встал в очередь.
      const value = await this.concurrencyLimiter.run(sourceId, () =>
        scope ? runWithSourceAccounts(scope, () => doFetch(parser)) : doFetch(parser),
      );
      this.sourceHealth.recordSuccess(sourceId);
      this.sourceStatus.recordSuccess(sourceId);
      return value;
    } catch (error) {
      if (error instanceof QueueOverflowError) {
        // Очередь переполнена локально — источник вообще не опрашивали, это не сигнал
        // здоровья источника, просто отпускаем пробный half-open слот, если он был занят.
        this.sourceHealth.releaseProbe(sourceId);
        throw new RateLimitedException(sourceId);
      }
      const apiError = toApiException(error, sourceId);
      const viewer = getViewer();
      // Не логируем исходное сообщение: оно может содержать URL или данные сессии.
      this.logger.warn(
        `Parser ${sourceId}: ${error instanceof Error ? error.constructor.name : typeof error} ` +
          `→ ${apiError.constructor.name}; viewer=${viewer.kind}`,
      );
      // Без своего аккаунта (анонимная сессия семейства) перелогиниваться нечем — это обычный
      // отказ источника гостю, а не протухший аккаунт.
      if (
        hasSourceAccount(scope) &&
        viewer.kind === VIEWER_KIND.USER &&
        (apiError instanceof SourceAuthRequiredException ||
          apiError instanceof SourceTokenExpiredException)
      ) {
        // Источник не принял сессию пользователя — дело в его аккаунте, а не в источнике.
        this.sourceHealth.releaseProbe(sourceId);
        await this.sourceAccess.markReloginRequired(viewer.userId, sourceId);
        throw new SourceAccountRequiredException(sourceId, true);
      }
      if (
        error instanceof SourceSessionStorageError ||
        apiError instanceof SourceAuthRequiredException ||
        apiError instanceof NotFoundApiException ||
        apiError instanceof SourceTokenExpiredException
      ) {
        // Ошибки отдельных ресурсов и локальные проблемы сервисной сессии не меняют статус источника.
        this.sourceHealth.releaseProbe(sourceId);
        throw apiError;
      }
      // Статус источника меняет не каждая ошибка, а только та, что открыла breaker: до этого
      // момента источник просто спотыкается, а не лежит.
      if (this.sourceHealth.recordFailure(sourceId)) {
        this.logger.warn(`Circuit breaker opened: ${sourceId} — ${apiError.constructor.name}`);
        this.sourceStatus.markDegraded(
          sourceId,
          SOURCE_STATUS_REASON.REQUEST_FAILURES,
          apiError.message,
        );
      }
      throw apiError;
    }
  }
}
