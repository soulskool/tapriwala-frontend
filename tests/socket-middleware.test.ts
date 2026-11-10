import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SOCKET_EVENTS } from '@/lib/constants';
import type { KdsTicket, KitchenQueueResponse, MenuCategory } from '@/lib/types';

/**
 * The realtime wiring, exercised through the real store.
 *
 * This is an integration test on purpose: it builds the actual store with the
 * actual RTK Query caches and the actual middleware, fakes only the socket
 * itself, and then asserts that a server event reaches the cache. Unit-testing
 * the middleware in isolation would prove nothing — the whole value of this
 * file is that the event name, the middleware handler and the query cache all
 * line up.
 *
 * It touches no component, so a redesign cannot break it.
 */

/** A stand-in for the socket.io client: records handlers, lets tests fire them. */
class FakeSocket {
  handlers = new Map<string, ((payload?: unknown) => void)[]>();
  disconnected = false;
  connected = true;
  /** False once the server has refused it: Socket.IO stops retrying then. */
  active = true;
  connectCalls = 0;

  on(event: string, handler: (payload?: unknown) => void): this {
    const existing = this.handlers.get(event) ?? [];
    existing.push(handler);
    this.handlers.set(event, existing);
    return this;
  }

  emit(): this {
    return this;
  }

  disconnect(): this {
    this.disconnected = true;
    return this;
  }

  connect(): this {
    this.connectCalls += 1;
    return this;
  }

  /** Simulate the server pushing an event down. */
  fire(event: string, payload?: unknown): void {
    for (const handler of this.handlers.get(event) ?? []) handler(payload);
  }
}

let fakeSocket: FakeSocket;
const ioOptions = vi.fn();

vi.mock('socket.io-client', () => ({
  io: (_url: string, options: unknown) => {
    ioOptions(options);
    fakeSocket = new FakeSocket();
    return fakeSocket;
  },
}));

const { makeStore } = await import('@/store');
const {
  NAV_GRACE_MS,
  RETRY_MIN_MS,
  WAKE_RESYNC_MS,
  socketConnectRequested,
  socketDisconnectRequested,
} = await import('@/store/socket/socket-middleware');
const { createCoalescer } = await import('@/store/socket/coalesce');
const { signedIn, signedOut } = await import('@/store/slices/auth-slice');
const { kitchenApi } = await import('@/store/api/kitchen-api');
const { customerApi } = await import('@/store/api/customer-api');

function ticket(over: Partial<KdsTicket> = {}): KdsTicket {
  return {
    roundId: 'r1',
    sessionId: 's1',
    tableId: 't1',
    tableCode: 'O3',
    zone: 'Lawn',
    kotId: '1006',
    roundNumber: 1,
    isAddOn: false,
    source: 'customer_qr',
    orderType: 'dining',
    placedByName: 'Cafe Admin',
    placedAt: '2026-09-03T09:57:35.139Z',
    elapsedMinutes: 0,
    status: 'pending',
    subtotal: 50,
    tax: 2.5,
    total: 52.5,
    items: [
      {
        itemId: 'i1',
        productCode: '105',
        displayName: 'Plain Tea Cutting',
        quantity: 2,
        specialInstructions: '',
        kitchenStation: 'Beverage',
        status: 'pending',
        unavailable: false,
        unitPrice: 25,
        lineTotal: 50,
      },
    ],
    ...over,
  };
}

