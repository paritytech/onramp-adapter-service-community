import { stringToU8a, u8aConcat } from '@polkadot/util';
import { sr25519PairFromSeed, sr25519Sign } from '@polkadot/util-crypto';
import { describe, expect, it } from 'vitest';

import type { Subject } from '../../src/auth.js';
import { CustomerAuth, SIGNED_PREFIX, customerKeyHash, type CustomerProof } from '../../src/customer/auth.js';
import { mintToken } from '../../src/personhood/token.js';

const TOKEN_KEY = { secret: new Uint8Array(32).fill(5) };
const DEPS = { challengeKey: new Uint8Array(32).fill(4), tokenKey: TOKEN_KEY, challengeTtlMs: 60_000, tokenTtlSeconds: 900 };
const NOW = 1_800_000_000_000;

const ALICE: Subject = { productId: 'app.dot', alias: '0xa11ce', proven: true };
const BOB: Subject = { ...ALICE, alias: '0xb0b' };
const KEY = sr25519PairFromSeed(new Uint8Array(32).fill(7));
const OTHER_KEY = sr25519PairFromSeed(new Uint8Array(32).fill(8));

const wire = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const unwire = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'));
const sign = (challenge: string, pair = KEY) => wire(sr25519Sign(u8aConcat(stringToU8a(SIGNED_PREFIX), unwire(challenge)), pair));

/** A valid proof for `subject`, with any field replaced. */
const proofFor = (auth: CustomerAuth, subject: Subject, over: Partial<CustomerProof> = {}): CustomerProof => {
  const { challenge } = auth.challenge(subject);
  return { challenge, publicKey: wire(KEY.publicKey), signature: sign(challenge), ...over };
};

const refused = { status: 401, failure: { value: { code: 'CUSTOMER_UNAUTHORIZED' } } };

describe('CustomerAuth', () => {
  it('gives the caller who signed a token that names only the key hash', async () => {
    const auth = new CustomerAuth(DEPS, () => NOW);
    const { token, expiresAtMs } = await auth.redeem(ALICE, proofFor(auth, ALICE));

    const hash = await auth.verify(ALICE, token);
    expect(hash).toBe(customerKeyHash('app.dot', KEY.publicKey));
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(hash).not.toBe(customerKeyHash('other.dot', KEY.publicKey));
    expect(expiresAtMs).toBe(NOW + 900_000);
  });

  it('refuses a challenge and signature another caller obtained', async () => {
    const auth = new CustomerAuth(DEPS, () => NOW);
    await expect(auth.redeem(BOB, proofFor(auth, ALICE))).rejects.toMatchObject(refused);
  });

  it('refuses a challenge past its time limit', async () => {
    let now = NOW;
    const auth = new CustomerAuth(DEPS, () => now);
    const proof = proofFor(auth, ALICE);
    now += 60_001;
    await expect(auth.redeem(ALICE, proof)).rejects.toMatchObject(refused);
  });

  it.each([
    ['of another key', (challenge: string) => sign(challenge, OTHER_KEY)],
    ['over the bare challenge', (challenge: string) => wire(sr25519Sign(unwire(challenge), KEY))],
    ['that is not a signature', () => wire(new Uint8Array(64))],
  ])('refuses a signature %s', async (_case, signature) => {
    const auth = new CustomerAuth(DEPS, () => NOW);
    const { challenge } = auth.challenge(ALICE);
    await expect(auth.redeem(ALICE, proofFor(auth, ALICE, { challenge, signature: signature(challenge) }))).rejects.toMatchObject(refused);
  });

  it.each([
    ['another product', { ...ALICE, productId: 'other.dot' }, undefined],
    ['another caller', BOB, undefined],
    ['no caller, such as a personhood grant under the same key', ALICE, mintToken(TOKEN_KEY, ALICE.alias, 'app.dot', 900)],
    ['no valid signature', ALICE, Promise.resolve('not-a-token')],
  ])('refuses a token for %s', async (_case, presenter, forged) => {
    const auth = new CustomerAuth(DEPS, () => NOW);
    const token = (await forged) ?? (await auth.redeem(ALICE, proofFor(auth, ALICE))).token;
    await expect(auth.verify(presenter, token)).rejects.toMatchObject(refused);
  });
});
