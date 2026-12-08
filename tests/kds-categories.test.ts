import { describe, expect, it } from 'vitest';

import { ITEM_STATUS, type KitchenStation } from '@/lib/constants';
import {
  OTHER_CATEGORY,
  buildCategoryIndex,
  categoryChips,
  categoryKey,
  filterTicketsByCategory,
  resolveCategory,
} from '@/lib/kds-categories';
import type { KdsTicket, MenuCategory, MenuItem } from '@/lib/types';

/**
 * The kitchen board's category chips: All, the big categories, then Other.
 *
 * The live menu has ~40 categories, most with one or two items and some
 * spelled two ways ("Maggi" / "maggi"). These pin that only the big ones get a
 * chip, that Other catches everything else so no item is unreachable, and that
 * a URL naming a chip that no longer exists opens the full board.
 */

let nextCode = 1;

function items(count: number, station: KitchenStation = 'Kitchen'): MenuItem[] {
  return Array.from({ length: count }, () => ({
    id: `id-${nextCode}`,
    productCode: `P${nextCode++}`,
    displayName: 'x',
    description: '',
    price: 10,
    taxPercent: 5,
    imageUrl: '',
    kitchenStation: station,
    isAvailable: true,
  }));
}

function group(category: string, list: MenuItem[]): MenuCategory {
  return { category, items: list };
}

function ticket(roundId: string, codes: string[]): KdsTicket {
  return {
    roundId,
    sessionId: 's1',
    tableId: 't1',
    tableCode: 'M2',
    zone: 'Main',
    kotId: '1',
    roundNumber: 1,
    isAddOn: false,
    source: 'waiter' as KdsTicket['source'],
    orderType: 'dine_in' as KdsTicket['orderType'],
    placedByName: 'Asha',
    placedAt: new Date(0).toISOString(),
    elapsedMinutes: 0,
    status: ITEM_STATUS.PENDING,
    subtotal: 0,
    tax: 0,
    total: 0,
    items: codes.map((productCode, i) => ({
      itemId: `${roundId}-${i}`,
      productCode,
      displayName: productCode,
      quantity: 1,
      specialInstructions: '',
      kitchenStation: 'Kitchen' as KitchenStation,
      status: ITEM_STATUS.PENDING,
      unavailable: false,
      unitPrice: 10,
      lineTotal: 10,
    })),
  };
}

const sandwiches = items(53);
const shakes = items(27, 'Beverage');
const maggi = items(9);
const maggiLower = items(1);
const wraps = items(8);
const coffee = items(1, 'Beverage');

const index = buildCategoryIndex([
  group('Sandwiches', sandwiches),
  group('Milk Shakes', shakes),
  group('Maggi', maggi),
  group('maggi', maggiLower),
  group('Wraps & Rolls', wraps),
  group('Coffee', coffee),
]);
const chips = categoryChips(index);

describe('categoryKey', () => {
  it('is URL-safe and blind to case and spacing', () => {
    expect(categoryKey('Wraps & Rolls')).toBe('wraps-rolls');
    expect(categoryKey('  Milk Shakes ')).toBe('milk-shakes');
    expect(categoryKey('maggi')).toBe(categoryKey('Maggi'));
  });
});

describe('categoryChips', () => {
  it('offers only the big categories, biggest first, across every station', () => {
    expect(chips.map((chip) => chip.label)).toEqual(['Sandwiches', 'Milk Shakes', 'Maggi']);
  });

  it('counts two spellings of one category together, under the common one', () => {
    expect(chips.find((chip) => chip.key === 'maggi')).toEqual({
      key: 'maggi',
      label: 'Maggi',
      count: 10,
    });
  });

  it('never gives a menu category called "Other" a chip of its own', () => {
    const odd = buildCategoryIndex([group('Other', items(20))]);
    expect(categoryChips(odd)).toEqual([]);
  });

  it('offers nothing before the menu has loaded', () => {
    expect(categoryChips(buildCategoryIndex([]))).toEqual([]);
  });
});

describe('resolveCategory', () => {
  it('keeps a chip from the URL that still exists', () => {
    expect(resolveCategory('milk-shakes', chips)).toBe('milk-shakes');
    expect(resolveCategory(OTHER_CATEGORY, chips)).toBe(OTHER_CATEGORY);
  });

  it('opens the full board for a chip that is gone, or none', () => {
    expect(resolveCategory('coffee', chips)).toBeNull();
    expect(resolveCategory('', chips)).toBeNull();
    expect(resolveCategory(null, chips)).toBeNull();
  });
});

describe('filterTicketsByCategory', () => {
  const mixed = ticket('r1', [sandwiches[0].productCode, shakes[0].productCode]);
  const drinksOnly = ticket('r2', [shakes[1].productCode]);
  const smallAndRetired = ticket('r3', [wraps[0].productCode, coffee[0].productCode, 'GONE']);
  const board = [mixed, drinksOnly, smallAndRetired];

  it('leaves the board alone on All', () => {
    expect(filterTicketsByCategory(board, index, null, chips)).toBe(board);
  });

  it('keeps a mixed round under each category it has work for', () => {
    const sandwichView = filterTicketsByCategory(board, index, 'sandwiches', chips);
    expect(sandwichView.map((entry) => entry.roundId)).toEqual(['r1']);
    expect(sandwichView[0].items.map((item) => item.productCode)).toEqual([
      sandwiches[0].productCode,
    ]);

    const shakesView = filterTicketsByCategory(board, index, 'milk-shakes', chips);
    expect(shakesView.map((entry) => entry.roundId)).toEqual(['r1', 'r2']);
  });

  it('puts small categories and retired products under Other, so nothing is unreachable', () => {
    const other = filterTicketsByCategory(board, index, OTHER_CATEGORY, chips);
    expect(other.map((entry) => entry.roundId)).toEqual(['r3']);
    expect(other[0].items.map((item) => item.productCode)).toEqual([
      wraps[0].productCode,
      coffee[0].productCode,
      'GONE',
    ]);
  });

  it('does not touch the round it filtered — printing reads the full one', () => {
    filterTicketsByCategory([mixed], index, 'sandwiches', chips);
    expect(mixed.items).toHaveLength(2);
  });
});
