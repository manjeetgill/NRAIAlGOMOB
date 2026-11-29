import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import {
  createdListCount,
  holdsInList,
  watchlistLabel,
  watchlistRefusal,
  watchlistSlots,
  watchlistTarget,
} from "../../packages/shared/src/api/watchlist-picker.ts";

/**
 * A scanner row is the one place a trader meets a stock they do not yet own, so the card carries a star that
 * files it into a list of their choosing. Everything below is the arithmetic that decision rests on: what a
 * scan instrument actually names, which lists exist, and which membership this screen is allowed to claim.
 */

const scanner = readFileSync(resolve("apps/mobile/app/scanner.tsx"), "utf8");
const picker = readFileSync(resolve("apps/mobile/src/components/WatchlistPicker.tsx"), "utf8");
const manager = readFileSync(resolve("apps/mobile/src/components/WatchlistManager.tsx"), "utf8");

it("reads the exchange and symbol a scan row states, and nothing it does not", () => {
  expect(watchlistTarget("NSE:RELIANCE")).toEqual({ exchange: "NSE", symbol: "RELIANCE" });
  // The route's own grammar allows BSE, digits and punctuation, and the phone may receive either case.
  expect(watchlistTarget("bse:500002")).toEqual({ exchange: "BSE", symbol: "500002" });
  expect(watchlistTarget("NSE:TATA_MOTORS")).toEqual({ exchange: "NSE", symbol: "TATA_MOTORS" });
  // Prod's `Add` model is Literal["NSE","BSE"], so a derivatives row has no valid request to send rather
  // than a failing one - and an unprefixed name cannot be guessed into an exchange.
  expect(watchlistTarget("NFO:NIFTY26DEC25600CE")).toBeNull();
  expect(watchlistTarget("MCX:GOLD26DEC")).toBeNull();
  expect(watchlistTarget("RELIANCE")).toBeNull();
  expect(watchlistTarget("NSE:")).toBeNull();
  // The server's own symbol cap, so a row that cannot be stored is never offered a write that must fail.
  expect(watchlistTarget(`NSE:${"A".repeat(41)}`)).toBeNull();
  expect(watchlistTarget(`NSE:${"A".repeat(40)}`)).not.toBeNull();
});

it("says why a row cannot be filed, instead of showing an icon that does nothing", () => {
  expect(watchlistRefusal("NSE:RELIANCE")).toBeNull();
  expect(watchlistRefusal("NFO:NIFTY26DEC25600CE"))
    .toBe("A watchlist holds NSE and BSE stocks, and this scan matched a derivatives contract.");
  // A row that names no exchange is a different fact, and gets its own sentence rather than the wrong one.
  expect(watchlistRefusal("RELIANCE"))
    .toBe("This scan row does not name an exchange prod will file a stock under.");
});

/**
 * Prod's `lists` array carries only slots that already hold rows or a saved name, which is why the Watchlist
 * tab fills its bar from `maxLists`. The picker has to name all five the same way or an untouched list - the
 * one a trader most wants - is invisible.
 */
it("offers every list the server allows, named, whether or not it has rows", () => {
  const real = [{ number: 2, count: 7, name: "Momentum" }, { number: 1, count: 0 }];
  expect(watchlistSlots(real, 5)).toEqual([
    { number: 1, count: 0 },
    { number: 2, count: 7, name: "Momentum" },
    { number: 3, count: 0 },
    { number: 4, count: 0 },
    { number: 5, count: 0 },
  ]);
  // No read yet, or a server that states no maximum, offers nothing rather than inventing four lists.
  expect(watchlistSlots(undefined, 0)).toEqual([]);
  expect(watchlistSlots(undefined, Number.NaN)).toEqual([]);
});

it("calls a list what it calls itself, and its number when it has not", () => {
  expect(watchlistLabel({ number: 3, count: 0, name: "Bank plays" })).toBe("Bank plays");
  expect(watchlistLabel({ number: 3, count: 0 })).toBe("Watchlist 3");
  // A name the server sent as spaces is not a name, and printing it would leave a blank tab.
  expect(watchlistLabel({ number: 3, count: 0, name: "   " })).toBe("Watchlist 3");
});

/**
 * Membership is only ever asked of the list this screen actually read. Both halves have to agree: the same
 * symbol on the other exchange is a different row, and a list nobody read is not empty, it is unknown.
 */
it("confirms membership only for the list whose page is in hand", () => {
  const target = { exchange: "NSE", symbol: "RELIANCE" } as const;
  const page = { items: [{ exchange: "BSE", symbol: "RELIANCE" }] } as never;
  expect(holdsInList(page, target)).toBe(false);
  expect(holdsInList({ items: [{ exchange: "NSE", symbol: "RELIANCE" }] } as never, target)).toBe(true);
  expect(holdsInList(undefined, target)).toBe(false);
  expect(holdsInList({ items: [] } as never, target)).toBe(false);
});

