'use client';

import { useEffect, useRef } from 'react';

import { isTransientError } from '@/store/api/base-query';

/**
 * Waits before each recovery attempt; the last value repeats.
 *
 * Slow on purpose. The base query has already retried quietly for a few
 * seconds, so by the time this runs the blip was longer than a blip. One read
 * every 30 seconds per screen is nothing to the API even with every device in
 * the café waiting on it.
 */
export const RECOVER_DELAYS_MS = [10_000, 20_000, 30_000] as const;

interface RecoverableQuery {
  error?: unknown;
  isFetching: boolean;
  refetch: () => unknown;
}

/**
 * Re-reads a live list by itself after it failed on the network.
 *
 * Without this, a read that lost its connection stayed failed until someone
 * pressed "Try again": the socket could reconnect in the meantime, or never
 * have dropped at all, and nothing asked again. Only network failures are
 * retried — a 403 or 404 is an answer, not a hiccup.
 *
 * A hidden tab does not poll. When it is shown again the attempt is made at
 * once, so a tablet that slept through an outage catches up when it wakes.
 */
export function useAutoRecover({ error, isFetching, refetch }: RecoverableQuery): void {
  const attempt = useRef(0);
  // Held in a ref so a new `refetch` identity on re-render does not restart
  // the countdown — the socket patches the board several times a minute.
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  }, [refetch]);

  // RTK keeps `error` while a re-read is in flight and clears it on success,
  // so this stays true across attempts and false once the list is back.
  const failed = isTransientError(error);

  useEffect(() => {
    if (isFetching) return;
    if (!failed) {
      attempt.current = 0;
      return;
    }

    const delay = RECOVER_DELAYS_MS[Math.min(attempt.current, RECOVER_DELAYS_MS.length - 1)];

    function run(): void {
      attempt.current += 1;
      void refetchRef.current();
    }

    function onVisible(): void {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', onVisible);
      run();
    }

    const timer = setTimeout(() => {
      if (document.visibilityState === 'visible') run();
      else document.addEventListener('visibilitychange', onVisible);
    }, delay);

    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [failed, isFetching]);
}
