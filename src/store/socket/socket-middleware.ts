import { createAction, type Middleware } from '@reduxjs/toolkit';
import { io, type Socket } from 'socket.io-client';

import { SOCKET_URL } from '@/lib/api-config';
import { SOCKET_EVENTS } from '@/lib/constants';
import { adminApi } from '../api/admin-api';
import { authApi } from '../api/auth-api';
import { billingApi } from '../api/billing-api';
import { customerApi } from '../api/customer-api';
import { kitchenApi } from '../api/kitchen-api';
import { menuApi } from '../api/menu-api';
import { serviceRequestApi } from '../api/service-request-api';
import { sessionApi } from '../api/session-api';
import { tableApi } from '../api/table-api';
import { signedIn, signedOut } from '../slices/auth-slice';
import { connectionChanged } from '../slices/ui-slice';
import { createCoalescer } from './coalesce';

/**
 * The one place realtime is wired.
 *
 * Every socket event lands here and turns into a cache effect. Nothing else in
 * the app touches a socket, which means "why didn't the board update?" has
 * exactly one file to read.
 *
 * Two kinds of effect, chosen per event:
 *   • `updateQueryData` — a cheap, known patch (an item ticked to Ready).
 *     No network round-trip, so a busy kitchen does not re-fetch the whole
 *     board on every tap.
 *   • `invalidateTags`  — a structural change (a whole new round). Cheaper to
 *     re-read the truth than to reconstruct it from a payload.
 *
 * Invalidations from events are batched (`later`, see `coalesce.ts`): a burst
 * of item ticks makes each screen re-read once, not once per tap.
 *
 * Note the queries patched below are all keyed on `undefined`. The live
 * screens deliberately fetch unfiltered and filter client-side, so there is
 * exactly one cache entry per list to keep in step — a station filter baked
 * into the query key would silently strand every other cached variant.
 */

// ─── Actions the app dispatches at it ────────────────────────────────────────

/**
 * Open a connection.
 *
 * Staff pass `{ mode: 'staff' }` and nothing else — the session is an httpOnly
 * cookie, so there is no token for this app to hand over; `withCredentials`
 * below is what carries it into the handshake. Guests pass their table's QR
 * token, which is the whole of their identity.
 */
export const socketConnectRequested = createAction<
  { mode: 'staff' } | { mode: 'customer'; tableCode: string }
>('socket/connectRequested');

export const socketDisconnectRequested = createAction('socket/disconnectRequested');

// ─── Event payloads (mirrored from the backend's emitter) ────────────────────

interface RoundEventPayload {
  sessionId: string;
  tableId: string;
  tableCode: string;
}

interface ItemStatusPayload extends RoundEventPayload {
  roundId: string;
  itemId: string;
  status: string;
}

interface ProductAvailabilityPayload {
  productCode: string;
  displayName: string;
  price: number;
  isAvailable: boolean;
}

// ─── Timings ─────────────────────────────────────────────────────────────────

/** Invalidations arriving this close together go out as one. */
export const COALESCE_MS = 400;

/**
 * How long a staff socket outlives the screen that opened it.
 *
 * Admin, Kitchen, Billing, Waiter and Printer are separate layouts, each with
 * its own `AuthGuard`. Moving between them unmounts one and mounts the next a
 * moment later; without this grace the socket closed and a new one opened on
 * every move, and anything broadcast in the gap was lost.
 */
export const NAV_GRACE_MS = 3_000;

/** First wait before re-dialling a socket the server hung up or refused. */
export const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;

/**
 * Hidden at least this long, the screen re-reads its data on coming back.
 *
 * A tablet that slept may hold a socket that looks connected but is dead, and
 * Socket.IO only notices after its ping timeout (about 45 seconds). The re-read
 * puts the truth on screen at once instead.
 */
export const WAKE_RESYNC_MS = 30_000;