/** Hides or shows the page, as a tablet does when its screen sleeps. */
function setVisibility(state: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

const queue = (): KitchenQueueResponse => ({
  tickets: [ticket()],
  count: 1,
  generatedAt: '2026-09-03T09:57:35.139Z',
});

describe('socket connection', () => {
  beforeEach(() => {
    ioOptions.mockClear();
  });

  it('carries the httpOnly cookie into the handshake', () => {
    // Without withCredentials a staff socket connects anonymously and the
    // server refuses it. This has broken before.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));

    expect(ioOptions).toHaveBeenCalledWith(expect.objectContaining({ withCredentials: true }));
  });

  it('never pins the transport to websocket', () => {
    // The cookie only rides along with the *polling* handshake, so forcing
    // `transports: ['websocket']` silently authenticates every staff member as
    // anonymous. Guard the absence of that option.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));

    const options = ioOptions.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options.transports).toBeUndefined();
  });

  it('identifies a guest by table code and a staff member by neither', () => {
    const store = makeStore();

    store.dispatch(socketConnectRequested({ mode: 'customer', tableCode: 'L5' }));
    expect(ioOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ auth: { tableCode: 'L5' } }),
    );

    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    expect(ioOptions).toHaveBeenLastCalledWith(expect.objectContaining({ auth: {} }));
  });

  it('keeps retrying with a backoff so twenty devices do not hammer a dead server', () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));

    const options = ioOptions.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options.reconnection).toBe(true);
    expect(options.reconnectionDelayMax).toBeGreaterThan(options.reconnectionDelay as number);
  });

  it('drops the previous socket when reconnecting with new credentials', () => {
    // Otherwise a device that switches from guest to staff stays in the old
    // table room and keeps receiving another table's traffic.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'customer', tableCode: 'L5' }));
    const first = fakeSocket;

    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    expect(first.disconnected).toBe(true);
  });

  it('tracks connection state for the Live badge', () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    expect(store.getState().ui.connection).toBe('connecting');

    fakeSocket.fire('connect');
    expect(store.getState().ui.connection).toBe('online');

    fakeSocket.fire('disconnect');
    expect(store.getState().ui.connection).toBe('offline');

    fakeSocket.fire('connect');
    store.dispatch(signedOut());
    expect(store.getState().ui.connection).toBe('offline');
  });
});

describe('the connection repairs itself', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ioOptions.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dials again when the server hangs up on purpose', () => {
    // Socket.IO re-dials a dropped network itself, but not this. The screen
    // used to sit frozen until someone refreshed it.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    fakeSocket.fire('connect');

    fakeSocket.connected = false;
    fakeSocket.fire('disconnect', 'io server disconnect');
    expect(fakeSocket.connectCalls).toBe(0);

    vi.advanceTimersByTime(RETRY_MIN_MS);
    expect(fakeSocket.connectCalls).toBe(1);
  });

  it('leaves an ordinary network drop to Socket.IO', () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    fakeSocket.fire('connect');

    fakeSocket.connected = false;
    fakeSocket.fire('disconnect', 'transport close');
    vi.advanceTimersByTime(60_000);
    expect(fakeSocket.connectCalls).toBe(0);
  });

  it('re-checks the login and dials again when the server refuses a staff socket', () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));

    fakeSocket.connected = false;
    fakeSocket.active = false;
    fakeSocket.fire('connect_error');
    vi.advanceTimersByTime(RETRY_MIN_MS);
    expect(fakeSocket.connectCalls).toBe(1);
  });

  it('does not keep dialling a guest whose table the server refused', () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'customer', tableCode: 'L5' }));

    fakeSocket.connected = false;
    fakeSocket.active = false;
    fakeSocket.fire('connect_error');
    vi.advanceTimersByTime(60_000);
    expect(fakeSocket.connectCalls).toBe(0);
  });

  it('dials at once when the tablet wakes with its socket down', () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    fakeSocket.fire('connect');
    fakeSocket.connected = false;

    setVisibility('hidden');
    setVisibility('visible');
    expect(fakeSocket.connectCalls).toBe(1);

    store.dispatch(signedOut());
  });

  it('re-reads the board after a long sleep, even if the socket looks up', async () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    fakeSocket.fire('connect');
    await store.dispatch(kitchenApi.util.upsertQueryData('queue', undefined, queue()));

    setVisibility('hidden');
    vi.advanceTimersByTime(WAKE_RESYNC_MS);
    setVisibility('visible');

    expect(kitchenApi.endpoints.queue.select(undefined)(store.getState()).data).toBeUndefined();
    store.dispatch(signedOut());
  });

  it('does not re-read after a glance away', async () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    fakeSocket.fire('connect');
    await store.dispatch(kitchenApi.util.upsertQueryData('queue', undefined, queue()));

    setVisibility('hidden');
    vi.advanceTimersByTime(2_000);
    setVisibility('visible');

    expect(kitchenApi.endpoints.queue.select(undefined)(store.getState()).data).toBeDefined();
    store.dispatch(signedOut());
  });
});

