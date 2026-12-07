import { describe, expect, it } from 'vitest';

import { readinessOf } from '../../src/customer/readiness.js';
import type { ChecklistStep, MissingField, StepStatus } from '../../src/meld/headless/checklist.js';

const step = (type: string, status: StepStatus, over: Partial<ChecklistStep> = {}): ChecklistStep => ({
  type,
  code: type,
  status,
  beforeOrder: true,
  dependsOn: [],
  action: undefined,
  url: undefined,
  reason: undefined,
  missingFields: [],
  ...over,
});

const missing = (source: string, ...keys: string[]): Pick<ChecklistStep, 'missingFields'> => ({
  missingFields: keys.map((key): MissingField => ({ key, label: key, source })),
});

const DONE = [step('ORDER_ROUTE', 'satisfied'), step('AGREEMENT', 'satisfied')];
const TERMS = step('AGREEMENT', 'required', { code: 'TERMS_OF_SERVICE', url: 'https://provider.test/terms' });
const TERMS_DOCUMENTS = [{ code: 'TERMS_OF_SERVICE', url: 'https://provider.test/terms' }];
const KYC = step('MELD_KYC', 'required');
const SHARE = step('PROVIDER_KYC_SHARE', 'required', { dependsOn: ['MELD_KYC'] });
const REVIEW = step('PROVIDER_REVIEW', 'pending');
const QUESTIONS = step('PROVIDER_EXTRA_FIELDS', 'required', missing('SUMSUB', 'residentialAddress'));

describe('readinessOf', () => {
  it.each<[string, ChecklistStep[], ReturnType<typeof readinessOf>, ('eligible' | 'untold')?]>([
    ['every step done', DONE, { state: 'ready' }, 'eligible'],
    ['every step done and Meld cannot tell', DONE, { state: 'ready' }, 'untold'],
    ['every step done but Meld says not eligible', DONE, { state: 'unavailable' }],
    ['an open step that runs inside the order', [...DONE, step('PROVIDER_PROCESS', 'required', { beforeOrder: false })], { state: 'ready' }, 'eligible'],
    ['terms before identity', [TERMS, KYC, SHARE], { state: 'terms', documents: TERMS_DOCUMENTS, fields: [] }],
    [
      'customer details the profile holds',
      [step('CUSTOMER_DETAILS', 'required', missing('INTEGRATOR', 'email', 'name.firstName', 'name.lastName')), KYC],
      { state: 'details', fields: ['email', 'firstName', 'lastName'] },
    ],
    ['customer details the profile does not hold', [step('CUSTOMER_DETAILS', 'required', missing('INTEGRATOR', 'email', 'address.city'))], { state: 'unavailable' }],
    ['customer details with no field named', [step('CUSTOMER_DETAILS', 'required')], { state: 'unavailable' }],
    ['identity to verify', [...DONE, KYC, SHARE], { state: 'kyc', purpose: 'verification' }],
    ['identity in review', [...DONE, step('MELD_KYC', 'pending'), SHARE], { state: 'waiting' }],
    ['identity rejected', [step('MELD_KYC', 'blocked', { reason: 'DOCUMENT_FORGED' }), TERMS], { state: 'rejected', reason: 'DOCUMENT_FORGED' }],
    ['a provider that turned the customer down', [...DONE, step('PROVIDER_REVIEW', 'blocked')], { state: 'unavailable' }],
    ['questions the identity page collects', [...DONE, QUESTIONS], { state: 'kyc', purpose: 'provider-data' }],
    ['identity to verify and questions', [...DONE, KYC, QUESTIONS], { state: 'kyc', purpose: 'verification' }],
    [
      'questions that wait on the share',
      [...DONE, step('MELD_KYC', 'pending'), SHARE, step('PROVIDER_EXTRA_FIELDS', 'required', { ...missing('SUMSUB', 'residentialAddress'), dependsOn: ['PROVIDER_KYC_SHARE'] })],
      { state: 'waiting' },
    ],
    ['questions with no field named', [...DONE, step('PROVIDER_EXTRA_FIELDS', 'required'), REVIEW], { state: 'waiting' }],
    ['questions that need a form', [...DONE, step('PROVIDER_EXTRA_FIELDS', 'required', missing('INTEGRATOR', 'occupation')), REVIEW], { state: 'unavailable' }],
    ['a step type this service does not know', [...DONE, step('VERIFICATION', 'required')], { state: 'unavailable' }],
    ['a status this service does not know', [...DONE, step('MELD_KYC', 'unknown')], { state: 'unavailable' }],
    ['no route for the order', [step('ORDER_ROUTE', 'required')], { state: 'unavailable' }],
  ])('%s', (_case, steps, expected, verdict) => {
    const eligible = verdict === undefined ? false : verdict === 'eligible' ? true : undefined;
    expect(readinessOf({ eligible, steps }, true)).toEqual(expected);
  });

  it.each<[string, ChecklistStep[], ReturnType<typeof readinessOf>]>([
    ['with the terms', [TERMS, KYC, SHARE], { state: 'terms', documents: TERMS_DOCUMENTS, fields: ['email'] }],
    ['with the other details', [step('CUSTOMER_DETAILS', 'required', missing('INTEGRATOR', 'name.firstName')), KYC], { state: 'details', fields: ['email', 'firstName'] }],
    ['before the identity check', [...DONE, KYC, SHARE], { state: 'details', fields: ['email'] }],
    ['before the order', DONE, { state: 'details', fields: ['email'] }],
    ['not from a customer the provider turned down', [...DONE, step('PROVIDER_REVIEW', 'blocked')], { state: 'unavailable' }],
  ])('asks a customer with no email for it %s', (_case, steps, expected) => {
    expect(readinessOf({ eligible: true, steps }, false)).toEqual(expected);
  });
});
