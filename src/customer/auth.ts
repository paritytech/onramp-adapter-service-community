/**
 * Proof that a caller holds a customer key, and the short-lived token that carries it.
 *
 * The key never names the person: only its hash leaves this module, and the token binds that hash
 * to the caller it was minted for.
 */
import { stringToU8a, u8aConcat } from '@polkadot/util';
import { blake2AsHex, hmacSha256AsU8a, sr25519Verify } from '@polkadot/util-crypto';

import type { Subject } from '../auth.js';
import { customerUnauthorized } from '../contract/headless.js';
import { mintChallenge, verifyChallenge } from '../personhood/challenge.js';
import { mintToken, verifyToken, type TokenKey } from '../personhood/token.js';
import { deriveKey, type Secret } from '../secret.js';

/** The customer key signs this prefix, then the challenge bytes. */
export const SIGNED_PREFIX = 'onramp:customer-key:v1:';
const HASH_DOMAIN = 'onramp:meld-customer-key:';
/** The token claim that names the caller a token was minted for. */
const ALIAS_CLAIM = 'sa';

export interface CustomerAuthDeps {
  challengeKey: Uint8Array;
  tokenKey: TokenKey;
  challengeTtlMs: number;
  tokenTtlSeconds: number;
}

/** All fields are base64url. */
export interface CustomerProof {
  challenge: string;
  publicKey: string;
  signature: string;
}

const toWire = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const fromWire = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64url'));

/** `0x` + blake2b-256 of the domain, the product and the key: the only form of the key that is stored. */
export const customerKeyHash = (productId: string, publicKey: Uint8Array): string =>
  blake2AsHex(u8aConcat(stringToU8a(HASH_DOMAIN), stringToU8a(productId), publicKey), 256);

function signedBy(publicKey: Uint8Array, challenge: Uint8Array, signature: Uint8Array): boolean {
  try {
    return sr25519Verify(u8aConcat(stringToU8a(SIGNED_PREFIX), challenge), signature, publicKey);
  } catch {
    return false;
  }
}

export class CustomerAuth {
  constructor(
    private readonly deps: CustomerAuthDeps,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Two keys from one secret, under separate labels, so a challenge can never pass as a token. */
  static from(secret: Secret, cfg: { challenge_ttl_ms: number; token_ttl_s: number }): CustomerAuth {
    return new CustomerAuth({
      challengeKey: deriveKey(secret, 'onramp:customer-challenge'),
      tokenKey: { secret: deriveKey(secret, 'onramp:customer-jwt') },
      challengeTtlMs: cfg.challenge_ttl_ms,
      tokenTtlSeconds: cfg.token_ttl_s,
    });
  }

  /** Stateless, and valid only for the caller it was issued to. */
  challenge(subject: Subject): { challenge: string } {
    return { challenge: toWire(mintChallenge(this.keyFor(subject), { issuedAtMillis: this.clock() })) };
  }

  async redeem(subject: Subject, proof: CustomerProof): Promise<{ token: string; expiresAtMs: number }> {
    const challenge = fromWire(proof.challenge);
    const publicKey = fromWire(proof.publicKey);
    try {
      verifyChallenge(this.keyFor(subject), challenge, { now: this.clock(), ttlMillis: this.deps.challengeTtlMs });
    } catch {
      throw customerUnauthorized('customer challenge rejected.');
    }
    if (!signedBy(publicKey, challenge, fromWire(proof.signature))) {
      throw customerUnauthorized('customer key signature rejected.');
    }
    const { productId, alias } = subject;
    const token = await mintToken(this.deps.tokenKey, customerKeyHash(productId, publicKey), productId, this.deps.tokenTtlSeconds, {
      [ALIAS_CLAIM]: alias,
    });
    return { token, expiresAtMs: this.clock() + this.deps.tokenTtlSeconds * 1000 };
  }

  /** The customer key hash of a token minted for this caller. */
  async verify(subject: Subject, token: string): Promise<string> {
    const claims = await verifyToken(this.deps.tokenKey, token, [subject.productId]).catch(() => undefined);
    if (claims?.claims[ALIAS_CLAIM] !== subject.alias) throw customerUnauthorized('customer token rejected.');
    return claims.sub;
  }

  /** A challenge MAC key per caller: a challenge and its signature are useless to anyone else. */
  private keyFor(subject: Subject): Uint8Array {
    return hmacSha256AsU8a(this.deps.challengeKey, stringToU8a(JSON.stringify([subject.productId, subject.alias])));
  }
}
