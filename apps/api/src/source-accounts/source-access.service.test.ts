import { describe, expect, it, vi } from 'vitest';
import { SOURCE_ACCOUNT_STATUS, SOURCE_AUTH_FAMILY } from '@tanuki/contracts';
import { CookieJar, SOURCE_ID } from '@tanuki/parsers';
import { encryptSecret } from '../common/secret-box';
import { VIEWER_KIND } from './models';
import { hasSourceAccount, SourceAccessService } from './source-access.service';
import { runAsViewer } from './viewer-context';

describe('Inuko account scope', () => {
  it('uses a legacy Inkstory session for bookmarks but reads PureManga as a guest', async () => {
    const USER_ID = 'reader';
    const KEY = Buffer.alloc(32, 1);
    const jar = new CookieJar();
    await jar.setCookie('__otaku_session=test-session; Path=/; Secure', 'https://inkstory.net');
    const row = {
      family: SOURCE_AUTH_FAMILY.INUKO,
      status: SOURCE_ACCOUNT_STATUS.ACTIVE,
      encryptedState: encryptSecret(
        KEY,
        JSON.stringify({ cookies: jar.serializeSync() }),
        `${USER_ID}:inkstory::state`,
      ),
    };
    const dependencies = [
      { withFallback: vi.fn().mockResolvedValue(row) },
      { assertSourceVisible: vi.fn().mockResolvedValue(undefined) },
      { SOURCE_SECRETS_KEY: KEY.toString('base64') },
    ] as unknown as ConstructorParameters<typeof SourceAccessService>;
    const access = new SourceAccessService(...dependencies);

    await runAsViewer({ kind: VIEWER_KIND.USER, userId: USER_ID }, async () => {
      expect(hasSourceAccount(await access.resolveScope(SOURCE_ID.PUREMANGA))).toBe(true);
      expect(
        hasSourceAccount(await access.resolveScope(SOURCE_ID.PUREMANGA, { forReading: true })),
      ).toBe(false);
      expect(
        hasSourceAccount(await access.resolveScope(SOURCE_ID.INKSTORY, { forReading: true })),
      ).toBe(true);
    });
  });
});
