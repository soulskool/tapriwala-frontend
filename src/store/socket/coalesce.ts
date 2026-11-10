/**
 * Batches the cache invalidations a burst of socket events asks for.
 *
 * A cook marking four items ready sends four events in a second, and each one
 * used to make every open screen re-read the floor grid, the overview and the
 * ready list on the spot: about a dozen identical requests per device for one
 * ticket. Here the first invalidation still goes out on the next tick, so a
 * lone new order reaches the board as fast as before; anything that arrives
 * within `windowMs` of the last send waits for the window to close and goes
 * out once, however many times it was asked for.
 *
 * Keyed by the action itself: `invalidateTags(['LiveGrid'])` twice is one
 * entry, while two different sessions' tags stay two.
 */
export function createCoalescer(dispatch: (action: unknown) => unknown, windowMs: number) {
  const pending = new Map<string, unknown>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastFlushAt = Number.NEGATIVE_INFINITY;

  function flush(): void {
    timer = null;
    lastFlushAt = Date.now();
    const actions = [...pending.values()];
    pending.clear();
    for (const action of actions) dispatch(action);
  }

  return function later(action: { type: string; payload?: unknown }): void {
    pending.set(JSON.stringify(action), action);
    if (timer !== null) return;
    timer = setTimeout(flush, Math.max(0, lastFlushAt + windowMs - Date.now()));
  };
}
