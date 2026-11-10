'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { TextField } from '@/components/ui/field';
import { IconBillMoved } from '@/components/ui/icons';
import { Modal } from '@/components/ui/modal';
import { TILE_EMPTY } from '@/lib/constants';
import type { LiveTableTile } from '@/lib/types';
import { cn, formatCurrencyShort } from '@/lib/utils';
import { apiErrorMessage } from '@/store/api/base-query';
import { useTransferSessionMutation } from '@/store/api/session-api';
import { tableApi } from '@/store/api/table-api';
import { useAppDispatch } from '@/store/hooks';
import { toastPushed } from '@/store/slices/ui-slice';

interface TableTransferProps {
  tile: LiveTableTile;
  sessionId: string;
  /** Every tile on the floor: any table can take the orders, empty or open. */
  tiles: LiveTableTile[];
}

/**
 * "The party moved from M1 to L1."
 *
 * Every table is offered. An empty one takes M1's whole order; an open one
 * gets M1's orders added to its own. Either way M1 is free the moment this
 * succeeds, the kitchen carries on cooking under the new table's name, and
 * L1's tile says "From M1" — a floor note only, never on the bill.
 */
export function TableTransfer({ tile, sessionId, tiles }: TableTransferProps) {
  const dispatch = useAppDispatch();
  const router = useRouter();
  const [transferSession, { isLoading }] = useTransferSessionMutation();

  const [open, setOpen] = useState(false);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<unknown>(null);
  // Set synchronously on the first tap, before any re-render can disable the
  // button, so a fast double-tap can never send the same transfer twice.
  const busy = useRef(false);

  const targets = tiles.filter((candidate) => candidate.tableId !== tile.tableId);
  const target = targets.find((candidate) => candidate.tableId === targetId) ?? null;
  const targetIsOpen = Boolean(target && target.status !== TILE_EMPTY);

  function close() {
    setOpen(false);
    setTargetId(null);
    setReason('');
    setError(null);
  }

  async function handleTransfer() {
    if (!target || busy.current) return;
    busy.current = true;
    setError(null);
    try {
      await transferSession({
        sessionId,
        toTableId: target.tableId,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      }).unwrap();
      // Read now, so the next screen does not open on a stale floor.
      dispatch(tableApi.util.invalidateTags(['LiveGrid']));
      dispatch(
        toastPushed(
          targetIsOpen
            ? `${tile.code}'s orders added to ${target.code}. ${tile.code} is free.`
            : `${tile.code} moved to ${target.code}. ${tile.code} is free.`,
          'success',
        ),
      );
      close();
      router.push(`/waiter/${target.tableId}`);
    } catch (caught) {
      setError(caught);
    } finally {
      busy.current = false;
    }
  }

  return (
    <>
      <div>
        <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
          <IconBillMoved aria-hidden className="size-4" /> Transfer to another table
        </Button>
      </div>

      <Modal
        open={open}
        onClose={close}
        title={`Transfer ${tile.code}`}
        description={`Where did ${tile.code}'s guests go? Their orders move there, and ${tile.code} is free for the next guests straight away.`}
        footer={
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button isLoading={isLoading} disabled={!target} onClick={() => void handleTransfer()}>
              {target
                ? targetIsOpen
                  ? `Add to ${target.code}'s order`
                  : `Move to ${target.code}`
                : 'Transfer'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4" aria-label="Tables">
            {targets.map((candidate) => {
              const isOpen = candidate.status !== TILE_EMPTY;
              return (
                <li key={candidate.tableId}>
                  <button
                    type="button"
                    aria-pressed={targetId === candidate.tableId}
                    onClick={() => setTargetId(candidate.tableId)}
                    className={cn(
                      'min-h-touch w-full rounded-lg border-2 px-2 py-2 text-left',
                      targetId === candidate.tableId
                        ? 'border-brand-600 bg-brand-50'
                        : 'border-line hover:bg-surface-sunken',
                    )}
                  >
                    <span className="block text-lg font-bold">{candidate.code}</span>
                    <span className="text-ink-muted block text-xs">
                      {isOpen ? `Open · ${formatCurrencyShort(candidate.runningTotal)}` : 'Empty'}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          {target ? (
            <p className="text-ink-muted text-sm">
              {targetIsOpen
                ? `${tile.code}'s orders join ${target.code}'s. One table, one bill.`
                : `${tile.code}'s whole order moves to ${target.code}.`}{' '}
              Nothing is cancelled; the kitchen keeps cooking under {target.code}.
            </p>
          ) : null}

          <TextField
            label="Reason (optional)"
            maxLength={200}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          {error ? (
            <p role="alert" className="text-status-cancelled-ink text-sm">
              {apiErrorMessage(error, 'Could not transfer the table')}
            </p>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
