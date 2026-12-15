export type {
  RawTitle,
  RawChapter,
  RawPage,
  RawTag,
  RawSourceInfo,
  RawContentRating,
  RawFilterGroup,
  RawFilterOption,
  RawHomeSection,
  RawHomeSectionInfo,
  RawHomeSectionPage,
  RawHomeSectionParams,
  RawBookmark,
  RawBookmarkFolder,
} from './types';
export { RATING_UNKNOWN } from './types';

export {
  ParserError,
  NotFoundError,
  SourceAuthRequiredError,
  SourceTokenExpiredError,
  SourceSessionStorageError,
  SourceLoginRequiresSessionError,
  SourceUnavailableError,
  SourceBlockedError,
  ParseError,
  UnknownSourceError,
  NotImplementedError,
} from './errors';

export type {
  Parser,
  ParserContext,
  Credentials,
  GroupleCredentials,
  LibSocialCredentials,
  Logger,
} from './core/parser';
export type { ListParams, FilterSelection } from './core/paging';
export { unappliedSearchFilters } from './core/filters/searchFilters';

export {
  SOURCE_ID,
  SOURCE_IDS,
  SOURCES,
  listSources,
  createRegistry,
  type SourceId,
  type SourceDescriptor,
  type ParsersRegistry,
  type PasswordAuthFamily,
  type SessionAuthFamily,
  type LinkedSession,
  type RegistryOptions,
} from './registry';

export { runSourceContract, SourceContractError } from './core/source-contract';

export {
  runWithSourceAccounts,
  currentSourceAccount,
  type SourceAccountScope,
  type SourceAccountSession,
  type LibSocialTokenState,
  type TokenStore,
} from './core/source-accounts';
export { parseLibSocialAuthValue } from './sources/libsocial/auth';
export {
  createInukoSessionJar,
  findInukoSessionDomain,
  parseInukoSessionValue,
} from './sources/inuko/auth';
export type { LibSocialLoginResult, LibSocialPendingLogin } from './sources/libsocial/login';
export { CookieJar } from 'tough-cookie';

export { decompress } from './core/http/decompress';
export { HttpClientImpl } from './core/http/client';
export type { Timeouts, HttpClient, HttpClientOptions } from './core/http/client';
