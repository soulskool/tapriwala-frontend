'use client';

import { useRef } from 'react';

import { Button } from '@/components/ui/button';
import { IconBillMoved } from '@/components/ui/icons';
import type { LiveTableTile, SessionDetail } from '@/lib/types';
import { apiErrorMessage } from '@/store/api/base-query';
import { useUndoBillMoveMutation } from '@/store/api/session-api';
import { useAppDispatch } from '@/store/hooks';
import { toastPushed } from '@/store/slices/ui-slice';

interface BillMoveProps {
  tile: LiveTableTile;
  sessionId: string;
  detail: SessionDetail | undefined;
  canAct: boolean;
}

/**
 * Banners for the older "Move bill" (M4 kept its own order, M3 paid for both).
 *
 * New moves go through Transfer instead (table-transfer.tsx), which joins the
 * orders and frees the table. This stays only so a table moved before that
 * change still says where its bill went, and can be undone, until it closes.
 * Renders nothing for any table that was never moved that way.
 */
export function BillMove({ tile, sessionId, detail, canAct }: BillMoveProps) {
  const dispatch = useAppDispatch();
  const [undoBillMove, { isLoading: isUndoing }] = useUndoBillMoveMutation();
  // Set synchronously on the first tap, so a double-tap sends one undo.
  const busy = useRef(false);

  const movedTo = detail?.billMovedTo ?? null;
  const riders = (detail?.billIncludes ?? []).filter((rider) => rider.isActive);

  async function handleUndo() {
    if (busy.current) return;
    busy.current = true;
    try {
      await undoBillMove({ sessionId }).unwrap();
      dispatch(toastPushed(`${tile.code} has its own bill again`, 'success'));
    } catch (caught) {
      dispatch(toastPushed(apiErrorMessage(caught, 'Could not undo the move'), 'error'));
    } finally {
      busy.current = false;
    }
  }

  if (movedTo) {
    return (
      <div className="rounded-card border-status-bill/40 bg-status-bill-soft text-status-bill-ink flex flex-wrap items-center gap-2 border px-4 py-2.5 text-sm">
        <IconBillMoved aria-hidden className="size-4 shrink-0" />
        <span className="flex-1">
          <strong>Bill moved to {movedTo.tableCode}.</strong> {movedTo.tableCode} pays for both.
        </span>
        {canAct ? (
          <Button
            size="sm"
            variant="secondary"
            isLoading={isUndoing}
            onClick={() => void handleUndo()}
          >
            Undo move
          </Button>
        ) : null}
      </div>
    );
  }

  if (riders.length > 0) {
    return (
      <p className="rounded-card border-status-bill/40 bg-status-bill-soft text-status-bill-ink flex items-center gap-2 border px-4 py-2.5 text-sm">
        <IconBillMoved aria-hidden className="size-4 shrink-0" />
        <span>
          <strong>
            This bill also covers {riders.map((rider) => rider.tableCode).join(', ')}.
          </strong>{' '}
          Closing it with a bill closes {riders.length === 1 ? 'that table' : 'those tables'} too.
        </span>
      </p>
    );
  }

  return null;
}
