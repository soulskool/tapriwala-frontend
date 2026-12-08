'use client';

import { useMemo, useState } from 'react';

import { BillingNowPanel } from '@/components/kitchen/billing-now-panel';
import { KotPrintModal } from '@/components/kitchen/kot-print-modal';
import { KotTableCard } from '@/components/kitchen/kot-table-card';
import type { KotData } from '@/components/kitchen/kot-sheet';
import { IconCheck, IconSoundOff, IconSoundOn } from '@/components/ui/icons';
import { ErrorState, LoadingBlock, StaleNotice } from '@/components/ui/feedback';
import { useAutoRecover } from '@/hooks/use-auto-recover';
import { useCanWrite } from '@/hooks/use-can-write';
import { useNewTicketChime } from '@/hooks/use-new-ticket-chime';
import { ITEM_STATUS, type ItemStatus } from '@/lib/constants';
import {
  OTHER_CATEGORY,
  buildCategoryIndex,
  categoryChips,
  filterTicketsByCategory,
  resolveCategory,
} from '@/lib/kds-categories';
import { groupTicketsByTable } from '@/lib/kds-groups';
import type { KdsTicket, KdsTicketItem } from '@/lib/types';
import { cn } from '@/lib/utils';
import { apiErrorMessage, staleDataMessage } from '@/store/api/base-query';
import { useQueueQuery } from '@/store/api/kitchen-api';
import { useStaffMenuQuery } from '@/store/api/menu-api';
import { useUpdateItemStatusMutation, useUpdateRoundStatusMutation } from '@/store/api/session-api';
import { useLiveGridQuery } from '@/store/api/table-api';
import { useAppDispatch, useAppSelector } from '@/store/hooks';
import { kitchenSoundToggled, toastPushed } from '@/store/slices/ui-slice';

/**
 * The live ticket board.
 *
 * The queue is fetched unfiltered and the category filter is applied here, in
 * the browser. That keeps one cache entry for the socket middleware to patch,
 * and makes switching chip instant rather than a round-trip — which matters
 * on a mounted tablet a cook taps with the back of a knuckle.
 *
 * The chip lives in the URL (`?category=sandwiches`), so a refresh, a bookmark
 * or the sandwich station's own tablet opens on the same view.
 *
 * The board renders in the same light palette as the rest of the portal. It ran
 * dark until now, which read well across a bright kitchen but made /kitchen the
 * one screen that looked like a different product — and the sign-out and header
 * live in `RoleHeader` above it, so this file is only the board.
 */
