/**
 * Standard error formats and the taxonomy of stable error codes.
 *
 * - control-api returns errors as `application/problem+json` (RFC 9457).
 * - The gateway returns errors in the inbound API format (OpenAI or Anthropic) so that SDKs
 *   keep working unchanged; the stable DiRouter code is in the `code` field.
 */
import { z } from 'zod';

/** Error type in the official OpenAI API. */
export const OpenAIErrorType = z.enum([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'rate_limit_error',
  'insufficient_quota',
  'server_error',
  'api_error',
]);
export type OpenAIErrorType = z.infer<typeof OpenAIErrorType>;

/** Error type in the official Anthropic API. */
export const AnthropicErrorType = z.enum([
  'invalid_request_error',
  'authentication_error',
  'billing_error',
  'permission_error',
  'not_found_error',
  'request_too_large',
  'rate_limit_error',
  'timeout_error',
  'api_error',
  'overloaded_error',
]);
export type AnthropicErrorType = z.infer<typeof AnthropicErrorType>;

interface ErrorCodeSpec {
  status: number;
  openai: OpenAIErrorType;
  anthropic: AnthropicErrorType;
  title: string;
}

/**
 * Stable error codes. These codes are part of the public contract: removing or changing their meaning is forbidden,
 * only additions are allowed.
 */
