/**
 * Request ids.
 *
 * - **The request id is the gateway's own.** Every request gets a fresh `req_…` id that no client
 *   can choose. It is the key of everything that must happen exactly once per request: the usage
 *   event's `idempotencyKey` (the worker bills an id once), the wallet reservation, the request
 *   log row, job ids derived from it. A client that could pick it could repeat an id and have
 *   every later request dropped as a duplicate of the first, answered but never charged.
 * - **The client's `x-request-id` is a correlation id.** When it is well-formed it is echoed in
 *   the `x-request-id` response header, as before, and kept on the usage event and the request log
 *   (`clientRequestId`), so `GET /v1/requests/:id` still finds a request by it, within the
 *   caller's organization and project. It is never a key: two requests with the same client id
 *   are two requests, both charged.
 * - `x-dirouter-request-id` on every answer is the gateway's id, whatever the client sent.
 * - **Inner requests.** A request the gateway sends to itself in-process (the model call of a web
 *   search round) names its own id, derived from the outer request's, in a header sealed with a
 *   secret of this process. Nothing outside the process can produce that header.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export const REQUEST_ID_HEADER = 'x-request-id';
/** Always the gateway's own id of the request. */
export const SERVER_REQUEST_ID_HEADER = 'x-dirouter-request-id';

const CLIENT_REQUEST_ID = /^[\w.-]{1,128}$/;

/** The correlation id the client sent, when it is one the gateway accepts. */
export function clientRequestIdOf(headers: IncomingHttpHeaders): string | undefined {
  const incoming = headers[REQUEST_ID_HEADER];
  return typeof incoming === 'string' && CLIENT_REQUEST_ID.test(incoming) ? incoming : undefined;
}

/** The usage-event field for a request's correlation id; empty when the client sent none. */
export function clientRequestIdField(headers: IncomingHttpHeaders): {
  clientRequestId?: string;
} {
  const clientRequestId = clientRequestIdOf(headers);
  return clientRequestId ? { clientRequestId } : {};
}

/** Names the request id of an in-process inner request; sealed with a secret of this process. */
export const INNER_REQUEST_ID_HEADER = 'x-dirouter-inner-request-id';
const INNER_SEAL = randomBytes(24).toString('base64url');
const INNER_REQUEST_ID = /^[\w.:-]{1,160}$/;

/** The header value that gives an in-process inner request the id `id`. */
export const sealInnerRequestId = (id: string): string => `${INNER_SEAL}.${id}`;

/** The id an in-process inner request names for itself; undefined for anything from outside. */
export function innerRequestIdOf(headers: IncomingHttpHeaders): string | undefined {
  const value = headers[INNER_REQUEST_ID_HEADER];
  if (typeof value !== 'string' || value.length <= INNER_SEAL.length + 1) return undefined;
  const seal = Buffer.from(value.slice(0, INNER_SEAL.length));
  const expected = Buffer.from(INNER_SEAL);
  if (
    seal.length !== expected.length ||
    !timingSafeEqual(seal, expected) ||
    value[INNER_SEAL.length] !== '.'
  )
    return undefined;
  const id = value.slice(INNER_SEAL.length + 1);
  return INNER_REQUEST_ID.test(id) ? id : undefined;
}
