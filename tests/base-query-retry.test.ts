import type { BaseQueryApi } from '@reduxjs/toolkit/query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_QUERY_RETRIES,
  baseQuery,
  isTransientError,
  shouldRetry,
} from '@/store/api/base-query';

/**
 * The quiet retry in front of every API call.
 *
 * What matters is what it must NOT do as much as what it does: a write is
 * never sent twice (a lost reply can hide an order the server already took),
 * an answer from the server is never asked again, and the attempts stop. A
 * regression in any of those is a duplicate order or a café hammering its own
 * API, so each one is pinned here.
 */

const NETWORK = { status: 'FETCH_ERROR', error: 'TypeError: Failed to fetch' } as const;

describe('isTransientError', () => {
  it('treats no response, a timeout and nginx gateway errors as transient', () => {
    expect(isTransientError(NETWORK)).toBe(true);
    expect(isTransientError({ status: 'TIMEOUT_ERROR', error: 'timeout' })).toBe(true);
    for (const status of [502, 503, 504]) {
      expect(isTransientError({ status, data: null })).toBe(true);
    }
  });

  it('treats every answer from the API as final', () => {
    for (const status of [400, 401, 403, 404, 409, 422, 429, 500]) {
      expect(isTransientError({ status, data: null })).toBe(false);
    }
    expect(isTransientError(undefined)).toBe(false);
    expect(isTransientError({ status: 'PARSING_ERROR', data: '', error: '' })).toBe(false);
  });
});

describe('shouldRetry', () => {
  it('retries a read that failed on the network, up to the limit', () => {
    for (let attempt = 1; attempt <= MAX_QUERY_RETRIES; attempt += 1) {
      expect(shouldRetry(NETWORK, 'query', attempt)).toBe(true);
    }
    expect(shouldRetry(NETWORK, 'query', MAX_QUERY_RETRIES + 1)).toBe(false);
  });

  it('never retries a write', () => {
    expect(shouldRetry(NETWORK, 'mutation', 1)).toBe(false);
  });

  it('does not retry while the device says it is offline', () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(shouldRetry(NETWORK, 'query', 1)).toBe(false);
    onLine.mockRestore();
  });
});

describe('baseQuery', () => {
  const fetchMock = vi.fn<typeof fetch>();

  function api(type: BaseQueryApi['type']): BaseQueryApi {
    return {
      signal: new AbortController().signal,
      abort: () => undefined,
      dispatch: vi.fn(),
      getState: () => ({}),
      extra: undefined,
      endpoint: 'test',
      type,
    };
  }

  function ok(): Response {
    return new Response(JSON.stringify({ success: true, data: { ok: true } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function status(code: number): Response {
    return new Response(JSON.stringify({ success: false, error: { code: 'X', message: 'no' } }), {
      status: code,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('rides out a blip: a read that fails once succeeds on the retry', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Load failed')).mockResolvedValueOnce(ok());

    const pending = baseQuery('/kitchen/queue', api('query'), {});
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.error).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after the limit and reports the network error', async () => {
    fetchMock.mockRejectedValue(new TypeError('Load failed'));

    const pending = baseQuery('/kitchen/queue', api('query'), {});
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.error).toMatchObject({ status: 'FETCH_ERROR' });
    expect(fetchMock).toHaveBeenCalledTimes(1 + MAX_QUERY_RETRIES);
  });

  it('sends a write exactly once, even when it fails on the network', async () => {
    fetchMock.mockRejectedValue(new TypeError('Load failed'));

    const pending = baseQuery(
      { url: '/orders', method: 'POST', body: { items: [] } },
      api('mutation'),
      {},
    );
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.error).toMatchObject({ status: 'FETCH_ERROR' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404, 429, 500])('does not ask again after a %i', async (code) => {
    fetchMock.mockResolvedValue(status(code));

    const pending = baseQuery('/kitchen/queue', api('query'), {});
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.error).toMatchObject({ status: code });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries while nginx answers 502 for a restarting API', async () => {
    fetchMock.mockResolvedValueOnce(status(502)).mockResolvedValueOnce(ok());

    const pending = baseQuery('/kitchen/queue', api('query'), {});
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.error).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