export const ERROR_CODES = {
  // Request
  invalid_request: {
    status: 400,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'Invalid request',
  },
  validation_failed: {
    status: 422,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'Validation failed',
  },
  request_too_large: {
    status: 413,
    openai: 'invalid_request_error',
    anthropic: 'request_too_large',
    title: 'Request too large',
  },
  context_length_exceeded: {
    status: 400,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'Context length exceeded',
  },
  // Authentication and authorization
  unauthenticated: {
    status: 401,
    openai: 'authentication_error',
    anthropic: 'authentication_error',
    title: 'Authentication required',
  },
  invalid_api_key: {
    status: 401,
    openai: 'authentication_error',
    anthropic: 'authentication_error',
    title: 'Invalid API key',
  },
  api_key_expired: {
    status: 401,
    openai: 'authentication_error',
    anthropic: 'authentication_error',
    title: 'API key expired',
  },
  invalid_credentials: {
    status: 401,
    openai: 'authentication_error',
    anthropic: 'authentication_error',
    title: 'Invalid email or password',
  },
  /** The account has TOTP enabled and the login did not include a valid code. */
  mfa_required: {
    status: 401,
    openai: 'authentication_error',
    anthropic: 'authentication_error',
    title: 'A second factor is required',
  },
  /**
   * The organization requires MFA for this member's role (card 14.1) and the account has no second
   * factor yet. Organization resources stay closed until the user enrolls under /auth/mfa.
   */
  mfa_enrollment_required: {
    status: 403,
    openai: 'permission_error',
    anthropic: 'permission_error',
    title: 'Multi-factor authentication must be set up before accessing this organization',
  },
  /** SSO is enforced for this account's organization (card 14.2); password login is disabled. */
  sso_required: {
    status: 401,
    openai: 'authentication_error',
    anthropic: 'authentication_error',
    title: 'Password login is disabled; use single sign-on',
  },
  /** A previously used refresh token: a sign of theft; the whole session family is invalidated. */
  refresh_token_reused: {
    status: 401,
    openai: 'authentication_error',
    anthropic: 'authentication_error',
    title: 'Refresh token reuse detected',
  },
  login_locked: {
    status: 429,
    openai: 'rate_limit_error',
    anthropic: 'rate_limit_error',
    title: 'Too many failed login attempts',
  },
  /**
   * A portal sign-up whose email address is not verified yet (card 23.4): no API keys and no
   * welcome credit until the link in the verification email is opened.
   */
  email_not_verified: {
    status: 403,
    openai: 'permission_error',
    anthropic: 'permission_error',
    title: 'Verify your email address first',
  },
  /** An email verification link that is unknown, already used or expired (card 23.4). */
  verification_link_invalid: {
    status: 400,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'The verification link is invalid or has expired',
  },
  /** An SMS code that is wrong, expired, already used or out of attempts (card 36.4). */
  otp_invalid: {
    status: 400,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'The code is wrong or has expired',
  },
  /** A missing or rejected captcha answer on sign-up or sign-in (card 36.4). */
  captcha_failed: {
    status: 400,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'The captcha was not solved',
  },
  /** The first-owner setup was sent without the deployment's setup token, or with a wrong one. */
  setup_token_invalid: {
    status: 403,
    openai: 'permission_error',
    anthropic: 'permission_error',
    title: 'The setup token is missing or wrong',
  },
  setup_completed: {
    status: 409,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'Setup has already been completed',
  },
  forbidden: {
    status: 403,
    openai: 'permission_error',
    anthropic: 'permission_error',
    title: 'Forbidden',
  },
  model_not_allowed: {
    status: 403,
    openai: 'permission_error',
    anthropic: 'permission_error',
    title: 'Model not allowed for this key',
  },
  // Resources
  not_found: {
    status: 404,
    openai: 'not_found_error',
    anthropic: 'not_found_error',
    title: 'Not found',
  },
  model_not_found: {
    status: 404,
    openai: 'not_found_error',
    anthropic: 'not_found_error',
    title: 'Model not found',
  },
  conflict: {
    status: 409,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'Conflict',
  },
  // Limits and budget
  rate_limited: {
    status: 429,
    openai: 'rate_limit_error',
    anthropic: 'rate_limit_error',
    title: 'Rate limit exceeded',
  },
  budget_exceeded: {
    status: 429,
    openai: 'insufficient_quota',
    anthropic: 'billing_error',
    title: 'Budget exceeded',
  },
  /** The organization blocked the end user named in the request (card 33.2). */
  end_user_blocked: {
    status: 403,
    openai: 'permission_error',
    anthropic: 'permission_error',
    title: 'End user is blocked',
  },
  /** Prepaid wallet cannot cover the request's reservation (card 19.1). */
  insufficient_credit: {
    status: 402,
    openai: 'insufficient_quota',
    anthropic: 'billing_error',
    title: 'Insufficient credit',
  },
  // upstream
  upstream_error: {
    status: 502,
    openai: 'api_error',
    anthropic: 'api_error',
    title: 'Upstream provider error',
  },
  upstream_timeout: {
    status: 504,
    openai: 'api_error',
    anthropic: 'timeout_error',
    title: 'Upstream provider timeout',
  },
  upstream_overloaded: {
    status: 529,
    openai: 'server_error',
    anthropic: 'overloaded_error',
    title: 'Upstream provider overloaded',
  },
  no_available_provider: {
    status: 503,
    openai: 'server_error',
    anthropic: 'overloaded_error',
    title: 'No available provider',
  },
  /** Every provider was removed by the request's provider preferences (card 32.1). */
  no_provider_matches_preferences: {
    status: 400,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'No provider matches the provider preferences',
  },
  /**
   * Every provider was removed by the data policy (card 32.5): region, country, zero data
   * retention or training use, set by the organization, project, key or the request.
   */
  no_provider_matches_data_policy: {
    status: 400,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'No provider satisfies the data policy',
  },
  /** The `:online` model suffix asks for web search and this gateway has none (card 31.5). */
  web_search_unavailable: {
    status: 400,
    openai: 'invalid_request_error',
    anthropic: 'invalid_request_error',
    title: 'Web search is not available',
  },
  // Internal
  service_unavailable: {
    status: 503,
    openai: 'server_error',
    anthropic: 'api_error',
    title: 'Service unavailable',
  },
  internal_error: {
    status: 500,
    openai: 'server_error',
    anthropic: 'api_error',
    title: 'Internal error',
  },
} as const satisfies Record<string, ErrorCodeSpec>;

export type ErrorCode = keyof typeof ERROR_CODES;
export const ErrorCode = z.enum(Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]]);

export const PROBLEM_TYPE_BASE = 'https://dirouter.dev/errors/' as const;

/** RFC 9457 Problem Details with DiRouter's extra fields. */
export const ProblemDetails = z.looseObject({
  type: z.string(),
  title: z.string(),
  status: z.int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
  code: ErrorCode,
  requestId: z.string().optional(),
  /** Field-by-field validation errors. */
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});
export type ProblemDetails = z.infer<typeof ProblemDetails>;

/** OpenAI-compatible error body. */
export const OpenAIErrorBody = z.looseObject({
  error: z.looseObject({
    message: z.string(),
    type: z.string(),
    param: z.string().nullable(),
    code: z.string().nullable(),
  }),
});
export type OpenAIErrorBody = z.infer<typeof OpenAIErrorBody>;

/** Anthropic-compatible error body. */
export const AnthropicErrorBody = z.looseObject({
  type: z.literal('error'),
  error: z.looseObject({
    type: z.string(),
    message: z.string(),
  }),
  request_id: z.string().optional(),
});
export type AnthropicErrorBody = z.infer<typeof AnthropicErrorBody>;
