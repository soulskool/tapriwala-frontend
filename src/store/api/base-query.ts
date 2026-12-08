import {
  fetchBaseQuery,
  retry,
  type BaseQueryApi,
  type BaseQueryFn,
  type FetchArgs,
  type FetchBaseQueryError,
} from '@reduxjs/toolkit/query';

import { API_BASE_URL } from '@/lib/api-config';
import type { ApiEnvelope, ApiErrorEnvelope, FieldError, Paginated } from '@/lib/types';

/**
 * The one place the four role apps talk to Express.
 *
 * Every API slice in this folder builds on this, so auth, error translation
 * and envelope unwrapping are written once rather than nine times.
 */

const rawBaseQuery = fetchBaseQuery({
  baseUrl: API_BASE_URL,
  /**
   * This *is* the auth mechanism.
   *
   * The staff session is an httpOnly cookie, so there is no `Authorization`
   * header to set and no token for this app to hold. `include` tells the
   * browser to attach that cookie; the backend must name this origin in
   * `CORS_ORIGINS`, because a wildcard is not permitted with credentials.
   *
   * Guest (QR) requests are simply unauthenticated — the token in their URL is
   * their identity, and the server pins them to one table.
   */
  credentials: 'include',
});

/**
 * Signalled when the API rejects our session.
 *
 * A plain DOM event rather than a slice import: `base-query` is imported by
 * every API slice, and having it import a slice that imports an API slice back
 * is the classic way to create a circular module graph that only fails in a
 * production build.
 */
export const AUTH_EXPIRED_EVENT = 'acd-cafe:auth-expired';

function announceAuthExpired(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
}

/**
 * Adds the one cross-cutting behaviour fetchBaseQuery does not give us: a 401
 * anywhere means the shift's session died, and every screen should return to
 * the PIN pad rather than quietly rendering empty lists.
 */
const authAwareBaseQuery: BaseQueryFn<string | FetchArgs, unknown, FetchBaseQueryError> = async (
  args,
  api,
  extraOptions,
) => {
  const result = await rawBaseQuery(args, api, extraOptions);

  // The guest flow has no session to expire, and its 401s ("invalid QR code")
  // mean a dead sticker, not a signed-out operator. Only staff calls sign out.
  const url = typeof args === 'string' ? args : args.url;
  if (result.error?.status === 401 && !url.startsWith('/public/')) {
    announceAuthExpired();
  }

  return result;
};

// ─── Quiet retries ───────────────────────────────────────────────────────────

/**
 * Extra attempts after a read fails on the network.
 *
 * RTK's backoff is jittered and doubling — roughly 0.5 s, 1 s, then 2 s — so
 * all of them fit in about four seconds, six at most: long enough to ride out a Wi-Fi blip
 * or Safari dropping an idle connection, short enough that a real outage still
 * shows up on screen. The jitter matters too: twenty devices that lost the
 * same Wi-Fi at the same moment do not all come back in the same millisecond.
 */
export const MAX_QUERY_RETRIES = 3;

/** nginx's answers while the API restarts behind it. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/**
 * True when the request probably never reached the API: no response at all,
 * or nginx standing in for a backend that is restarting.
 *
 * Everything else (401, 403, 404, 409, 422, 429, 500) is an answer, and asking
 * again would get the same answer — or, for a 429, make it worse.
 */
export function isTransientError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false;
  const { status } = error as FetchBaseQueryError;
  return (
    status === 'FETCH_ERROR' ||
    status === 'TIMEOUT_ERROR' ||
    (typeof status === 'number' && GATEWAY_STATUSES.has(status))
  );
}

/**
 * Whether a failed request is asked again, by itself, without anyone seeing.
 *
 * Reads only. A write that failed on the network may well have reached the
 * server and been applied — the reply is what got lost — so re-sending it is a
 * second order or a second payment. Writes surface their error and a person
 * decides. A device that knows it is offline is not retried either: the
 * `online` event and the socket's reconnect re-read everything when it is back.
 */
