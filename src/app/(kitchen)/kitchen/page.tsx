import type { Metadata } from 'next';

import { KdsBoardClient } from './kds-board-client';

export const metadata: Metadata = { title: 'Kitchen' };

/**
 * The KDS.
 *
 * Entirely a Client Component below this line — every element on the board is
 * live or interactive, so there is no static half worth rendering on the
 * server.
 *
 * `?category=` is read here rather than with `useSearchParams` in the client,
 * like the login page, so a refresh lands on the same chip without wrapping the
 * board in a Suspense boundary.
 */
export default async function KitchenPage({
  searchParams,
}: {
  searchParams: Promise<{ category?: string | string[] }>;
}) {
  const { category } = await searchParams;
  return <KdsBoardClient initialCategory={typeof category === 'string' ? category : null} />;
}
