import { z } from 'zod';
import { BYLAWS_CHECK_SCOPES } from './bylaws-check.js';
import { publishedBylawsText } from './bylaws.js';
import { SIGN_IN_PROVIDERS } from './identity.js';
import { MEMBER_STATUSES } from './membership/member-status.js';
import { DEFAULT_COUNTRY, isCountryCode } from './membership/countries.js';
import {
  applicationFieldProblems,
  DEFAULT_PLACE_RULES,
  DEFAULT_REGISTRATION_FIELDS,
  LENIENT_PLACE_RULES,
  LENIENT_REGISTRATION_FIELDS,
  placeProblems,
  type FieldProblem,
  type PlaceRules,
  type RegistrationFormFields,
} from './membership/registration-fields.js';
import { MINIMUM_MEMBER_AGE, normalizePhone } from './membership/registration.js';
import { ROLES } from './roles.js';
import { MAX_TEST_VOTERS } from './testing.js';

/** Request bodies (design §12), shared by the API (validation) and the web app (forms, types). */

/** Every API error body (RFC 9457). */
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  /** Field-level validation problems; `path` is the dotted field path. */
  readonly errors?: readonly { readonly path: string; readonly message: string }[];
}

const reason = z.string().trim().min(1, 'a written reason is required').max(2000);
const hex32 = z.string().regex(/^[0-9a-f]{64}$/, 'expected 64 lowercase hex digits');
/** A SHA-256 hash as 64 lowercase hex digits. */
export const hex32Schema = hex32;
const uuidV7 = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'expected a UUIDv7');
const optionalText = (max: number) => z.string().trim().max(max).optional();

/**
 * Where a member lives and how to reach them: the same rules on the application and on later changes (design
 * §5.2). The country comes first, the United States when none is given. In the US the state, city and ZIP code are
 * needed unless the registration form's settings make them optional or leave them out; elsewhere the region (a state,
 * province or county), city and postcode are all optional. `state` is read for the US only and `region` everywhere
 * else. `placeProblems` applies the rules.
 */
const place = {
  country: z.string().refine(isCountryCode, 'choose your country').default(DEFAULT_COUNTRY),
  /** The two-letter code of a US state or territory. */
  state: z.string().max(100).optional(),
  region: optionalText(100),
  city: optionalText(100),
  postalCode: optionalText(16),
};
const phone = optionalText(32).refine(
  (v) => !v || normalizePhone(v) !== null,
  'enter a phone number with its area code, or with +country code outside the US',
);

const report = (ctx: z.RefinementCtx, problems: readonly FieldProblem[]) => {
  for (const { path, message } of problems) ctx.addIssue({ code: 'custom', path: [path], message });
};

const applicationObject = z.strictObject({
  /** The bylaws version the applicant agreed to; null when none is in force (`bylawsInForce`, design §5.2). */
  bylawsVersion: z.string().min(1).max(64).nullable(),
  /** Hash of the bylaws text the applicant was shown and agreed to; null with no version. */
  bylawsHash: hex32.nullable(),
  legalName: z.string().trim().min(1, 'enter your legal name').max(200),
  preferredName: optionalText(200),
  /** `YYYY-MM-DD`; checked against MINIMUM_MEMBER_AGE and kept on the application only (design §5.2). */
  dateOfBirth: optionalText(32),
  attestsAge: z.literal(true, { error: `confirm that you are at least ${MINIMUM_MEMBER_AGE}` }),
  /** The version of the registration form the applicant was shown; it must be the current one. */
  formVersion: z.number().int().min(0),
  /** Yes or No, and neither is refused: the answer decides the member's class (`memberClass`). */
  usVoteEligible: z.boolean({ error: 'answer Yes or No' }),
  /** Yes or No, and neither is refused (design §5.2). */
  agreesWithCoreIdeals: z.boolean({ error: 'answer Yes or No' }),
  ...place,
  phone,
  statement: optionalText(5000),
  interests: optionalText(1000),
  skills: optionalText(1000),
  volunteer: z.boolean().optional(),
  runForOffice: z.boolean().optional(),
  referral: optionalText(200),
  /**
   * The code of the member's referral link the applicant came by, if any (design §5.18), as the browser kept it. A code
   * that is no one's is ignored, never refused.
   */
  referralCode: z.string().max(32).optional(),
  /**
   * Opt-ins to party email; recorded with the time of consent. The Register page asks both at once with one box
   * (design §5.2).
   */
  newsletter: z.boolean().optional(),
  announcements: z.boolean().optional(),
});

