/**
 * Filing one instrument into a chosen watchlist, kept out of the screens so it can be tested.
 *
 * The scanner names a signal the way `/v1/technical-events` files it (`NSE:RELIANCE`), while the watchlist
 * write takes a separate exchange and symbol - and prod's `Add` model is `Literal["NSE","BSE"]`
 * (`api/watchlist.py:18`), so a derivatives row has no valid request to send rather than a failing one. The
 * sentences below say which of the two cases the trader is looking at instead of showing a dead icon.
 *
 * The list rules live here too because two screens need them: prod's `lists` array carries only the slots
 * that already hold rows or a saved name (`(tabs)/watchlist.tsx`'s own comment), so an untouched list has
 * to be named from the server's `maxLists`, and an unnamed list is still worth offering by number.
 */

import type { WatchlistInfo, WatchlistPage } from "./hooks";

/** What the watchlist write needs, read out of the instrument a scan row carries. */
export type WatchlistTarget = { exchange: "NSE" | "BSE"; symbol: string };

/**
 * The exchange and level a scan row states, or null when it states neither.
 *
 * `NSE` and `BSE` are the only two prod accepts, and its symbol grammar is the route's own
 * (`^[A-Z0-9&_.-]{1,40}$`), so anything else - a derivatives prefix, a bare name, an over-long token - is
 * not a stock this screen may file.
 */
export function watchlistTarget(instrument: string): WatchlistTarget | null {
  const parsed = /^(NSE|BSE):([A-Z0-9&_.-]{1,40})$/.exec(instrument.trim().toUpperCase());
  if (!parsed) return null;
  return { exchange: parsed[1] as "NSE" | "BSE", symbol: parsed[2]! };
}

/** Why a row cannot be filed, in the trader's words, or null when it can. Never a bare disabled control. */
export function watchlistRefusal(instrument: string): string | null {
  if (watchlistTarget(instrument)) return null;
  const named = instrument.trim().toUpperCase();
  return /^(NFO|BFO|CD|MCX):/.test(named)
    ? "A watchlist holds NSE and BSE stocks, and this scan matched a derivatives contract."
    : "This scan row does not name an exchange prod will file a stock under.";
}

/** Every slot the server allows, named, whether or not it has rows yet - the tab bar's own rule. */
export function watchlistSlots(lists: readonly WatchlistInfo[] | undefined, maxLists: number): WatchlistInfo[] {
  const cap = Number.isFinite(maxLists) && maxLists > 0 ? Math.floor(maxLists) : 0;
  return Array.from({ length: cap }, (_, index) =>
    lists?.find(info => info.number === index + 1) ?? { number: index + 1, count: 0 });
}

/** What a list calls itself, falling back to its number the way both list screens do. */
export function watchlistLabel(info: WatchlistInfo): string {
  const name = (info.name ?? "").trim();
  return name === "" ? `Watchlist ${info.number}` : name;
}

/** Whether the one list this screen has read already holds the instrument. Cold lists are not asked. */
export function holdsInList(page: WatchlistPage | undefined, target: WatchlistTarget): boolean {
  return (page?.items ?? []).some(row => row.exchange === target.exchange && row.symbol === target.symbol);
}

/** A list slot prod has actually created: it either holds rows or carries a saved name. */
export function createdListCount(lists: readonly WatchlistInfo[] | undefined): number {
  return (lists ?? []).filter(info => info.count > 0 || (info.name ?? "").trim() !== "").length;
}