export function KdsBoardClient({ initialCategory }: { initialCategory: string | null }) {
  const dispatch = useAppDispatch();
  const [pickedCategory, setPickedCategory] = useState(initialCategory);
  const soundEnabled = useAppSelector((state) => state.ui.kitchenSoundEnabled);

  const queue = useQueueQuery();
  // Called with no argument, like every other live list, so the socket
  // middleware has exactly one `LiveGrid` cache entry to invalidate — the
  // waiter floor and this board share it.
  const grid = useLiveGridQuery();
  // The same cache entry the waiter's picker reads — it maps each ticket item
  // to its category. If it fails, the category row is simply not shown.
  const menu = useStaffMenuQuery();
  // A read that failed on the network tries again by itself, so a blip does
  // not wait for someone to notice the screen and press a button.
  useAutoRecover(queue);
  useAutoRecover(grid);
  const [updateItemStatus] = useUpdateItemStatusMutation();
  const [updateRoundStatus] = useUpdateRoundStatusMutation();
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  // A view-only admin watches the board; the status buttons are the kitchen's.
  const canAct = useCanWrite();
  /**
   * The ticket whose paper is being previewed.
   *
   * Held here rather than on each card so exactly one preview can be open at
   * a time — and so the KOT is snapshotted at the moment the button was
   * pressed. A socket tick landing mid-preview must not change the sheet under
   * the hand about to print it.
   */
  const [printTarget, setPrintTarget] = useState<KotData | null>(null);

  const tickets = useMemo(() => queue.data?.tickets ?? [], [queue.data]);

  useNewTicketChime(tickets, soundEnabled);

  const categoryIndex = useMemo(() => buildCategoryIndex(menu.data ?? []), [menu.data]);
  const chips = useMemo(() => categoryChips(categoryIndex), [categoryIndex]);
  // A pick whose chip is gone (the menu changed under it) means "All" rather
  // than an empty board with nothing on screen to explain it.
  const category = resolveCategory(pickedCategory, chips);

  const visible = useMemo(
    () => filterTicketsByCategory(tickets, categoryIndex, category, chips),
    [tickets, categoryIndex, category, chips],
  );

  /**
   * Swaps the chip and the URL together.
   *
   * `replaceState` rather than the router: the board is already on screen, so
   * there is nothing for the server to render, and the back button should
   * leave the kitchen rather than step back through every chip tapped.
   */
  function pickCategory(next: string | null) {
    setPickedCategory(next);
    const url = new URL(window.location.href);
    if (next) url.searchParams.set('category', next);
    else url.searchParams.delete('category');
    window.history.replaceState(window.history.state, '', url);
  }

  // One card per table, its rounds stacked inside. Grouped after the category
  // filter, so the Milk Shakes chip shows a table only for its shakes.
  const tables = useMemo(() => groupTicketsByTable(visible), [visible]);

  async function handleItemStatus(ticket: KdsTicket, item: KdsTicketItem, status: ItemStatus) {
    setBusyItemId(item.itemId);
    try {
      await updateItemStatus({
        roundId: ticket.roundId,
        itemId: item.itemId,
        status,
        sessionId: ticket.sessionId,
      }).unwrap();
    } catch (error) {
      dispatch(toastPushed(apiErrorMessage(error, 'Could not update that item'), 'error'));
    } finally {
      setBusyItemId(null);
    }
  }

  async function handleAllReady(ticket: KdsTicket) {
    try {
      await updateRoundStatus({
        roundId: ticket.roundId,
        status: ITEM_STATUS.READY,
        sessionId: ticket.sessionId,
      }).unwrap();
    } catch (error) {
      dispatch(toastPushed(apiErrorMessage(error, 'Could not mark the ticket ready'), 'error'));
    }
  }

  /**
   * Maps a live ticket to the paper's shape.
   *
   * Built from the *unfiltered* round, not the category-filtered view: a cook
   * on the Milk Shakes chip printing a mixed ticket must still hand the kitchen a
   * docket with the food on it, or half the order silently never gets cooked.
   */
  function handlePrintKot(ticket: KdsTicket) {
    const full = tickets.find((entry) => entry.roundId === ticket.roundId) ?? ticket;

    setPrintTarget({
      kotId: full.kotId,
      tableCode: full.tableCode,
      orderType: full.orderType,
      roundNumber: full.roundNumber,
      isAddOn: full.isAddOn,
      placedAt: full.placedAt,
      placedByName: full.placedByName,
      items: full.items.map((item) => ({
        displayName: item.displayName,
        quantity: item.quantity,
        specialInstructions: item.specialInstructions,
        status: item.status,
      })),
    });
  }

  return (
    <div className="flex flex-col">
      <div className="mb-3 flex items-start gap-2">
        {/* All, the big categories, then Other: between them every item on the
            board is under exactly one chip besides All. The menu's categories
            arrive with the staff menu; until then only All shows. */}
        <div
          role="group"
          aria-label="Filter by category"
          className="flex flex-1 flex-wrap items-center gap-1.5"
        >
          <CategoryChip active={category === null} label="All" onClick={() => pickCategory(null)} />
          {chips.map((chip) => (
            <CategoryChip
              key={chip.key}
              active={category === chip.key}
              label={chip.label}
              onClick={() => pickCategory(chip.key)}
            />
          ))}
          {chips.length > 0 ? (
            <CategoryChip
              active={category === OTHER_CATEGORY}
              label="Other"
              onClick={() => pickCategory(OTHER_CATEGORY)}
            />
          ) : null}

          <span className="text-ink-muted ml-1 text-sm tabular-nums">
            {tables.length} {tables.length === 1 ? 'table' : 'tables'} · {visible.length} live
          </span>
        </div>

        <button
          type="button"
          onClick={() => dispatch(kitchenSoundToggled())}
          aria-pressed={soundEnabled}
          title={soundEnabled ? 'Sound on' : 'Sound off'}
          className="border-line bg-surface flex size-10 shrink-0 items-center justify-center rounded-lg border text-lg"
        >
          {soundEnabled ? (
            <IconSoundOn aria-hidden className="size-5" />
          ) : (
            <IconSoundOff aria-hidden className="size-5" />
          )}
        </button>
      </div>

      <BillingNowPanel tables={grid.data?.tables ?? []} />

      <div className="flex-1">
        {/* A failed refresh keeps the last board up: the tickets on it are
            still the kitchen's work, and a red box in their place stopped the
            line until someone pressed "Try again". */}
        {queue.data && queue.error ? (
          <div className="mb-3">
            <StaleNotice
              message={staleDataMessage(queue.error)}
              onRetry={() => void queue.refetch()}
              busy={queue.isFetching}
            />
          </div>
        ) : null}
        {queue.isLoading ? (
          <LoadingBlock label="Loading the board…" />
        ) : queue.isError && !queue.data ? (
          <ErrorState
            message={apiErrorMessage(queue.error, 'Could not load the queue')}
            onRetry={() => void queue.refetch()}
          />
        ) : visible.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 py-24 text-center">
            <IconCheck aria-hidden className="text-status-ready size-14" />
            <p className="text-2xl font-bold">All caught up</p>
            <p className="text-ink-muted">New tickets appear here the moment they are placed.</p>
          </div>
        ) : (
          /*
           * `min(20rem,100%)` rather than a bare `20rem`: on a screen narrower
           * than the 20rem floor the track cannot shrink to fit, and the board
           * scrolls sideways. Tablets are wider than that, but a cook checking
           * the board on a phone should not have to pan it.
           */
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(20rem,100%),1fr))] gap-3">
            {tables.map((group) => (
              <KotTableCard
                key={group.key}
                group={group}
                busyItemId={busyItemId}
                onItemStatus={
                  canAct
                    ? (target, item, status) => void handleItemStatus(target, item, status)
                    : undefined
                }
                onAllReady={canAct ? (target) => void handleAllReady(target) : undefined}
                onPrintKot={handlePrintKot}
              />
            ))}
          </div>
        )}
      </div>

      <KotPrintModal
        kot={printTarget}
        open={printTarget !== null}
        onClose={() => setPrintTarget(null)}
      />
    </div>
  );
}

/** One chip on the category row. The tick marks the selected one without relying on colour. */
function CategoryChip({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'flex min-h-9 items-center gap-1 rounded-full border px-3 text-sm font-semibold transition',
        active
          ? 'border-brand-600 bg-brand-100 text-brand-800'
          : 'border-line bg-surface text-ink-muted',
      )}
    >
      {/* The tick says "selected" for anyone who cannot tell the tint apart. */}
      {active ? <IconCheck aria-hidden className="size-4" /> : null}
      {label}
    </button>
  );
}