/**
 * An application held to the registration form's field settings (design §5.2): what they require is needed, and
 * whatever is given must look right. The Register page checks with the settings it shows.
 */
export function applicationSchema(fields: RegistrationFormFields) {
  return applicationObject.superRefine((input, ctx) => report(ctx, applicationFieldProblems(input, fields, new Date())));
}

/** An application to the form as it starts out, with nothing changed. */
export const createApplicationSchema = applicationSchema(DEFAULT_REGISTRATION_FIELDS);
/**
 * `POST /v1/applications` as it arrives: nothing required beyond the fields always asked. The api then holds it to the
 * settings in force, read with the form's version.
 */
export const applicationRequestSchema = applicationSchema(LENIENT_REGISTRATION_FIELDS);
export type CreateApplicationInput = z.infer<typeof createApplicationSchema>;

export const decisionSchema = z.strictObject({
  decision: z.enum(['approve', 'reject']),
  reason,
});
export type DecisionInput = z.infer<typeof decisionSchema>;

/**
 * `POST /v1/admin/approvals/{id}/decision` (design §10.2). A Site Admin approving a request they made themselves also
 * sends `confirmOwnRequest: true`, having been shown the warning (`selfApprovalWarning`).
 */
export const approvalDecisionSchema = z.strictObject({
  decision: z.enum(['approve', 'reject']),
  reason,
  confirmOwnRequest: z.literal(true).optional(),
});
export type ApprovalDecisionInput = z.infer<typeof approvalDecisionSchema>;

export const photoDecisionSchema = z.strictObject({
  decision: z.enum(['accept', 'reject']),
  reason,
});
export type PhotoDecisionInput = z.infer<typeof photoDecisionSchema>;

export const memberStatusSchema = z.strictObject({
  to: z.enum(MEMBER_STATUSES),
  reason,
});
export type MemberStatusInput = z.infer<typeof memberStatusSchema>;

export const resignSchema = z.strictObject({ reason: optionalText(2000) });
export type ResignInput = z.infer<typeof resignSchema>;

/**
 * `POST /v1/me/details`: a member's own preferred name, where they live, phone and email opt-ins (design §5.2). The
 * legal name is not here: a Membership Admin corrects it.
 */
const memberDetailsObject = z.strictObject({
  preferredName: optionalText(200),
  ...place,
  phone,
  newsletter: z.boolean(),
  announcements: z.boolean(),
});
/** A member's own details held to the place rules in force (`detailsPlaceRules`). */
export function memberDetailsSchemaFor(rules: PlaceRules) {
  return memberDetailsObject.superRefine((input, ctx) => report(ctx, placeProblems(input, rules)));
}
export const memberDetailsSchema = memberDetailsSchemaFor(DEFAULT_PLACE_RULES);
/** The request as it arrives; the api then holds it to the rules in force. */
export const memberDetailsRequestSchema = memberDetailsSchemaFor(LENIENT_PLACE_RULES);
export type MemberDetailsInput = z.infer<typeof memberDetailsSchema>;

/**
 * `POST /v1/admin/members/{accountId}/details`: a Membership Admin corrects a member's names, state or contact
 * details, with a reason (design §5.2). Never the email opt-ins, which are the member's to give.
 */