export const socketMiddleware: Middleware = (store) => {
  /**
   * `updateQueryData` returns a thunk, while `Middleware`'s dispatch is typed
   * for plain actions. Widened here rather than by importing `AppDispatch`,
   * which would put this file inside the store's own type graph — and the
   * store is built *from* this middleware, so that circle does not close.
   *
   * Only the acceptance is loosened: every expression handed to it below is
   * still fully type-checked where it is constructed.
   */
  const dispatch = store.dispatch as (action: unknown) => unknown;

  let socket: Socket | null = null;
  /** Remembered so customer-scoped caches can be invalidated by their key. */
  let tableCode: string | null = null;
  /** Who the open socket speaks for: `staff` or `customer:<table>`. */
  let credentialKey: string | null = null;
  let teardownTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = RETRY_MIN_MS;
  let hiddenAt: number | null = null;

  /**
   * Socket-driven invalidations go through here, not straight to `dispatch`.
   * In-place patches (`updateQueryData`) and the reconnect resync stay
   * immediate.
   */
  const later = createCoalescer(dispatch, COALESCE_MS);

  /** Re-reads every list a floor-wide change can touch. */
  function invalidateFloor(): void {
    // TableMaster and Zone too: a table added, moved or deleted, or a zone
    // renamed, in another admin's tab. Only screens that hold those queries
    // re-fetch, so the floor devices pay nothing for it.
    later(tableApi.util.invalidateTags(['LiveGrid', 'TableMaster', 'Zone']));
    later(adminApi.util.invalidateTags(['Overview']));
  }

  function invalidateSession(sessionId: string | undefined): void {
    if (!sessionId) return;
    later(sessionApi.util.invalidateTags([{ type: 'Session', id: sessionId }]));
    later(billingApi.util.invalidateTags([{ type: 'Bill', id: sessionId }]));
  }

  function invalidateCustomerViews(): void {
    if (!tableCode) return;
    later(customerApi.util.invalidateTags(['OrderStatus', 'Table']));
  }

  /**
   * Re-read everything after a dropped connection.
   *
   * Sockets notify; REST tells the truth. Any event broadcast while this device
   * was disconnected is simply gone — Socket.IO's `connectionStateRecovery`
   * replays a couple of minutes' worth and then gives up, and a server restart
   * loses it all. Past that window the board would sit there looking live and
   * green while showing a stale queue, which is the worst of both worlds.
   *
   * RTK Query's own `refetchOnReconnect` does not cover this: it fires on the
   * *browser's* online event, and a socket can drop (deploy, restart, proxy
   * timeout) while the browser never leaves the network at all.
   *
   * Every tag is invalidated rather than a chosen few. Only mounted queries
   * actually refetch, so a kitchen tablet re-reads the board and nothing else.
   */
  function resyncAfterReconnect(): void {
    dispatch(kitchenApi.util.invalidateTags(['Queue', 'Ready']));
    dispatch(sessionApi.util.invalidateTags(['Session', 'SessionList']));
    dispatch(billingApi.util.invalidateTags(['BillingQueue', 'Bill', 'Export']));
    dispatch(serviceRequestApi.util.invalidateTags(['Queue', 'RequestList']));
    dispatch(menuApi.util.invalidateTags(['Menu', 'Product']));
    dispatch(tableApi.util.invalidateTags(['LiveGrid']));
    dispatch(adminApi.util.invalidateTags(['Overview']));
    if (tableCode) {
      dispatch(customerApi.util.invalidateTags(['Table', 'Menu', 'OrderStatus']));
    }
  }

  /** Re-dials `instance` after a backoff, unless it has been replaced. */
  function retryLater(instance: Socket): void {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (socket === instance && !instance.connected) instance.connect();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
  }

  /**
   * The screen came back: tab shown again, tablet woke, Wi-Fi returned.
   *
   * A socket that is down is dialled at once rather than waiting out its
   * backoff, and its `connect` re-reads everything. One that still looks up
   * after a long absence may be dead without knowing it yet, so the screen
   * re-reads anyway.
   */
  function wake(awayMs: number): void {
    if (!socket) return;
    if (!socket.connected) socket.connect();
    else if (awayMs >= WAKE_RESYNC_MS) resyncAfterReconnect();
  }

  function onVisibilityChange(): void {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
    hiddenAt = null;
    wake(away);
  }

  function onOnline(): void {
    wake(0);
  }

  function listenForWake(on: boolean): void {
    if (typeof window === 'undefined') return;
    const method = on ? 'addEventListener' : 'removeEventListener';
    document[method]('visibilitychange', onVisibilityChange);
    window[method]('online', onOnline);
  }

  function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
    if (timer) clearTimeout(timer);
    return null;
  }

  /** Closes the socket now and forgets who it was for. */
  function teardown(): void {
    teardownTimer = clearTimer(teardownTimer);
    retryTimer = clearTimer(retryTimer);
    retryDelay = RETRY_MIN_MS;
    if (socket) listenForWake(false);
    socket?.disconnect();
    socket = null;
    tableCode = null;
    credentialKey = null;
    hiddenAt = null;
    dispatch(connectionChanged('offline'));
  }

  function attach(instance: Socket): void {
    /**
     * True once this socket has connected at least once.
     *
     * The first `connect` needs no resync — the screen's queries are already
     * loading from its own mount. Resyncing there would double every request
     * the app makes on open.
     */
    let hasConnectedBefore = false;

    instance.on('connect', () => {
      dispatch(connectionChanged('online'));
      retryDelay = RETRY_MIN_MS;
      if (hasConnectedBefore) resyncAfterReconnect();
      hasConnectedBefore = true;
    });

    instance.on('disconnect', (reason?: string) => {
      dispatch(connectionChanged('offline'));
      // Socket.IO re-dials a dropped network by itself, but not a server
      // that hung up on purpose. Left alone, the screen stopped updating
      // until someone refreshed it.
      if (reason === 'io server disconnect') retryLater(instance);
    });

    instance.on('connect_error', () => {
      dispatch(connectionChanged('offline'));
      // `active` false means the server refused the handshake rather than
      // being unreachable, and Socket.IO will not try again. For staff that
      // is almost always a login cookie that ran out: re-ask `/auth/me`, and
      // a 401 there sends the screen to the PIN pad (`AuthGuard`) instead of
      // leaving it frozen. If the login is fine it was a blip; dial again.
      if (!instance.active && credentialKey === 'staff') {
        dispatch(authApi.util.invalidateTags(['Me']));
        retryLater(instance);
      }
    });

    /**
     * A new round is structural — new ticket on the board, new tile colour,
     * new bill line. Re-read rather than trying to splice a ticket in.
     */
    instance.on(SOCKET_EVENTS.ROUND_NEW, (payload: RoundEventPayload) => {
      later(kitchenApi.util.invalidateTags(['Queue']));
      later(sessionApi.util.invalidateTags(['SessionList']));
      invalidateSession(payload?.sessionId);
      invalidateFloor();
      invalidateCustomerViews();
    });

    /**
     * An item ticking forward is the highest-frequency event in the system, so
     * it is patched in place instead of re-fetching the board.
     */
    instance.on(SOCKET_EVENTS.ROUND_ITEM_STATUS, (payload: ItemStatusPayload) => {
      dispatch(
        kitchenApi.util.updateQueryData('queue', undefined, (draft) => {
          const item = draft.tickets
            .find((ticket) => ticket.roundId === payload.roundId)
            ?.items.find((line) => line.itemId === payload.itemId);
          if (item) item.status = payload.status as typeof item.status;
        }),
      );
      later(sessionApi.util.invalidateTags([{ type: 'Session', id: payload.sessionId }]));
      later(kitchenApi.util.invalidateTags(['Ready']));
      invalidateFloor();
      invalidateCustomerViews();
    });

    /** A whole ticket moved — its status pill and the tile both change. */
    instance.on(SOCKET_EVENTS.ROUND_STATUS, (payload: RoundEventPayload) => {
      later(kitchenApi.util.invalidateTags(['Queue', 'Ready']));
      invalidateSession(payload?.sessionId);
      invalidateFloor();
      invalidateCustomerViews();
    });

    instance.on(
      SOCKET_EVENTS.SESSION_STATUS_CHANGE,
      (payload: RoundEventPayload & { transferredFrom?: string }) => {
        invalidateSession(payload?.sessionId);
        later(sessionApi.util.invalidateTags(['SessionList']));
        later(billingApi.util.invalidateTags(['BillingQueue']));
        // A transfer renames the tickets ("M1" is now "L1") without any item
        // changing, so the kitchen board has to re-read too.
        if (payload?.transferredFrom) later(kitchenApi.util.invalidateTags(['Queue', 'Ready']));
        invalidateFloor();
        invalidateCustomerViews();
      },
    );

    instance.on(SOCKET_EVENTS.SESSION_OPENED, () => {
      later(sessionApi.util.invalidateTags(['SessionList']));
      invalidateFloor();
      invalidateCustomerViews();
    });

    instance.on(SOCKET_EVENTS.SESSION_CLOSED, (payload: RoundEventPayload) => {
      invalidateSession(payload?.sessionId);
      later(sessionApi.util.invalidateTags(['SessionList']));
      later(billingApi.util.invalidateTags(['BillingQueue', 'Export']));
      later(kitchenApi.util.invalidateTags(['Queue', 'Ready']));
      invalidateFloor();
      invalidateCustomerViews();
    });

    const onServiceRequest = () => {
      later(serviceRequestApi.util.invalidateTags(['Queue', 'RequestList']));
      later(billingApi.util.invalidateTags(['BillingQueue']));
      invalidateFloor();
      invalidateCustomerViews();
    };
    instance.on(SOCKET_EVENTS.SERVICE_REQUEST_NEW, onServiceRequest);
    instance.on(SOCKET_EVENTS.SERVICE_REQUEST_UPDATE, onServiceRequest);

    /**
     * The 86 toggle.
     *
     * Patched into both menus rather than invalidated: this is broadcast to
     * *every* connected device, and a café full of phones all re-fetching the
     * menu because one sandwich ran out is a self-inflicted load spike.
     */
    instance.on(SOCKET_EVENTS.PRODUCT_AVAILABILITY, (payload: ProductAvailabilityPayload) => {
      dispatch(
        menuApi.util.updateQueryData('staffMenu', undefined, (draft) => {
          for (const category of draft) {
            for (const item of category.items) {
              if (item.productCode === payload.productCode) {
                item.isAvailable = payload.isAvailable;
                item.price = payload.price;
              }
            }
          }
        }),
      );
      later(menuApi.util.invalidateTags(['Product']));

      // A guest's menu hides unavailable items entirely rather than greying
      // them out, so removing the line is the correct patch, not a flag flip.
      if (tableCode) {
        dispatch(
          customerApi.util.updateQueryData('menu', tableCode, (draft) => {
            for (const category of draft) {
              const index = category.items.findIndex(
                (item) => item.productCode === payload.productCode,
              );
              if (index === -1) continue;
              if (payload.isAvailable) category.items[index].isAvailable = true;
              else category.items.splice(index, 1);
            }
          }),
        );
        // An item that came *back* was not in the customer's list to patch.
        if (payload.isAvailable) {
          later(customerApi.util.invalidateTags(['Menu']));
        }
      }
    });

    instance.on(SOCKET_EVENTS.TABLE_STATUS, (payload?: { billMoved?: boolean }) => {
      invalidateFloor();
      // A bill moved or came back: the kitchen cards name the paying table.
      if (payload?.billMoved) later(kitchenApi.util.invalidateTags(['Queue']));
    });
  }

  return (next) => (action) => {
    if (socketConnectRequested.match(action)) {
      const key =
        action.payload.mode === 'customer' ? `customer:${action.payload.tableCode}` : 'staff';

      // The same people asking again (the next screen, mid-navigation): keep
      // the socket that is already open instead of dialling a new one.
      if (socket && key === credentialKey) {
        teardownTimer = clearTimer(teardownTimer);
        return next(action);
      }

      // Reconnecting with different credentials must not leave the old socket
      // in a room it should no longer be in.
      if (socket) teardown();

      tableCode = action.payload.mode === 'customer' ? action.payload.tableCode : null;
      credentialKey = key;
      dispatch(connectionChanged('connecting'));

      socket = io(SOCKET_URL, {
        // Staff send nothing here and are identified by their cookie; a guest
        // sends the token from their table's QR.
        auth: tableCode ? { tableCode } : {},
        // Carries the httpOnly session cookie into the handshake. Without it a
        // staff socket connects anonymously and the server refuses it.
        withCredentials: true,
        // Transport order is left at Socket.IO's default — polling first, then
        // an upgrade to WebSocket — and that is load-bearing: the cookie only
        // rides along with the *polling* handshake. Forcing
        // `transports: ['websocket']` here authenticates staff as anonymous.
        // Verified the hard way; do not "optimise" it away.
        //
        // Floor Wi-Fi drops. Keep retrying, but back off so a dead server does
        // not get hammered by twenty devices at once.
        reconnection: true,
        reconnectionDelay: 1_000,
        reconnectionDelayMax: 10_000,
      });

      attach(socket);
      listenForWake(true);
      return next(action);
    }

    if (socketDisconnectRequested.match(action)) {
      // Not closed at once: the next screen usually asks for the same socket
      // within a moment (see `NAV_GRACE_MS`).
      teardownTimer = clearTimer(teardownTimer);
      if (socket) teardownTimer = setTimeout(teardown, NAV_GRACE_MS);
      return next(action);
    }

    // Signing out, a session that expired, or a new sign-in: close now, no
    // grace. A socket kept from before belongs to whoever was signed in then,
    // and is in their rooms; the next screen opens one for the new person.
    if (signedOut.match(action) || signedIn.match(action)) {
      if (socket && credentialKey === 'staff') teardown();
      return next(action);
    }

    return next(action);
  };
};
