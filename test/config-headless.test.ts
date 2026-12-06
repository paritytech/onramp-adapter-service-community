import { describe, expect, it } from 'vitest';

import { parseConfig } from '../src/config.js';
import { HEADLESS_MIN_API_VERSION } from '../src/config/headless.js';
import { headlessConfig, rawConfig } from './fixtures.js';

const withHeadless = (headless: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
  headlessConfig({ meld: { ...rawConfig().meld, headless }, ...rest });

describe('headless config', () => {
  it('is off by default and needs no customer block', () => {
    const cfg = parseConfig(rawConfig());
    expect(cfg.meld.headless).toEqual({ enabled: false, api_version: HEADLESS_MIN_API_VERSION, providers: [] });
    expect(cfg.customer).toBeUndefined();
  });

  it('fills the customer time limits', () => {
    expect(parseConfig(headlessConfig()).customer).toMatchObject({ challenge_ttl_ms: 60_000, token_ttl_s: 900 });
  });

  it('refuses to enable without a provider and a customer key, naming both', () => {
    const raw = withHeadless({ enabled: true }, { customer: undefined });
    expect(() => parseConfig(raw)).toThrow(/meld\.headless\.providers[\s\S]*\n\s+customer:/);
  });

  it.each(['2026-05-01', '2026-11', 'latest'])('refuses Meld version %s', (api_version) => {
    expect(() => parseConfig(withHeadless({ enabled: true, providers: ['BANXA'], api_version }))).toThrow(
      /meld\.headless\.api_version/,
    );
  });

  it('accepts a later Meld version', () => {
    const raw = withHeadless({ enabled: true, providers: ['BANXA'], api_version: '2027-01-15' });
    expect(parseConfig(raw).meld.headless.api_version).toBe('2027-01-15');
  });

  it('refuses a provider that is not a Meld code', () => {
    expect(() => parseConfig(withHeadless({ enabled: true, providers: ['banxa'] }))).toThrow(
      /meld\.headless\.providers\.0/,
    );
  });

  it.each([
    ['meld.headless', withHeadless({ enabled: true, providers: ['BANXA'], webhook: true })],
    ['customer', headlessConfig({ customer: { token_key: { mode: 'env', var: 'K' }, alias: 'x' } })],
  ])('refuses an unknown key in %s', (path, raw) => {
    expect(() => parseConfig(raw)).toThrow(new RegExp(path.replace('.', '\\.')));
  });

  it.each([
    ['challenge_ttl_ms', 999],
    ['challenge_ttl_ms', 300_001],
    ['token_ttl_s', 29],
    ['token_ttl_s', 3_601],
  ])('bounds customer.%s at %d', (field, value) => {
    const customer = { token_key: { mode: 'env', var: 'K' }, [field]: value };
    expect(() => parseConfig(headlessConfig({ customer }))).toThrow(new RegExp(`customer\\.${field}`));
  });

  it('refuses a customer key from the environment outside development', () => {
    const customer = { token_key: { mode: 'env', var: 'K' } };
    expect(parseConfig(headlessConfig({ customer })).customer?.token_key).toEqual(customer.token_key);
    const sandbox = headlessConfig({ environment: 'sandbox', auth: { mode: 'personhood' }, customer });
    expect(() => parseConfig(sandbox)).toThrow(/customer\.token_key must be mounted as a file/);
  });
});
