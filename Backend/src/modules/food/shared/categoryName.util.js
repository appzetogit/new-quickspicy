/**
 * Dishes are matched to a category by NAME, not id: nearly every restaurant has
 * its own category rows, so "Biryanis" is dozens of different ids. Case and
 * spacing do not count.
 */
export const categoryKey = (name) => String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