const memberCorrectionObject = z.strictObject({
  legalName: z.string().trim().min(1, 'enter the legal name').max(200),
  preferredName: optionalText(200),
  ...place,
  phone,
  reason,
});
/** A correction held to the place rules in force (`detailsPlaceRules`). */
export function memberCorrectionSchemaFor(rules: PlaceRules) {
  return memberCorrectionObject.superRefine((input, ctx) => report(ctx, placeProblems(input, rules)));
}
export const memberCorrectionSchema = memberCorrectionSchemaFor(DEFAULT_PLACE_RULES);
/** The request as it arrives; the api then holds it to the rules in force. */
export const memberCorrectionRequestSchema = memberCorrectionSchemaFor(LENIENT_PLACE_RULES);
export type MemberCorrectionInput = z.infer<typeof memberCorrectionSchema>;


/** A second ID token proving control of the login method being linked. */
export const linkIdentitySchema = z.strictObject({ idToken: z.string().min(1).max(8192) });
export type LinkIdentityInput = z.infer<typeof linkIdentitySchema>;

const bylawsVersion = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, 'letters, digits, ".", "_" and "-" only');
/** A bylaws version name (`2026.1`). */
export const bylawsVersionSchema = bylawsVersion;

export const publishBylawsSchema = z.strictObject({
  version: bylawsVersion,
  title: z.string().trim().min(1).max(200),
  /** Blank (whitespace alone, published as `''`) means no bylaws are in force from then on (design §5.2). */
  text: z.string().max(500_000).transform(publishedBylawsText),
  /** The current version this draft started from; must still be current when publishing (design §5.2). */
  amends: bylawsVersion.nullable().optional(),
  changeNote: optionalText(2000),
  /** Publishing the text a certified election's passed amendments gave (design §6.6); it must match exactly. */
  adoptedIn: z.strictObject({ electionId: uuidV7 }).optional(),
});
export type PublishBylawsInput = z.infer<typeof publishBylawsSchema>;

/** Ask for the advisory bylaws check of a draft (design §5.2). */
export const requestBylawsCheckSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  text: z.string().min(1).max(500_000),
  /** The current version the draft started from; required for scope `changes`. */
  amends: bylawsVersion.nullable().optional(),
  scope: z.enum(BYLAWS_CHECK_SCOPES),
});
export type RequestBylawsCheckInput = z.infer<typeof requestBylawsCheckSchema>;

export const roleChangeSchema = z.strictObject({
  accountId: uuidV7,
  role: z.enum(ROLES),
  change: z.enum(['grant', 'revoke']),
  reason,
});
export type RoleChangeInput = z.infer<typeof roleChangeSchema>;

/** `POST /v1/testing/personas`: creates any missing admin persona, then adds `voters` voter personas (design §10.4). */
export const createPersonasSchema = z.strictObject({
  voters: z.number().int().min(0).max(MAX_TEST_VOTERS).default(0),
});
export type CreatePersonasInput = z.infer<typeof createPersonasSchema>;

/** `POST /v1/testing/personas/delete`: deletes these test voters at once, whatever elections hold them (design §10.4). */
export const deleteTestVotersSchema = z.strictObject({
  voters: z
    .array(uuidV7)
    .min(1, 'choose at least one test voter')
    .max(MAX_TEST_VOTERS)
    .refine((ids) => new Set(ids).size === ids.length, 'each test voter once'),
});
export type DeleteTestVotersInput = z.infer<typeof deleteTestVotersSchema>;

export const signInMethodsSchema = z
  .strictObject(Object.fromEntries(SIGN_IN_PROVIDERS.map((p) => [p, z.boolean().optional()])) as Record<
    (typeof SIGN_IN_PROVIDERS)[number],
    z.ZodOptional<z.ZodBoolean>
  >)
  .refine((v) => Object.keys(v).length > 0, 'change at least one sign-in method');
export type SignInMethodsInput = z.infer<typeof signInMethodsSchema>;
