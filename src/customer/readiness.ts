import { STEP_TYPE, type Checklist, type ChecklistStep } from '../meld/headless/checklist.js';
import type { CustomerProfile } from '../meld/headless/customers.js';

export type ProfileField = keyof CustomerProfile;

/** The one thing between the buyer and an order, for one quote option. */
export type Readiness =
  | { state: 'ready' }
  /** Show the documents; the buyer accepts them all. Collect `fields` on the same page. */
  | { state: 'terms'; documents: readonly { code: string; url: string | undefined }[]; fields: readonly ProfileField[] }
  /** Collect these fields and send them on the customer. */
  | { state: 'details'; fields: readonly ProfileField[] }
  /** Open the identity page. `provider-data`: the check is done, the page only adds data a provider misses. */
  | { state: 'kyc'; purpose: 'verification' | 'provider-data' }
  /** Nothing for the buyer to do. Read again later. */
  | { state: 'waiting' }
  /** Final for this customer. `reason` is Meld's; never store it. */
  | { state: 'rejected'; reason: string | undefined }
  /** A step this service cannot serve. Use another option. */
  | { state: 'unavailable' };

const UNAVAILABLE: Readiness = { state: 'unavailable' };

/**
 * Meld's checklist does not ask for the email, but a provider refuses the identity share and the
 * order of a customer with none.
 */
const EMAIL: readonly ProfileField[] = ['email'];

/** Meld's key of a missing customer detail, by the profile field that fills it. */
const FIELD_OF: Readonly<Record<string, ProfileField>> = {
  email: 'email',
  dateOfBirth: 'dateOfBirth',
  'name.firstName': 'firstName',
  'name.lastName': 'lastName',
};

/** Open steps of these types have a state below. Any other open step makes the option unavailable. */
const SERVED = new Set<string>([STEP_TYPE.agreement, STEP_TYPE.details, STEP_TYPE.kyc, STEP_TYPE.share, STEP_TYPE.questions, STEP_TYPE.review]);

/** The profile fields the steps miss, or nothing when one of them has no profile field. */
function fieldsOf(steps: readonly ChecklistStep[]): ProfileField[] | undefined {
  const keys = steps.flatMap((step) => step.missingFields.map((field) => field.key ?? ''));
  const fields = keys.flatMap((key) => FIELD_OF[key] ?? []);
  return fields.length === keys.length && fields.length > 0 ? [...new Set(fields)] : undefined;
}

/** Only the identity page can collect a `SUMSUB` field; any other source needs a form this service does not have. */
const needsForm = (step: ChecklistStep): boolean =>
  step.type === STEP_TYPE.questions && step.missingFields.some((field) => field.source !== 'SUMSUB');

/** The buyer can open the identity page now: to verify, or to give the fields a provider still misses. */
const needsIdentityPage = (step: ChecklistStep): boolean =>
  step.status === 'required' &&
  (step.type === STEP_TYPE.kyc || (step.type === STEP_TYPE.questions && step.missingFields.length > 0 && step.dependsOn.length === 0));

/** A customer with no email gives it before the identity check, with the terms when there are some. */
export function readinessOf(checklist: Checklist, hasEmail: boolean): Readiness {
  const readiness = stepOf(checklist);
  if (hasEmail) return readiness;
  switch (readiness.state) {
    case 'terms':
      return { ...readiness, fields: EMAIL };
    case 'details':
      return { state: 'details', fields: [...new Set([...EMAIL, ...readiness.fields])] };
    case 'kyc':
    case 'waiting':
    case 'ready':
      return { state: 'details', fields: EMAIL };
    default:
      return readiness;
  }
}

function stepOf(checklist: Checklist): Readiness {
  const open = checklist.steps.filter((step) => step.beforeOrder && step.status !== 'satisfied');
  if (open.length === 0) return checklist.eligible === false ? UNAVAILABLE : { state: 'ready' };

  const blocked = open.find((step) => step.status === 'blocked');
  if (blocked !== undefined) return blocked.type === STEP_TYPE.kyc ? { state: 'rejected', reason: blocked.reason } : UNAVAILABLE;
  if (open.some((step) => step.status === 'unknown' || !SERVED.has(step.type) || needsForm(step))) return UNAVAILABLE;

  const required = (type: string) => open.filter((step) => step.type === type && step.status === 'required');
  const terms = required(STEP_TYPE.agreement);
  if (terms.length > 0) return { state: 'terms', documents: terms.map(({ code, url }) => ({ code, url })), fields: [] };
  const details = required(STEP_TYPE.details);
  if (details.length > 0) {
    const fields = fieldsOf(details);
    return fields === undefined ? UNAVAILABLE : { state: 'details', fields };
  }
  const pages = open.filter(needsIdentityPage);
  if (pages.length === 0) return { state: 'waiting' };
  return { state: 'kyc', purpose: pages.some((step) => step.type === STEP_TYPE.kyc) ? 'verification' : 'provider-data' };
}