/** A slot that exists counts, an empty unnamed filler does not - this is what keeps "New list" reachable. */
it("counts the lists that really exist, not the five the bar shows", () => {
  expect(createdListCount([{ number: 1, count: 4 }, { number: 2, count: 0, name: "Watch" }, { number: 3, count: 0 }]))
    .toBe(2);
  expect(createdListCount([])).toBe(0);
  expect(createdListCount(undefined)).toBe(0);
});

it("asks for the lists when the sheet is opened, never while the screen merely has focus", () => {
  // The metered budget is the reason: one read names all five lists and the Watchlist tab already holds
  // this key, but a scan screen that polled a priced list every two seconds would spend calls on a sheet
  // nobody opened.
  expect(scanner).toContain("enabled: target !== null");
  expect(scanner).toContain("refetchInterval: false");
  expect(scanner).not.toContain("useWatchlist(warmList, { queryKey: queryKeys.watchlist.list(warmList), enabled: focused");
  // The picker is mounted per row, so its per-list knowledge cannot leak from one stock to the next.
  expect(scanner).toContain("{picking !== null && target !== null ? (");
  expect(scanner).toContain("onClose={() => setPicking(null)}");
});

/**
 * The card gained one control and lost nothing: the chart tap, the badge, the close, the session, the
 * timeframe and the candle time are the same rows they were, with the star sitting between the badge and
 * the chevron.
 */
it("adds the star without disturbing what the card already showed", () => {
  expect(scanner).toContain('name={filed ? "star" : "star-outline"}');
  expect(scanner).toContain("hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}");
  expect(scanner).toContain("onPress={() => openChart(signal)}");
  expect(scanner).toContain('<Text style={styles.label}>Candle close</Text>');
  expect(scanner).toContain('<Text style={styles.label}>Session</Text>');
  expect(scanner).toContain('<Text style={styles.label}>Timeframe</Text>');
  expect(scanner).toContain('<Text style={styles.label}>Candle at</Text>');
  // The refusal is printed under the row that asked, and the picker never opens for it.
  expect(scanner).toContain("{note ? <Text style={styles.cardNote}>{note}</Text> : null}");
  expect(scanner).toMatch(/if \(watchlistRefusal\(instrument\)\) \{\s*setAsked[\s\S]{0,120}?setPicking\(null\);/);
  // Where it went is said by name, from the page the server sent, not as a bare tick.
  expect(scanner).toContain("Saved in ${watchlistLabel(");
});

/**
 * A press costs a request only when it names a list, and a list may be offered a removal only where this
 * screen knows the stock sits in it. Prod's add is `ON CONFLICT DO NOTHING`, so a double press is harmless -
 * but claiming to know a list nobody read would be a lie the sheet tells every time it opens.
 */
it("writes to one chosen list and withdraws only from a list it has seen", () => {
  expect(picker).toContain("{ exchange: target.exchange, symbol: target.symbol, list },");
  // `useWatchlist` keeps the previous list's page on screen while the next one loads, so the page states
  // which list it is - asking for list 3 must not lend list 1's members to it.
  expect(picker).toContain("mine.has(number) || (page?.list === number && holdsInList(page, target))");
  expect(picker).toContain('listed ? "Remove" : "Add"');
  // The ceiling is the server's own, and a row never shows "0 of 0 stocks" in its place.
  expect(picker).toContain("${info.count} of ${page.limit} stocks");
  // A refusal stays on the row that earned it, in the server's own words, and the sheet does not close.
  expect(picker).toContain("setRejected({ list, message: error.message })");
  expect(picker).toContain("{rejected?.list === info.number ? (");
  // Creation is offered while a slot is genuinely free, and the new list is written to in the same press.
  expect(picker).toContain("createdListCount(page.lists) < page.maxLists");
  expect(picker).toContain("onWarm(fresh.list);");
  expect(picker).toContain("send(fresh.list);");
  expect(picker).toContain("New list, and put it there");
  // Nothing here reaches an order: the sheet's only mutations are the three list writes prod exposes.
  expect(picker).not.toMatch(/usePlaceOrder|ticket|router\.push\("\/trade/);
});

/**
 * The manager's create button was unreachable: `(tabs)/watchlist.tsx` pads `lists` to the maximum so an
 * empty slot still shows a tab, and the button gated on that padded length, so it read "5 of 5" and never
 * offered a sixth list. Same arithmetic the picker uses, same server field.
 */
it("offers a new list from the manager while the server still has a slot", () => {
  expect(manager).toContain("createdListCount(lists) >= maxLists");
  expect(manager).toContain("${createdListCount(lists)} of ${maxLists}");
  expect(manager).not.toContain("lists.length >= maxLists");
});
