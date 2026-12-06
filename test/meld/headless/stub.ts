import { vi } from 'vitest';

import { MeldTransport, type MeldSend } from '../../../src/meld/transport.js';
import { Secret } from '../../../src/secret.js';

export const VERSION = '2026-11-01';

export const send = (): MeldSend =>
  new MeldTransport('https://api-sb.meld.io', new Secret('meld-test-key-not-a-real-credential'), 1_000).at(VERSION);

/** Stub `fetch` with one JSON answer, a string as raw text; `sent()` reads back the request it received. */
export const stubMeld = (status: number, body: unknown) => {
  const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return () => {
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    if (url === undefined || init === undefined) throw new Error('fetch was never called');
    return {
      method: init.method,
      url: new URL(String(url)),
      version: (init.headers as Record<string, string>)['Meld-Version'],
      idempotencyKey: (init.headers as Record<string, string>)['X-Idempotency-Key'],
      body: init.body === undefined ? undefined : (JSON.parse(init.body as string) as Record<string, unknown>),
    };
  };
};
