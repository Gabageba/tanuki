import type { Parser } from './parser';
import type { RawTitle } from '../types';
import { SourceBlockedError, SourceOutageError } from '../errors';

const LIST_LIMIT = 20;

type ContractFailure = { message: string; cause?: unknown };

/** Что именно не сошлось — попадает в lastError источника и в сообщение упавшего теста. */
export class SourceContractError extends Error {}

/**
 * Полный путь чтения источника: каталог → страница тайтла → страницы главы. Это и есть рабочее
 * определение «источник жив»: каталог может отдаваться, пока чтение уже сломано, а именно чтение
 * пользователю и нужно.
 *
 * Одно описание на двоих — ночной контрактный тест (contract/live.test.ts) и рантаймовый пробник
 * (apps/api SourceProbeService) зовут эту функцию, чтобы «рабочий источник» не начал означать в
 * них разное.
 */
export const runSourceContract = async (parser: Parser): Promise<void> => {
  let list: RawTitle[];
  try {
    list = await parser.getList({ offset: 0, limit: LIST_LIMIT });
  } catch (error) {
    throw new SourceContractError(`getList: ${describeError(error)}`, { cause: error });
  }
  if (list.length === 0) {
    throw new SourceContractError('getList вернул пустой каталог');
  }
  if (list[0]!.chapters !== null) {
    throw new SourceContractError('getList вернул элемент с непустыми chapters');
  }

  // Один элемент каталога с честно пустым списком глав — не повод объявлять источник сломанным:
  // так, у SENKURO в выдаче встречается тайтл с командой перевода, но без единой главы. Та же
  // логика распространяется и на исключения из getDetails/getPages: у NUDEMOON, например,
  // мобильная версия страницы тайтла для самых свежих загрузок временами ещё не проиндексирована
  // (сайт честно отдаёт по этому урлу собственную заглушку "не найдено"), а у MANGABUFF свежий
  // тайтл может успеть попасть в каталог раньше, чем сайт реально отдаёт страницы его первой
  // главы — оба случая проходят уже через десяток страниц. Падаем только если ни один элемент
  // страницы каталога не довёл чтение до конца или источник запросил антибот-проверку.
  // Если чтение не заработало нигде, ошибки разбора важнее временных сбоев источника.
  let lastFailure: ContractFailure | undefined;
  let lastOutage: ContractFailure | undefined;
  const recordFailure = (operation: string, error: unknown) => {
    const message = `${operation}: ${describeError(error)}`;
    if (error instanceof SourceBlockedError) {
      throw new SourceContractError(message, { cause: error });
    }
    const failure = { message, cause: error };
    if (error instanceof SourceOutageError) {
      lastOutage = failure;
    } else {
      lastFailure = failure;
    }
  };

  for (const candidate of list) {
    let details: RawTitle;
    try {
      details = await parser.getDetails(candidate.url);
    } catch (error) {
      recordFailure(`getDetails(${candidate.url})`, error);
      continue;
    }
    if (!details.chapters || details.chapters.length === 0) {
      continue;
    }

    const chapter = details.chapters[0]!;
    let pages;
    try {
      pages = await parser.getPages(chapter.url);
    } catch (error) {
      recordFailure(`getPages(${chapter.url})`, error);
      continue;
    }
    if (pages.length === 0) {
      lastFailure = { message: `getPages(${chapter.url}) вернул пустой список` };
      continue;
    }
    const relative = pages.find((page) => !/^https?:\/\//.test(page.url));
    if (relative) {
      throw new SourceContractError(`getPages вернул неабсолютный url: ${relative.url}`);
    }
    return;
  }
  const failure = lastFailure ?? lastOutage;
  const summary = 'ни для одного тайтла на странице каталога не удалось прочитать страницы';
  throw new SourceContractError(failure ? `${summary}; причина — ${failure.message}` : summary, {
    cause: failure?.cause,
  });
};

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