describe('moving between staff screens', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ioOptions.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the same socket from one screen to the next', () => {
    // Admin → Kitchen unmounts one guard and mounts another. Nothing
    // broadcast in between may be lost to a reconnect.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    const first = fakeSocket;
    first.fire('connect');

    store.dispatch(socketDisconnectRequested());
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    vi.advanceTimersByTime(NAV_GRACE_MS * 2);

    expect(ioOptions).toHaveBeenCalledTimes(1);
    expect(first.disconnected).toBe(false);
    expect(store.getState().ui.connection).toBe('online');
  });

  it('closes the socket when no screen comes back for it', () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    fakeSocket.fire('connect');

    store.dispatch(socketDisconnectRequested());
    expect(fakeSocket.disconnected).toBe(false);

    vi.advanceTimersByTime(NAV_GRACE_MS);
    expect(fakeSocket.disconnected).toBe(true);
    expect(store.getState().ui.connection).toBe('offline');
  });

  it('never hands a kept socket to the next person who signs in', () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    const previous = fakeSocket;
    store.dispatch(socketDisconnectRequested());

    store.dispatch(signedIn({ id: 'u2', name: 'Cook', role: 'kitchen' }));
    expect(previous.disconnected).toBe(true);

    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    expect(ioOptions).toHaveBeenCalledTimes(2);
  });

  it('closes at once on sign-out, with no grace', () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));

    store.dispatch(signedOut());
    expect(fakeSocket.disconnected).toBe(true);
  });
});

describe('a burst of events', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reaches the cache on the next tick when it is a lone event', async () => {
    // A new order must still land on the board at once.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    await store.dispatch(kitchenApi.util.upsertQueryData('queue', undefined, queue()));

    fakeSocket.fire(SOCKET_EVENTS.ROUND_NEW, { sessionId: 's1', tableId: 't1', tableCode: 'O3' });
    vi.advanceTimersByTime(0);

    expect(kitchenApi.endpoints.queue.select(undefined)(store.getState()).data).toBeUndefined();
  });
});

