import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RECOVER_DELAYS_MS, useAutoRecover } from '@/hooks/use-auto-recover';

/**
 * The slow, self-starting re-read behind the "Reconnecting…" line.
 *
 * Pinned because both ways it can go wrong are bad on a shift: never firing
 * leaves a stale board up until someone notices, and firing too often (or on
 * an answer like a 403) turns every device into a poller.
 */

const NETWORK = { status: 'FETCH_ERROR', error: 'TypeError: Failed to fetch' };

describe('useAutoRecover', () => {
  let visibility: DocumentVisibilityState = 'visible';

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('re-reads after the first delay when the read failed on the network', () => {
    const refetch = vi.fn();
    renderHook(() => useAutoRecover({ error: NETWORK, isFetching: false, refetch }));

    vi.advanceTimersByTime(RECOVER_DELAYS_MS[0] - 1);
    expect(refetch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('backs off between attempts and never goes faster than the last delay', () => {
    const refetch = vi.fn();
    const { rerender } = renderHook(
      (props: { isFetching: boolean }) =>
        useAutoRecover({ error: NETWORK, isFetching: props.isFetching, refetch }),
      { initialProps: { isFetching: false } },
    );

    // Each attempt: fire, go in flight, fail again.
    for (const delay of [...RECOVER_DELAYS_MS, RECOVER_DELAYS_MS.at(-1)!]) {
      const before = refetch.mock.calls.length;
      vi.advanceTimersByTime(delay - 1);
      expect(refetch).toHaveBeenCalledTimes(before);
      vi.advanceTimersByTime(1);
      expect(refetch).toHaveBeenCalledTimes(before + 1);
      rerender({ isFetching: true });
      rerender({ isFetching: false });
    }
  });

  it('does nothing for an answer from the server', () => {
    const refetch = vi.fn();
    renderHook(() =>
      useAutoRecover({ error: { status: 403, data: null }, isFetching: false, refetch }),
    );

    vi.advanceTimersByTime(RECOVER_DELAYS_MS.at(-1)! * 10);
    expect(refetch).not.toHaveBeenCalled();
  });

  it('does nothing while healthy or while a read is already in flight', () => {
    const refetch = vi.fn();
    renderHook(() => useAutoRecover({ error: undefined, isFetching: false, refetch }));
    renderHook(() => useAutoRecover({ error: NETWORK, isFetching: true, refetch }));

    vi.advanceTimersByTime(RECOVER_DELAYS_MS.at(-1)! * 10);
    expect(refetch).not.toHaveBeenCalled();
  });

  it('waits for a hidden tab to be shown, then re-reads at once', () => {
    visibility = 'hidden';
    const refetch = vi.fn();
    renderHook(() => useAutoRecover({ error: NETWORK, isFetching: false, refetch }));

    vi.advanceTimersByTime(RECOVER_DELAYS_MS.at(-1)! * 10);
    expect(refetch).not.toHaveBeenCalled();

    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('stops when the screen unmounts', () => {
    const refetch = vi.fn();
    const { unmount } = renderHook(() =>
      useAutoRecover({ error: NETWORK, isFetching: false, refetch }),
    );

    unmount();
    vi.advanceTimersByTime(RECOVER_DELAYS_MS.at(-1)! * 10);
    expect(refetch).not.toHaveBeenCalled();
  });
});