export function shouldRetry(
  error: unknown,
  requestType: BaseQueryApi['type'],
  attempt: number,
): boolean {
  if (requestType !== 'query') return false;
  if (attempt > MAX_QUERY_RETRIES) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  return isTransientError(error);
}

/**
 * What every API slice builds on: the auth-aware query, retried per
 * `shouldRetry`, which also owns the attempt limit (RTK takes `maxRetries` or
 * a condition, not both). A screen unmounting aborts the wait between
 * attempts, so a waiter who walks away from a page leaves nothing running.
 */
export const baseQuery = retry(authAwareBaseQuery, {
  retryCondition: (error, _args, { attempt, baseQueryApi }) =>
    shouldRetry(error, baseQueryApi.type, attempt),
});

// ─── Envelope helpers ────────────────────────────────────────────────────────

/**
 * Unwraps `{ success, data }` down to `data`.
 *
 * Used as `transformResponse: unwrap<Thing>` so no component ever writes
 * `response.data.data`.
 */
export function unwrap<T>(response: ApiEnvelope<T>): T {
  return response.data;
}

/** Unwraps a paginated list into `{ items, pagination }`. */
export function unwrapPaginated<T>(response: ApiEnvelope<T[]>): Paginated<T> {
  return {
    items: response.data,
    pagination: response.meta?.pagination ?? {
      page: 1,
      limit: response.data.length,
      total: response.data.length,
      totalPages: 1,
      hasNextPage: false,
      hasPrevPage: false,
    },
  };
}

// ─── Error helpers ───────────────────────────────────────────────────────────

function isErrorEnvelope(value: unknown): value is ApiErrorEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof (value as ApiErrorEnvelope).error?.message === 'string'
  );
}

/**
 * The sentence to show a human.
 *
 * The backend already writes messages meant for staff ("Close the open session
 * on this table before deactivating it"), so the job here is to surface them
 * rather than replace them with "Something went wrong".
 */
export function apiErrorMessage(error: unknown, fallback = 'Something went wrong'): string {
  if (!error || typeof error !== 'object') return fallback;

  const maybeFetchError = error as FetchBaseQueryError;

  if ('status' in maybeFetchError) {
    // The device is offline or the API is down — say which, because the fix
    // differs: one is the café's Wi-Fi, the other is the server.
    if (maybeFetchError.status === 'FETCH_ERROR') {
      return 'Cannot reach the server. Check the Wi-Fi and try again.';
    }
    if (maybeFetchError.status === 'TIMEOUT_ERROR') {
      return 'The server took too long to respond. Try again.';
    }
    if (isErrorEnvelope(maybeFetchError.data)) {
      return maybeFetchError.data.error.message;
    }
    if (maybeFetchError.status === 429) {
      return 'Too many attempts. Wait a moment and try again.';
    }
  }

  return fallback;
}

/**
 * Field-level validation errors, keyed by field name.
 *
 * `details` is always an array on the wire; the backend has a regression test
 * for exactly that, because an object here silently breaks form rendering.
 */
export function apiFieldErrors(error: unknown): Record<string, string> {
  if (!error || typeof error !== 'object' || !('data' in error)) return {};

  const data = (error as { data?: unknown }).data;
  if (!isErrorEnvelope(data) || !Array.isArray(data.error.details)) return {};

  return Object.fromEntries(
    data.error.details.map((detail: FieldError) => [detail.field, detail.message]),
  );
}

/**
 * The line over a list that failed to refresh but still has its last result.
 *
 * The list stays on screen — a kitchen mid-rush is better served by the board
 * from ten seconds ago than by a red box — and this says it may be behind.
 */
export function staleDataMessage(error: unknown): string {
  return isTransientError(error)
    ? 'Reconnecting… showing the last update.'
    : `${apiErrorMessage(error, 'Could not refresh')} Showing the last update.`;
}

/** True when the failure is a lost connection rather than a rejected request. */
export function isOfflineError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    (error as FetchBaseQueryError).status === 'FETCH_ERROR'
  );
}