describe('createCoalescer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const grid = { type: 'tableApi/invalidateTags', payload: ['LiveGrid'] };
  const ready = { type: 'kitchenApi/invalidateTags', payload: ['Ready'] };

  it('sends the first request on the next tick', () => {
    const dispatch = vi.fn();
    const later = createCoalescer(dispatch, 400);

    later(grid);
    expect(dispatch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('turns four item ticks into one re-read per list', () => {
    // A cook marking four items ready: before, four re-reads of the grid on
    // every device. Now the first goes at once and the rest share one.
    const dispatch = vi.fn();
    const later = createCoalescer(dispatch, 400);

    later(grid);
    later(ready);
    vi.advanceTimersByTime(0);
    expect(dispatch).toHaveBeenCalledTimes(2);

    for (let tick = 0; tick < 3; tick += 1) {
      vi.advanceTimersByTime(50);
      later(grid);
      later(ready);
    }
    expect(dispatch).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(400);
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(dispatch).toHaveBeenLastCalledWith(ready);
  });

  it('keeps different sessions apart', () => {
    const dispatch = vi.fn();
    const later = createCoalescer(dispatch, 400);

    later({ type: 'sessionApi/invalidateTags', payload: [{ type: 'Session', id: 'a' }] });
    later({ type: 'sessionApi/invalidateTags', payload: [{ type: 'Session', id: 'b' }] });
    vi.advanceTimersByTime(0);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});

describe('reconnect re-reads the truth', () => {
  it('does NOT resync on the very first connect', async () => {
    // The screen's own queries are already loading at mount; resyncing here
    // would double every request the app makes on open.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    await store.dispatch(kitchenApi.util.upsertQueryData('queue', undefined, queue()));

    fakeSocket.fire('connect');

    const cached = kitchenApi.endpoints.queue.select(undefined)(store.getState()).data;
    // Untouched: no invalidation was issued, so the seeded cache still stands.
    expect(cached?.tickets[0].items[0].status).toBe('pending');
  });

  it('throws the stale queue away after a drop and reconnect', async () => {
    // Rule 7: a client that reconnects re-fetches. Socket.IO's own recovery
    // window is two minutes and a server restart loses even that, so anything
    // broadcast while this device was away is simply gone. What must never
    // happen is the board sitting there green and live, showing old food.
    //
    // With no component subscribed, invalidation evicts the entry outright;
    // on a real screen the same invalidation triggers the refetch. Either way
    // the stale data stops being served, which is the property under test.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    await store.dispatch(kitchenApi.util.upsertQueryData('queue', undefined, queue()));

    fakeSocket.fire('connect');
    expect(
      kitchenApi.endpoints.queue.select(undefined)(store.getState()).data,
      'first connect must not discard anything',
    ).toBeDefined();

    // The Wi-Fi drops and comes back.
    fakeSocket.fire('disconnect');
    fakeSocket.fire('connect');

    expect(kitchenApi.endpoints.queue.select(undefined)(store.getState()).data).toBeUndefined();
  });

  it('resyncs the guest views too, but only for the table this phone is on', async () => {
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'customer', tableCode: 'L5' }));
    await store.dispatch(customerApi.util.upsertQueryData('menu', 'L5', []));

    fakeSocket.fire('connect');
    fakeSocket.fire('disconnect');
    fakeSocket.fire('connect');

    expect(customerApi.endpoints.menu.select('L5')(store.getState()).data).toBeUndefined();
  });
});

describe('socket events reach the cache', () => {
  it('subscribes only to event names that exist in the shared contract', () => {
    // A typo'd string literal here is invisible: the handler simply never
    // fires, and the board silently stops updating.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));

    // 'connect', 'disconnect' and 'connect_error' are socket.io's own
    // transport events, not part of our domain contract.
    const known = new Set<string>([
      ...Object.values(SOCKET_EVENTS),
      'connect',
      'disconnect',
      'connect_error',
    ]);
    for (const event of fakeSocket.handlers.keys()) {
      expect(known, `middleware listens for unknown event "${event}"`).toContain(event);
    }
  });

  it('patches an item status into the queue in place, without refetching', async () => {
    // This is the highest-frequency event in the system. Re-fetching the whole
    // board on every tap is what this patch exists to avoid.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    await store.dispatch(kitchenApi.util.upsertQueryData('queue', undefined, queue()));

    fakeSocket.fire(SOCKET_EVENTS.ROUND_ITEM_STATUS, {
      sessionId: 's1',
      tableId: 't1',
      tableCode: 'O3',
      roundId: 'r1',
      itemId: 'i1',
      status: 'ready',
    });

    const cached = kitchenApi.endpoints.queue.select(undefined)(store.getState()).data;
    expect(cached?.tickets[0].items[0].status).toBe('ready');
  });

  it('ignores an item-status event for a ticket it does not hold', async () => {
    // A stale roundId must not throw and must not corrupt the board.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));
    await store.dispatch(kitchenApi.util.upsertQueryData('queue', undefined, queue()));

    fakeSocket.fire(SOCKET_EVENTS.ROUND_ITEM_STATUS, {
      sessionId: 's1',
      tableId: 't1',
      tableCode: 'O3',
      roundId: 'does-not-exist',
      itemId: 'nope',
      status: 'ready',
    });

    const cached = kitchenApi.endpoints.queue.select(undefined)(store.getState()).data;
    expect(cached?.tickets[0].items[0].status).toBe('pending');
  });

  it("removes an 86'd item from the guest's menu rather than greying it out", async () => {
    const menu: MenuCategory[] = [
      {
        category: 'Our Special Tea',
        items: [
          {
            id: 'p1',
            productCode: '105',
            displayName: 'Plain Tea Cutting',
            description: '',
            price: 25,
            taxPercent: 5,
            imageUrl: '',
            kitchenStation: 'Beverage',
            isAvailable: true,
          },
          {
            id: 'p2',
            productCode: '128',
            displayName: 'Bun Maska Jam',
            description: '',
            price: 60,
            taxPercent: 5,
            imageUrl: '',
            kitchenStation: 'Kitchen',
            isAvailable: true,
          },
        ],
      },
    ];

    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'customer', tableCode: 'L5' }));
    await store.dispatch(customerApi.util.upsertQueryData('menu', 'L5', menu));

    fakeSocket.fire(SOCKET_EVENTS.PRODUCT_AVAILABILITY, {
      productCode: '105',
      displayName: 'Plain Tea Cutting',
      price: 25,
      isAvailable: false,
    });

    const cached = customerApi.endpoints.menu.select('L5')(store.getState()).data;
    const codes = cached?.[0].items.map((item) => item.productCode);
    expect(codes).toEqual(['128']);
  });

  it('survives an event with no payload instead of taking the app down', () => {
    // A malformed or empty broadcast must not throw inside the middleware —
    // an exception there kills every subsequent dispatch on the device.
    const store = makeStore();
    store.dispatch(socketConnectRequested({ mode: 'staff' }));

    expect(() => {
      fakeSocket.fire(SOCKET_EVENTS.ROUND_NEW, undefined);
      fakeSocket.fire(SOCKET_EVENTS.SESSION_OPENED, undefined);
      fakeSocket.fire(SOCKET_EVENTS.TABLE_STATUS, undefined);
    }).not.toThrow();
  });
});
