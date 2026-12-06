import { afterEach, describe, expect, it, vi } from 'vitest';

import { MeldTransport } from '../../src/meld/transport.js';
import { Secret } from '../../src/secret.js';

const KEY = 'meld-test-key-not-a-real-credential';

const headersOf = async (call: Parameters<MeldTransport['send']>[2]): Promise<Record<string, string>> => {
  const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response('{}'));
  vi.stubGlobal('fetch', fetchMock);
  await new MeldTransport('https://api-sb.meld.io', new Secret(KEY), 1_000).send('GET', '/any', call);
  return fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
};

afterEach(() => vi.unstubAllGlobals());

describe('MeldTransport', () => {
  it('sends the version each call names', async () => {
    expect((await headersOf({ version: '2025-01-01' }))['Meld-Version']).toBe('2025-01-01');
    expect((await headersOf({ version: '2026-11-01' }))['Meld-Version']).toBe('2026-11-01');
  });

  it('sends the key unless the call is unauthenticated', async () => {
    expect((await headersOf({ version: 'v' })).authorization).toBe(`BASIC ${KEY}`);
    expect((await headersOf({ version: 'v', authed: false })).authorization).toBeUndefined();
  });
});
