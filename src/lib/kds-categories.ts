import type { KdsTicket, MenuCategory } from '@/lib/types';

/**
 * The kitchen board's category chips: All, the big categories, then Other.
 *
 * A ticket does not carry its category, so it is looked up by product code in
 * the staff menu the waiter screens already load and the socket keeps fresh.
 * That is today's category, not the one at order time — fine for deciding who
 * cooks a plate, and it keeps this a browser-only change.
 *
 * The menu has dozens of categories, most with one or two items (and some
 * spelled two ways), so only the big ones get a chip. "Other" holds everything
 * else, so between them the chips cover every item on the board.
 */

/** A category needs this many items on the menu to get a chip of its own. */
export const MIN_ITEMS_FOR_CHIP = 10;

/** The chip for every item whose category has no chip — and for retired products. */
export const OTHER_CATEGORY = 'other';

export interface KdsCategoryIndex {
  /** Product code → category key. Retired products are simply absent. */
  keyByCode: Map<string, string>;
  /** Category key → the name to show, in its most common spelling. */
  labelByKey: Map<string, string>;
  /** Category key → how many menu items it has. */
  countByKey: Map<string, number>;
}

export interface KdsCategoryChip {
  key: string;
  label: string;
  count: number;
}

/**
 * The URL-safe key: "Wraps & Rolls" → "wraps-rolls".
 *
 * Case-blind, so "Maggi" and "maggi" are one category; "Hot bevarages" (a
 * typo) stays its own.
 */
export function categoryKey(category: string): string {
  return category
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function buildCategoryIndex(menu: MenuCategory[]): KdsCategoryIndex {
  const keyByCode = new Map<string, string>();
  const countByKey = new Map<string, number>();
  const spellings = new Map<string, Map<string, number>>();

  for (const group of menu) {
    const key = categoryKey(group.category);
    if (!key) continue;

    const spelling = spellings.get(key) ?? new Map<string, number>();
    const label = group.category.trim();
    spelling.set(label, (spelling.get(label) ?? 0) + group.items.length);
    spellings.set(key, spelling);

    countByKey.set(key, (countByKey.get(key) ?? 0) + group.items.length);
    for (const item of group.items) keyByCode.set(item.productCode, key);
  }

  const labelByKey = new Map<string, string>();
  for (const [key, spelling] of spellings) {
    const [best] = [...spelling.entries()].sort((a, b) => b[1] - a[1]);
    labelByKey.set(key, best[0]);
  }

  return { keyByCode, labelByKey, countByKey };
}

/**
 * The categories big enough for a chip, biggest first.
 *
 * Worked out from the live menu every time, so a category that grows past the
 * line gets its chip without a deploy. A category whose key is "other" never
 * gets one — the Other chip already means something.
 */
export function categoryChips(
  index: KdsCategoryIndex,
  minItems: number = MIN_ITEMS_FOR_CHIP,
): KdsCategoryChip[] {
  const chips: KdsCategoryChip[] = [];
  for (const [key, count] of index.countByKey) {
    if (count >= minItems && key !== OTHER_CATEGORY) {
      chips.push({ key, label: index.labelByKey.get(key) ?? key, count });
    }
  }
  return chips.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * The chip a URL asks for, if it still exists — otherwise none ("All").
 *
 * A bookmarked `?category=` whose category was renamed or shrank below the
 * line lands on the full board rather than an empty one.
 */
export function resolveCategory(
  requested: string | null | undefined,
  chips: KdsCategoryChip[],
): string | null {
  if (!requested) return null;
  if (requested === OTHER_CATEGORY) return OTHER_CATEGORY;
  return chips.some((chip) => chip.key === requested) ? requested : null;
}

/**
 * Keeps only the items in one category, and only the tickets left with any.
 *
 * A mixed round shows under each category it has work for. Printing still uses
 * the full round (see the board).
 */
export function filterTicketsByCategory(
  tickets: KdsTicket[],
  index: KdsCategoryIndex,
  category: string | null,
  chips: KdsCategoryChip[],
): KdsTicket[] {
  if (!category) return tickets;

  const chipKeys = new Set(chips.map((chip) => chip.key));
  const matches = (productCode: string): boolean => {
    const key = index.keyByCode.get(productCode);
    if (category === OTHER_CATEGORY) return key === undefined || !chipKeys.has(key);
    return key === category;
  };

  return tickets
    .map((ticket) => ({
      ...ticket,
      items: ticket.items.filter((item) => matches(item.productCode)),
    }))
    .filter((ticket) => ticket.items.length > 0);
}
