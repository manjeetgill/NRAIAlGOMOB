/**
 * The basket desk's arithmetic, kept out of the screen so it can be tested against prod's real view model.
 *
 * Every number here comes from a row prod already sends or from a price the broker actually stamped. A
 * basket with a leg nobody has priced reports itself as unpriced rather than quietly treating that leg as
 * flat, and the model figures (T+0, POP, greeks) are only asked for when every leg carries a price with
 * the time and spot it was seen at - without those the server has no volatility to invert and answers
 * "unavailable", which is a truer screen than a curve invented locally.
 */

import { QUALITY_WORD, todayIST, type Basket, type BasketLeg, type MarginRequest, type MarginRequestLeg, type OpenPosition, type OptionChainData, type PayoffLeg, type StrategyAnalysisLeg, type StrategyAnalysisRequest } from "./hooks";
import { formatISTDate, formatISTTime, isTodayIST } from "../utils";
import type { QuoteTick } from "./websocket";
import { optionStreamId } from "./account-quotes";

const RUPEE_FORMATTER = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Prod's money in rupees arrives as floats on legs and decimal strings on payoff legs and curves. */
export function rupees(value: number | string | null | undefined, signed = false): string | null {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (parsed === null || parsed === undefined || !Number.isFinite(parsed)) return null;
  const abs = RUPEE_FORMATTER.format(Math.abs(parsed));
  return `${parsed < 0 ? "−" : signed ? "+" : ""}₹${abs}`;
}

/** A timestamp a model can trust must name its offset; a bare local string would be a guess. */
function stamped(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value === "") return null;
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

/** A usable broker price: the book sends null or 0 for a contract it is not currently marking. */
function price(value: number | null | undefined): number | null {
  const parsed = finite(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

/** An expiry as YYYY-MM-DD from either shape the book and the order token use, or null when unreadable. */
export function expiryKey(value: unknown): string | null {
  const text = String(value ?? "").trim().toUpperCase();
  const iso = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(text);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  const written = /^(\d{1,2})[-/ ]([A-Z]{3})[-/ ](\d{4})/.exec(text);
  const month = written ? MONTHS.indexOf(written[2]) : -1;
  return written && month >= 0 ? `${written[3]}-${String(month + 1).padStart(2, "0")}-${written[1].padStart(2, "0")}` : null;
}

/**
 * A 'run' is a live algo run unless the record itself says its money is simulated: prod hard-codes
 * provider "paper" for both scanner and managed paper baskets, while a broker run carries the broker's
 * own provider name.
 */
export const isLiveRun = (basket: Basket): boolean =>
  basket.kind === "run" && basket.provider !== "paper";

/** Real broker money: a named order ticket, a basket grouping broker positions, or a live algo run. */
export const isLiveMoney = (basket: Basket): boolean =>
  basket.kind === "order" || basket.kind === "manual" || isLiveRun(basket);

/** Open baskets only, newest first: a phone desk is about what is held now, not the archive. */
export function openLiveBaskets(baskets: readonly Basket[]): Basket[] {
  return baskets
    .filter(basket => isLiveMoney(basket) && basket.status !== "closed")
    .sort((a, b) => (b.openedAt ?? "").localeCompare(a.openedAt ?? ""));
}

/**
 * Broker positions the desk exits from the order ticket: a named order basket or one made from the book.
 * Their legs ARE the book, so a leg the open-position rows no longer carry has been exited. The web desk's
 * `ticketBasket`, same words, same two kinds - a live algo run's own record is its authority, and the book
 * only marks it.
 */
const ticketBasket = (basket: Basket): boolean => basket.kind === "order" || basket.kind === "manual";

/**
 * How long a freshly opened basket is taken at its own word.
 *
 * The position book the desk compares against is prod's cached snapshot of a broker read, and the read
 * runs a few seconds behind the fill that created it. Without a grace period, a basket this app filled a
 * moment ago could be hidden as exited before its rows reached the book - a vanished order is the one
 * thing a trading screen must never do. Five minutes is far past the snapshot's own age and far short of
 * the days a phantom basket has usually been sitting on the desk.
 */
const FRESH_GRACE_MS = 5 * 60 * 1000;

const justOpened = (basket: Basket): boolean => {
  const openedAt = basket.openedAt ? Date.parse(basket.openedAt) : NaN;
  return Number.isFinite(openedAt) && Date.now() - openedAt < FRESH_GRACE_MS;
};

/**
 * Split the desk's rows into baskets the broker still holds and baskets holding nothing at all.
 *
 * `/v1/baskets` keeps filing a named basket after its legs have been exited at the broker - `status` only
 * moves when this app closes it - so a phone that lists what the route returns shows cards for positions
 * the account no longer has. The web desk does not show them because it repairs each row in the browser
 * first: `withBook` zeroes a ticket leg the open-position book does not carry, and the pane then drops a
 * basket with no open leg and nothing pending. This is that same rule applied before the rows are painted,
 * so one trader sees one book on both screens.
 *
 * `bookAnswered` is the whole safety of it. Only a position book that actually answered - the broker proved
 * the account flat or partial - may hide a ticket basket; after a cold or failed read every row stays,
 * because a book the phone could not read is not evidence that a position is gone. A basket with live
 * orders, one the server still marks as working, or one opened within the grace period is money in motion
 * and is never hidden.
 *
 * The comparison is `bookHolds`, not `sameContract`: hiding a card the trader still needs is the worse
 * failure, so the book may only hide a leg it can actually name.
 */
export function deskList(baskets: readonly Basket[], positions: readonly OpenPosition[], bookAnswered: boolean): {
  listed: Basket[];
  emptied: Basket[];
} {
  const held = positions.filter(row => row.quantity > 0);
  const listed: Basket[] = [];
  const emptied: Basket[] = [];
  for (const basket of baskets) {
    const judged = bookAnswered && ticketBasket(basket) && !justOpened(basket);
    const live = basket.legs.some(leg => leg.pending
      || (leg.quantity > 0 && (!judged || held.some(row => bookHolds(row, leg)))));
    (basket.working || live ? listed : emptied).push(basket);
  }
  return { listed, emptied };
}

/**
 * Whether the phone can name this leg as one exchange option, which is the only kind of row the position
 * book is allowed to contradict. A cash share, a futures month and a hand-made broker label all answer to
 * no contract the book spells this way, so they keep the units they were filed with.
 */
function isNamedOption(leg: BasketLeg): boolean {
  const id = (leg.instrumentId ?? "").trim().toUpperCase();
  if (id.startsWith("INSTRUMENT:") && id.includes(":FO:") && /:(CE|PE)$/.test(id)) return true;
  const parsed = legContract((leg.symbol ?? "").trim().toUpperCase());
  return !!parsed && Number.isFinite(parsed.strike);
}

/**
 * The basket as the broker's own book still backs it, in units.
 *
 * `/v1/baskets` describes the round trip this app filed, and a leg the trader squared off inside ICICI
 * never passes through it - so the card draws wings the account no longer holds, and the adjustment sheet
 * stages lots to close that the broker cannot deliver. This is the same judgement `deskList` already makes
 * about the whole basket, applied leg by leg against the position book the screen holds: a leg keeps what
 * the book can spare for it, its payoff entry is restated at the lots that leaves, and a contract the book
 * names as gone loses its entry. A close this app did record is already netted into these rows, so the two
 * never take the same unit twice.
 *
 * The guards are `deskList`'s, and for the same reason: a book that never answered, a run this app does not
 * own, and a fill that has not reached the cached read yet are not evidence of a close. Neither is a
 * contract this phone cannot spell as an ICICI option - a cash share, a futures month, a hand-made label -
 * which stays exactly as filed rather than being read as flat.
 */
export function narrowToBook(basket: Basket, positions: readonly OpenPosition[], bookAnswered: boolean): Basket {
  // `provider` is the fourth guard: a paper run is this app's own ledger, and ICICI's book says nothing
  // about it, exactly as `withBookMarks` refuses to mark one.
  if (!bookAnswered || basket.provider === "paper" || !ticketBasket(basket) || justOpened(basket)) return basket;
  const rows = positions.filter(row => row.quantity > 0 && row.symbol.trim().toUpperCase() !== "UNAVAILABLE");
  const spare = new Map(rows.map(row => [row, row.quantity] as const));
  const closed = new Map<string, number>();
  const legs = basket.legs.map(leg => {
    if (leg.quantity <= 0) return leg;
    // A working order is money in motion: the book cannot have it yet, so nothing may be taken from it.
    if (leg.pending) return leg;
    const own = (leg.symbol ?? "").trim().toUpperCase();
    if (!isNamedOption(leg)) return leg;
    let claimed = 0;
    for (const row of rows) {
      if (!bookHolds(row, leg)) continue;
      const room = spare.get(row) ?? 0;
      const take = Math.min(room, leg.quantity - claimed);
      spare.set(row, room - take);
      claimed += take;
      if (claimed >= leg.quantity) break;
    }
    if (claimed === leg.quantity) return leg;
    closed.set(own, (closed.get(own) ?? 0) + (leg.quantity - claimed));
    const size = leg.lotSize > 1 ? leg.lotSize : 0;
    return {
      ...leg, quantity: claimed,
      exited: (finite(leg.exited) ?? 0) + (leg.quantity - claimed),
      // Prod's own rule for the same restatement: whole lots, and never a lot the book does not have.
      lots: size ? Math.floor(claimed / size) : leg.lots,
    };
  });
  if (!closed.size) return basket;
  const payoffLegs = basket.payoffLegs.flatMap(item => {
    const symbol = (item.symbol ?? "").trim().toUpperCase();
    if (!closed.has(symbol)) return [item];
    const units = legs.filter(leg => (leg.symbol ?? "").trim().toUpperCase() === symbol)
      .reduce((sum, leg) => sum + Math.max(0, leg.quantity), 0);
    if (units <= 0) return [];
    const size = item.lotSize > 1 ? item.lotSize : 0;
    // Whatever multiplies out to the units the book still holds: whole lots when it divides, and a
    // remainder stated in units at lot size 1 rather than as a fraction of a lot.
    return [size && units % size === 0
      ? { ...item, lots: units / size, lotSize: size }
      : { ...item, lots: units, lotSize: 1 }];
  });
  return { ...basket, legs, payoffLegs };
}

/**
 * The basket's own money, in the two figures the trader decides on: what is booked from exits already on
 * record, and what the open legs are worth at the broker's last price. `unpriced` counts the open legs
 * with no mark, because their absence has to sit beside the total rather than inside it.
 */
export function basketPnl(legs: readonly BasketLeg[], realized: number): {
  booked: number;
  open: number | null;
  unpriced: number;
  total: number | null;
} {
  const booked = Number.isFinite(realized) ? realized : 0;
  let open: number | null = null;
  let unpriced = 0;
  for (const leg of legs) {
    if (!(leg.quantity > 0)) continue;
    const mark = leg.markPrice;
    if (mark === null || mark === undefined || !Number.isFinite(mark) || !Number.isFinite(leg.entryPrice)) {
      unpriced += 1;
      continue;
    }
    const moved = (mark - leg.entryPrice) * leg.quantity * (leg.side === "SELL" ? -1 : 1);
    open = (open ?? 0) + moved;
  }
  return { booked, open, unpriced, total: open === null ? booked : booked + open };
}

/**
 * The four facts that name a contract, read out of the two shapes a basket leg arrives in.
 *
 * An order leg names itself with the token this app places orders with (`NIFTY_20261229_2200_PE`), whose
 * first segment is ICICI's scrip code rather than a contract - prod builds it at
 * `brokers/icici/market_data.py:356` and copies it onto both ticket and manual legs. A leg the phone cannot
 * put into that shape states no contract here, and `expiry` is only ever what the name itself carried.
 */
function legContract(symbol: string): { code: string; strike: number; right: "CE" | "PE"; expiry: string } | null {
  const parsed = /^([A-Z0-9&-]+)_(\d{8})_([\dP]+)_(CE|PE)$/.exec(symbol);
  if (!parsed) return null;
  return {
    code: parsed[1]!,
    strike: Number(parsed[3]!.replace("P", ".")),
    right: parsed[4] as "CE" | "PE",
    expiry: `${parsed[2]!.slice(0, 4)}-${parsed[2]!.slice(4, 6)}-${parsed[2]!.slice(6, 8)}`,
  };
}

/**
 * The same four facts as a book row states them, with `null` for the ones it does not state.
 *
 * `Number(null)` and `Number("")` are both `0`, so reading the strike straight through would turn a row
 * that says nothing about its strike into a row genuinely struck at zero - the number this function's own
 * docstring forbids. Prod forwards `strike_price` only where the broker's row carried it
 * (`services/portfolio.py:264-267`), and a cash row carries neither strike, right nor expiry, so silence is
 * the normal case rather than a malformed one. A stated value that is not a number is silence too.
 */
function rowContract(row: OpenPosition): { code: string; strike: number | null; right: string | null; expiry: string | null } | null {
  const code = row.symbol.trim().toUpperCase();
  if (!code || code === "UNAVAILABLE") return null;
  const stated = String(row.right ?? "").trim().toUpperCase();
  const struck = String(row.strike ?? "").trim();
  const strike = struck === "" ? Number.NaN : Number(struck);
  return {
    code,
    strike: Number.isFinite(strike) ? strike : null,
    right: stated === "" ? null : stated.startsWith("C") ? "CE" : stated.startsWith("P") ? "PE" : stated,
    expiry: expiryKey(row.expiry),
  };
}

/**
 * Finding #8: the complete scrip, not a prefix - "NIFTYIT" must not pass as "NIFTY". In broker codes the
 * scrip is followed by a date digit (HINLEV26DEC...) or nothing, so only a following letter rejects.
 */
function sameScrip(rowCode: string, legCode: string): boolean {
  if (!rowCode.startsWith(legCode)) return false;
  return rowCode.length === legCode.length || !/[A-Z]/.test(rowCode[legCode.length]!);
}

/**
 * Whether a broker open-position row is this basket leg's exact contract.
 *
 * A leg names itself with the order token (HINLEV_20261229_2200_PE) while the position book names the
 * same contract with its stock code plus separate strike, right and expiry, so both shapes have to be
 * read. A looser test - one symbol containing the other - labelled every NIFTY position, at any strike
 * or expiry, with the newest NIFTY basket, which is how a wrong P&L reaches a trader.
 *
 * This is the strict side of the comparison, and it stays strict because `withBookMarks` pays a leg out of
 * the row matched here: a December leg marked with November's money is a wrong number, not a missing one.
 * The desk's list asks the softer question - see `bookHolds`.
 */
export function sameContract(row: OpenPosition, leg: BasketLeg): boolean {
  const rowSymbol = row.symbol.trim().toUpperCase();
  const legSymbol = (leg.symbol ?? "").trim().toUpperCase();
  if (!rowSymbol || rowSymbol === "UNAVAILABLE" || !legSymbol) return false;
  // ICICI places and reports the same code, so an order leg is usually already named identically.
  if (rowSymbol === legSymbol) return true;

  const legC = legContract(legSymbol);
  // Finding #9: a strike either side cannot state as a number is not a match.
  if (!legC || !Number.isFinite(legC.strike)) return false;
  const rowC = rowContract(row);
  // Silence about the strike is not agreement about it: this side hands the row's money to the leg.
  if (!rowC || rowC.strike === null) return false;
  if (!sameScrip(rowC.code, legC.code)) return false;
  if (rowC.right !== legC.right) return false;
  if (rowC.strike !== legC.strike) return false;

  // A row whose date the phone cannot read is not established as this contract.
  return rowC.expiry === legC.expiry;
}

/**
 * Whether the book has a row that could be this leg's contract - the softer test the desk's list uses.
 *
 * Hiding a card is the opposite risk from pricing one, and `deskList`'s own comment calls a vanished
 * position "the one thing a trading screen must never do". So a row that names the same scrip, strike and
 * right but states no date this phone can read is the book being *silent* about that contract, not the
 * book proving it gone.
 *
 * That is the web desk's `matchesBasketLeg` (frontend/nextjs/app/components/orders/executed-baskets.ts:158),
 * which compares the expiry only when both sides state one. Without the same rule here the phone drops
 * every basket whose legs the book cannot name - the desk goes blank while the broker still holds the
 * legs, the Positions tab still lists them and the web desk still shows the card.
 *
 * The strike is held to the same standard as the date, for the same reason: prod forwards `strike_price`
 * only where the broker's row carried it, so a row may name the scrip and the option right and say nothing
 * about the level. Treating that silence as a stated strike - which `Number(null)` does by making it zero -
 * rejects the row and empties the card.
 */
export function bookHolds(row: OpenPosition, leg: BasketLeg): boolean {
  const rowSymbol = row.symbol.trim().toUpperCase();
  const legSymbol = (leg.symbol ?? "").trim().toUpperCase();
  if (!rowSymbol || rowSymbol === "UNAVAILABLE" || !legSymbol) return false;
  if (rowSymbol === legSymbol) return true;

  const legC = legContract(legSymbol);
  if (!legC || !Number.isFinite(legC.strike)) return false;
  const rowC = rowContract(row);
  if (!rowC) return false;
  if (!sameScrip(rowC.code, legC.code)) return false;
  if (rowC.right !== legC.right) return false;
  if (rowC.strike !== null && rowC.strike !== legC.strike) return false;
  return rowC.expiry === null || rowC.expiry === legC.expiry;
}

/**
 * The marks the basket read does not carry.
 *
 * Prod prices a broker-held basket's legs from the open-position book the desk already shows, and leaves
 * `markPrice` empty on those legs, so a card built from `/v1/baskets` alone shows no price for every leg
 * it holds - on the web desk the same join happens in the browser. Only a leg the server left unmarked is
 * filled, only from a broker row that still holds quantity, and never a paper basket's.
 */
export function withBookMarks(baskets: readonly Basket[], positions: readonly OpenPosition[]): {
  baskets: Basket[];
  marked: number;
} {
  const held = positions.filter(row => row.quantity > 0 && price(row.markPrice) !== null);
  if (!held.length) return { baskets: [...baskets], marked: 0 };
  let marked = 0;
  const out = baskets.map(basket => {
    if (basket.provider === "paper") return basket;
    let filled = 0;
    const legs = basket.legs.map(leg => {
      if (!(leg.quantity > 0) || price(leg.markPrice) !== null) return leg;
      const row = held.find(item => sameContract(item, leg));
      if (!row) return leg;
      filled += 1;
      return { ...leg, markPrice: row.markPrice as number };
    });
    marked += filled;
    return filled ? { ...basket, legs } : basket;
  });
  return { baskets: out, marked };
}

/**
 * How many lots of a payoff contract the broker still holds, which is all an adjustment may close.
 *
 * The book row narrows the payoff's own count: a leg shown with fewer lots has been partly exited, and
 * closing the difference would open a fresh position under the name of a close. A row that reports no lots
 * narrows nothing, because `/v1/baskets` fills an order ticket's legs from filled quantity and leaves
 * `lots` at 0 - reading that as "nothing held" zeroes every leg of a basket the account still holds and
 * leaves the adjustment with nothing to stage.
 */
export function heldLots(payoff: number, book: number | null | undefined): number {
  return typeof book === "number" && Number.isFinite(book) && book > 0 ? Math.min(payoff, book) : payoff;
}

/** How the broker's own book labels a right, which is the only form a hand-made basket's leg carries. */
const LABEL_RIGHT: Record<string, "CE" | "PE"> = { CALL: "CE", PUT: "PE", CE: "CE", PE: "PE" };

/** `HINLEV 2360 Put` - the broker's code, then the strike, then the right, and nothing else. */
const LABEL_CONTRACT = /^(?:[A-Z0-9&._-]+\s+)?(\d+(?:\.\d+)?)\s+(CALL|PUT|CE|PE)$/i;

/**
 * The exact contracts a hand-made basket holds, rebuilt from the broker label and the ladder's lot size.
 *
 * `/v1/baskets` maps a manual basket's legs through a model that has no expiry, strike or right, so the card
 * names each leg by the broker's own label ("NIFTY 27000 Put") and reports the held *quantity* where the lot
 * count belongs: prod's rows carry `lots` 910 and `lotSize` 1 for a position of fourteen 65-lot NIFTY puts.
 * Taking either number at face value would stage an adjustment sixty-five times the size of the book, so the
 * contracts are named from the label and the lots from the quantity divided by the lot size the exchange
 * itself reported for that ladder. Anything that does not divide exactly - an unreadable label, a date the
 * ladder cannot be put on, a part-lot holding - is named in `refused` rather than guessed at or dropped: an
 * adjustment that quietly lost a leg would let the trader close a contract the broker does not hold.
 */
export function manualPayoff(basket: Basket, lotSize: number | null | undefined): {
  contracts: PayoffLeg[];
  refused: string[];
} {
  const day = expiryKey(basket.expiry);
  const size = typeof lotSize === "number" && Number.isFinite(lotSize) && lotSize > 0 ? Math.trunc(lotSize) : 0;
  const contracts: PayoffLeg[] = [];
  const refused: string[] = [];
  for (const leg of basket.legs) {
    const quantity = Math.trunc(leg.quantity);
    if (!(quantity > 0)) continue;
    const label = (leg.symbol || leg.instrumentId || "").trim();
    const match = LABEL_CONTRACT.exec(label);
    const right = match ? LABEL_RIGHT[match[2].toUpperCase()] : null;
    const action = leg.side === "BUY" ? "buy" : leg.side === "SELL" ? "sell" : null;
    const strike = match ? Number(match[1]) : NaN;
    if (!match || !right || !Number.isFinite(strike) || strike <= 0) {
      refused.push(`${label || "a leg"}: its broker label names no strike and call or put`);
      continue;
    }
    if (!action) {
      refused.push(`${label}: the desk files it as "${leg.side || "no side"}", which is neither a buy nor a sell`);
      continue;
    }
    if (!day) {
      refused.push(`${label}: the basket names ${basket.expiry || "no expiry"}, which is not a date the ladder can be read for`);
      continue;
    }
    if (!size) {
      refused.push(`${label}: no lot size has been reported for ${basket.underlying} yet`);
      continue;
    }
    if (quantity % size !== 0) {
      refused.push(`${label}: the broker holds ${quantity} contracts, which is not a whole number of ${size}-sized lots`);
      continue;
    }
    contracts.push({
      instrumentId: leg.instrumentId,
      underlying: basket.underlying,
      symbol: label,
      expiry: day,
      strike: String(strike),
      right,
      action,
      lots: quantity / size,
      lotSize: size,
      entryPrice: String(leg.entryPrice ?? ""),
    });
  }
  return { contracts, refused };
}
/**
 * The dates the payoff needs a ladder for. One read per distinct expiry is the whole cost: a basket is
 * built on one date, and a calendar spread needs both of its own dates and nothing else.
 */
export function payoffExpiries(basket: Basket): string[] {
  const days = [...new Set(basket.payoffLegs.map(leg => leg.expiry).filter(Boolean))];
  return (days.length ? days : [basket.expiry]).filter(Boolean).slice(0, 4);
}

/**
 * The name the ladder answers to. A broker-held basket row carries the broker's own code - ICICI names the
 * SENSEX basket `BSESEN` and a stock one `BHAFOR` - while `/v1/option-chain` and the exact contracts both
 * use the canonical one. Asking for the ladder under the row's code answers with nothing at all, which is
 * how a live basket ended up with no curve and no legs to stage.
 */
export function ladderUnderlying(basket: Basket): string {
  return basket.payoffLegs.find(leg => leg.underlying)?.underlying || basket.underlying;
}

/**
 * One leg's current price, taken from the ladder that lists it. The broker's own mark on the basket row
 * is the fallback for the P&L table only - it arrives without a time, and the model refuses a price it
 * cannot date, so pretending otherwise would draw a curve the server never approved.
 *
 * The time is only ever the one the broker put on *this* quote. The ladder's own read time is not it:
 * the model works a leg's remaining maturity from `pricedAt`, so stamping an old trade with a fresh read
 * lengthens the T+0 line's time to expiry and invents a price the server never dated.
 */
function quoteOf(leg: PayoffLeg, chains: readonly (OptionChainData | undefined)[]): {
  price: string;
  pricedAt: string | null;
  quality: string;
  spot: string | null;
} | null {
  const chain = chains.find(item => item?.underlying?.toUpperCase() === leg.underlying?.toUpperCase() && item?.expiry === leg.expiry);
  if (!chain) return null;
  const row = chain.rows.find(item => Number(item.strike) === Number(leg.strike));
  const quote = leg.right === "CE" ? row?.call : row?.put;
  const ltp = Number(quote?.ltp);
  if (!quote || !(ltp > 0)) return null;
  const spotPrice = Number(chain.spot.price);
  return {
    price: ltp.toFixed(2),
    pricedAt: stamped(quote.ltpAt) ?? stamped(quote.quote?.at),
    quality: quote.quote?.quality ?? "unavailable",
    spot: Number.isFinite(spotPrice) && spotPrice > 0 ? spotPrice.toFixed(2) : null,
  };
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** `instrument:v1:NSE:FO:...` - the exchange sits at a fixed offset behind the grammar's own prefix. */
const GRAMMAR = /^instrument:v1:(NSE|BSE):FO:/;

/** Where one leg's price came from: the time the broker stamped it and the state it was stamped in. */
export type LegMark = { contract: string; priceAt: string | null; quality: string };

/** What the model call needs, and - when it cannot be made - the exact reason the screen shows instead. */
export type AnalysisBuild =
  | { body: StrategyAnalysisRequest; margin: MarginRequest | null; marks: LegMark[]; unpriced: [] }
  | { body: null; margin: null; marks: []; unpriced: string[] };

/**
 * The legs are priced off the live ladder, so a basket whose contracts the chain no longer lists is
 * reported rather than drawn: the server model is `extra="forbid"` and 400s on a leg it cannot resolve,
 * which is a better answer than a curve missing a wing.
 */
export function buildAnalysis(basket: Basket, chains: readonly (OptionChainData | undefined)[]): AnalysisBuild {
  const legs = basket.payoffLegs;
  if (!legs.length) return { body: null, margin: null, marks: [], unpriced: ["prod does not know this basket’s contracts exactly"] };
  if (legs.length > 32) return { body: null, margin: null, marks: [], unpriced: ["prod models at most 32 legs in one call"] };

  // The model has one spot axis and no underlying per leg, so a basket built on two indices would be
  // drawn as if both moved together. The web desk refuses the same call; the phone says it in plain words.
  const underlyings = [...new Set(legs.map(leg => leg.underlying).filter(Boolean))];
  if (underlyings.length > 1) {
    return {
      body: null,
      margin: null,
      marks: [],
      unpriced: [`one payoff curve is one index wide, and this basket holds ${underlyings.slice(0, 3).join(", ")}${underlyings.length > 3 ? ", …" : ""}`],
    };
  }

  const answered = chains.filter((chain): chain is OptionChainData => !!chain);
  if (!answered.length) {
    // A date the exchange no longer lists is never asked for, so say which of the two it is: "no ladder
    // read yet" would leave a trader waiting for a curve that cannot exist.
    const dates = payoffExpiries(basket);
    const gone = dates.length > 0 && dates.every(day => ISO.test(day) && day < todayIST());
    return {
      body: null,
      margin: null,
      marks: [],
      unpriced: [gone ? `these legs expired on ${dates[dates.length - 1]}` : `no ladder read for ${legs[0].underlying} yet`],
    };
  }

  const missing: string[] = [];
  const priced: StrategyAnalysisLeg[] = [];
  const marginLegs: MarginRequestLeg[] = [];
  const marks: LegMark[] = [];
  let spot: string | null = null;
  const rate = 0;
  const dividend = 0;

  for (const leg of legs) {
    const quote = quoteOf(leg, answered);
    const strike = Number(leg.strike);
    if (!quote) {
      missing.push(`${leg.underlying} ${leg.strike} ${leg.right}`);
      continue;
    }
    if (!Number.isFinite(strike) || strike <= 0 || !ISO.test(leg.expiry) || !(leg.lots > 0) || !(leg.lotSize > 0)) {
      missing.push(`${leg.underlying} ${leg.strike} ${leg.right} (contract details incomplete)`);
      continue;
    }
    // The exchange is part of the contract identity, not of the leg: BSE index options price differently.
    const exchange = GRAMMAR.exec(leg.instrumentId)?.[1];
    if (exchange !== "NSE" && exchange !== "BSE") {
      missing.push(`${leg.underlying} ${leg.strike} ${leg.right} (exchange unresolved)`);
      continue;
    }
    spot = quote.spot ?? spot;
    priced.push({
      action: leg.action,
      right: leg.right,
      exchange,
      strike: leg.strike,
      expiry: leg.expiry,
      lots: leg.lots,
      lotSize: leg.lotSize,
      price: quote.price,
      entryPrice: leg.entryPrice,
      // Both or neither: a dated price with no underlying to date against leaves the model without the
      // forward it needs, so it declines instead of guessing the spot.
      ...(quote.pricedAt && quote.spot ? { entrySpot: quote.spot, pricedAt: quote.pricedAt } : {}),
    });
    marginLegs.push({
      underlying: leg.underlying,
      exchange,
      action: leg.action,
      right: leg.right,
      strike: leg.strike,
      expiry: leg.expiry,
      lots: leg.lots,
      lotSize: leg.lotSize,
      price: quote.price,
      ...(quote.spot ? { spot: quote.spot } : {}),
    });
    marks.push({ contract: `${leg.underlying} ${leg.strike} ${leg.right}`, priceAt: quote.pricedAt, quality: quote.quality });
  }

  if (missing.length) return { body: null, margin: null, marks: [], unpriced: missing };
  if (!spot) return { body: null, margin: null, marks: [], unpriced: ["no underlying price from the broker yet"] };

  return {
    body: { spot, rate, dividend, legs: priced },
    margin: marginLegs.length <= 8 ? { legs: marginLegs } : null,
    marks,
    unpriced: [],
  };
}

/**
 * What the curve was drawn from, in one line the trader can act on: the oldest price the model was
 * given, the state the broker reported it in, and the fact that the model's own figures never subtract
 * the exit costs. A payoff the owner decides on must say whether it is live money or last close.
 */
export function priceProvenance(marks: readonly LegMark[]): string {
  if (!marks.length) return "";
  const dated = marks.filter(mark => mark.priceAt).map(mark => ({ at: Date.parse(mark.priceAt as string), iso: mark.priceAt as string }));
  const state = [...new Set(marks.map(mark => mark.quality))];
  const word = state.length === 1 ? QUALITY_WORD[state[0]] ?? state[0] : "mixed prices";
  const charges = "excludes exit charges";
  if (!dated.length) return `no leg price carries a time · the model assumes the spot right now · ${charges}`;
  const oldest = dated.reduce((best, mark) => (mark.at < best.at ? mark : best));
  // A clock time alone would let last week's close read like this minute, so an older print carries its day.
  const when = `${isTodayIST(oldest.iso) ? "" : `${formatISTDate(oldest.iso)} `}${formatISTTime(oldest.iso)}`;
  const undated = marks.length - dated.length;
  return `priced ${when} IST · ${word}${undated ? ` · ${undated} leg${undated === 1 ? " has" : "s have"} no recorded time` : ""} · ${charges}`;
}
/**
 * The two curves the chart draws, paired with their strikes, plus where the basket sits right now.
 * `today` is absent whenever the model could not calibrate, and the screen says so rather than passing
 * the expiry line off as a current value.
 *
 * `booked` is the money the already-exited units of this basket made. The model curves only what is still
 * open, so without the shift the chart and the Total P&L above it are two different answers to the same
 * question; adding it makes the line the trader reads be the whole basket's outcome.
 */
export function curves(analysis: {
  spot: string;
  curve: { spots: number[]; expiry: number[] | null; today: number[] | null };
}, booked = 0): { spots: number[]; expiry: number[] | null; today: number[] | null; atSpot: number | null; atSpotToday: number | null } | null {
  const spots = analysis.curve.spots ?? [];
  if (spots.length < 3) return null;
  const now = Number(analysis.spot);
  const move = (values: number[] | null): number[] | null => (values ? values.map(value => value + booked) : null);
  const at = (values: number[] | null): number | null => {
    const value = valueAt(spots, values, now);
    return value === null ? null : value + booked;
  };
  return {
    spots,
    expiry: move(analysis.curve.expiry),
    today: move(analysis.curve.today),
    atSpot: at(analysis.curve.expiry),
    atSpotToday: at(analysis.curve.today),
  };
}

/**
 * The curve is sampled on a grid, so the trader's own number is read between the samples rather than
 * from whichever sample happens to be nearest - a 20-point grid would otherwise be worth thousands.
 */
export function valueAt(spots: readonly number[], values: readonly number[] | null | undefined, spot: number): number | null {
  if (!values || values.length !== spots.length || !Number.isFinite(spot)) return null;
  if (spot <= spots[0]) return finite(values[0]);
  if (spot >= spots[spots.length - 1]) return finite(values[values.length - 1]);
  for (let i = 1; i < spots.length; i += 1) {
    if (spots[i] < spot) continue;
    const span = spots[i] - spots[i - 1];
    if (span <= 0) return finite(values[i]);
    const ratio = (spot - spots[i - 1]) / span;
    const from = values[i - 1];
    const to = values[i];
    return Number.isFinite(from) && Number.isFinite(to) ? from + (to - from) * ratio : null;
  }
  return null;
}

function finite(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The spot levels where a gridded curve crosses a level, read between the samples rather than nearest.
 *  Finding #4: Also searches the linear tails beyond the first and last grid points, where the payoff
 *  continues as a straight line — a long call at strike 100 with premium 10 breaks even at 110, which
 *  may lie beyond the last displayed grid point. */
function crossedAt(spots: readonly number[], values: readonly number[], level: number): number[] {
  const out: number[] = [];
  // Left tail: the payoff is linear before the first sample. If the first two samples straddle the level,
  // the crossing may lie to the left of spots[0].
  const fromLeft = values[0]! - level;
  const toLeft = values[1]! - level;
  if (Number.isFinite(fromLeft) && Number.isFinite(toLeft) && fromLeft !== 0 && fromLeft * toLeft < 0) {
    const span = spots[1]! - spots[0]!;
    if (span > 0) {
      const crossing = spots[0]! + (span * -fromLeft) / (toLeft - fromLeft);
      if (crossing < spots[0]!) out.push(crossing);
    }
  }
  // Interior segments.
  for (let i = 1; i < spots.length; i += 1) {
    const from = values[i - 1]! - level;
    const to = values[i]! - level;
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    if (from === 0) out.push(spots[i - 1]!);
    else if (from * to < 0) out.push(spots[i - 1]! + ((spots[i]! - spots[i - 1]!) * -from) / (to - from));
  }
  // Right tail: the payoff is linear after the last sample. If the last two samples straddle the level,
  // the crossing may lie beyond spots[last].
  const n = spots.length;
  const fromRight = values[n - 2]! - level;
  const toRight = values[n - 1]! - level;
  if (Number.isFinite(fromRight) && Number.isFinite(toRight) && toRight !== 0 && fromRight * toRight < 0) {
    const span = spots[n - 1]! - spots[n - 2]!;
    if (span > 0) {
      const crossing = spots[n - 1]! + (span * -toRight) / (toRight - fromRight);
      if (crossing > spots[n - 1]!) out.push(crossing);
    }
  }
  return [...new Set(out.map(value => Math.round(value * 100) / 100))];
}

/** The exact expiry payoff of a held basket, sampled on the phone's own grid. */
export interface HeldPayoff {
  spots: number[];
  values: number[];
  breakEvens: number[];
  /** Rupees paid to put the open units on (positive) or received for them (negative), at their entry premiums. */
  netDebit: number;
  /** Best and worst at expiry, or null when the curve keeps running off the edge of the book. */
  max: number | null;
  min: number | null;
  legs: number;
}

/**
 * The payoff at expiry of exactly what the broker holds, from the leg table alone.
 *
 * A bought leg pays its premium and takes intrinsic back; a sold leg keeps its premium and owes the
 * intrinsic. Both are arithmetic on numbers `/v1/baskets` already sent - strike, right, side, entry
 * premium, lots, lot size - so this line needs no ladder, no implied volatility and no model call, and it
 * is on screen the moment the basket opens. The server's model then adds the T+0 line to the same card.
 *
 * Outside the outer strikes the payoff is one straight line, so a grid that spans the held strikes plus
 * five steps each side carries every kink, and its zero crossings are the true break-evens. A tail still
 * climbing at the edge is reported as unlimited rather than as the last sample, which would be a number
 * the trader could mistake for the most the basket can make.
 *
 * `booked` is the money the already-exited units made: the trader decides on the whole trade, so the line
 * is drawn from the same total the card above it prints.
 */
export function heldPayoff(basket: Basket, booked = 0): HeldPayoff | null {
  if (!basket.payoffLegs.length) return null;

  // Finding #10: Validate the same single-underlying and single-expiry constraints buildAnalysis enforces.
  // Return no exact local curve when either constraint is violated.
  const underlyings = [...new Set(basket.payoffLegs.map(leg => leg.underlying).filter(Boolean))];
  const expiries = [...new Set(basket.payoffLegs.map(leg => leg.expiry).filter(Boolean))];
  if (underlyings.length > 1 || expiries.length > 1) return null;

  // Finding #6: Reconcile quantities using the exact held contract. A fully exited leg must contribute
  // no remaining intrinsic value. `quantity` is the units the row still holds - `exited` is the units
  // already closed beside it, and `lots` is the remainder, so the three are never combined. One contract
  // can arrive as several fills, so the rows are summed rather than the last one winning.
  const heldQtyMap = new Map<string, number>();
  for (const leg of basket.legs) {
    const key = (leg.instrumentId || leg.symbol || "").trim().toUpperCase();
    if (!key) continue;
    heldQtyMap.set(key, (heldQtyMap.get(key) ?? 0) + Math.max(0, leg.quantity));
  }

  const lines = basket.payoffLegs.map(leg => {
    const payoffQty = leg.lots * leg.lotSize;
    const heldQty = heldQtyMap.get((leg.instrumentId || leg.symbol || "").trim().toUpperCase());
    // Use the smaller of payoff-record quantity and broker-held quantity, so a fully exited leg contributes zero.
    const qty = (heldQty !== undefined && heldQty >= 0) ? Math.min(payoffQty, heldQty) : payoffQty;
    return {
      strike: Number(leg.strike),
      right: leg.right,
      sign: leg.action === "buy" ? 1 : -1,
      premium: Number(leg.entryPrice),
      qty,
    };
  });
  if (!lines.length || lines.some(leg => !Number.isFinite(leg.strike) || !(leg.premium > 0) || !(leg.qty > 0))) return null;

  const strikes = [...new Set(lines.map(leg => leg.strike))].sort((a, b) => a - b);
  const gaps = strikes.slice(1).map((strike, index) => strike - strikes[index]!).filter(gap => gap > 0);
  const step = gaps.length ? Math.min(...gaps) : Math.max(1, Math.round(strikes[0]! * 0.01));
  const low = Math.max(step, strikes[0]! - 5 * step);
  const high = strikes[strikes.length - 1]! + 5 * step;
  // Uniform samples for the shape, then every held strike as an anchor, so no kink falls between samples.
  const spots = [...new Set([
    ...Array.from({ length: 41 }, (_, index) => low + ((high - low) * index) / 40),
    ...strikes,
  ])].sort((a, b) => a - b).map(value => Math.round(value * 100) / 100);
  const values = spots.map(spot =>
    lines.reduce((sum, leg) => sum + leg.sign * ((leg.right === "CE" ? Math.max(spot - leg.strike, 0) : Math.max(leg.strike - spot, 0)) - leg.premium) * leg.qty, 0) + booked);

  // Half a paisa sits far below the smallest real slope over one step (a step times a lot) and far above
  // the rounding noise of decimal premiums multiplied out by a lot size.
  const FLAT = 0.005;
  const left = values[1]! - values[0]!;
  const right = values[values.length - 1]! - values[values.length - 2]!;

  // Finding #11: Treat spot zero as the finite lower bound for put payoff calculations.
  // The right tail: if slope is non-flat, the curve keeps running in that direction.
  const rightUnboundedProfit = right > FLAT;
  const rightUnboundedLoss = right < -FLAT;
  // The left tail: calculate the actual value at spot zero (the finite lower bound for puts).
  const valueAtZero = lines.reduce((sum, leg) => {
    const intrinsicAtZero = leg.right === "PE" ? leg.strike : 0;
    return sum + leg.sign * (intrinsicAtZero - leg.premium) * leg.qty;
  }, 0) + booked;
  // If the left edge is climbing (left > FLAT), the value increases toward the interior — bounded above on this side.
  // If the left edge is falling (left < -FLAT), the value at the leftmost sample is higher than at zero — bounded below.
  // The left tail is only "unbounded" if the value at zero would exceed the interior max/min.
  const leftUnboundedProfit = left < -FLAT && valueAtZero > Math.max(...values);
  const leftUnboundedLoss = left > FLAT && valueAtZero < Math.min(...values);

  const unboundedProfit = rightUnboundedProfit || leftUnboundedProfit;
  const unboundedLoss = rightUnboundedLoss || leftUnboundedLoss;

  return {
    spots,
    values,
    breakEvens: crossedAt(spots, values, 0),
    netDebit: lines.reduce((sum, leg) => sum + leg.sign * leg.premium * leg.qty, 0),
    max: unboundedProfit ? null : Math.max(...values),
    min: unboundedLoss ? null : Math.min(...values),
    legs: lines.length,
  };
}

/**
 * Everything the figures row prints, resolved to text or to the server's own reason. A label is never
 * paired with a blank: `Unavailable` only appears with the words prod gave for why.
 *
 * `basketExpiry` is the date the curve was drawn for, which the phone already read off the legs. Prod
 * leaves `settlement` empty for a single-expiry basket, and "expires at the basket's own date" would be
 * a placeholder in front of a trader who can see the date on the card above it.
 *
 * `booked` shifts the limits and the break-evens onto the whole basket, because the trader is deciding on
 * the trade they are in, not on the half of it that is still open.
 */
export function payoffFigures(analysis: {
  expiry: { available: boolean; reason?: string; maxProfit?: string | null; maxProfitUnbounded?: boolean;
    maxLoss?: string | null; maxLossUnbounded?: boolean; breakevens?: string[]; netDebit?: string;
    basis?: string; settlement?: string };
  curve?: { spots: number[]; expiry: number[] | null } | null;
  pop: { available: true; value: number; basis: string } | { available: false; reason: string };
  greeks: { available: true; delta: number; theta: number; vega: number; gamma: number; ivPct: number } | { available: false; reason: string };
  assumptions: { ratePct: number; dividendPct: number };
}, basketExpiry: string | null = null, booked = 0): Record<string, string> {
  const { expiry, pop, greeks } = analysis;
  const debit = Number(expiry.netDebit);
  // Finding #5: Treat null and blank values as unknown before parsing. Number(null) is 0, which would
  // silently add booked P&L to a zero limit and print a wrong number. Only finite limits get the shift.
  const limit = (value: string | null | undefined) => {
    if (value === null || value === undefined || String(value).trim() === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? rupees(parsed + booked) : null;
  };
  // The server's roots are for the open half alone; once the exited money is added the whole basket
  // breaks even where the open curve reaches the negative of it.
  const breakEvens = booked && analysis.curve?.expiry
    ? crossedAt(analysis.curve.spots, analysis.curve.expiry, -booked)
    : (expiry.breakevens ?? []).map(value => Number(value)).filter(Number.isFinite);
  const until = expiry.settlement ?? basketExpiry;
  return {
    horizon: expiry.basis === "front-expiry"
      ? `Front expiry · settles ${until ?? "the earlier date"}`
      : until ? `Expires ${until}` : "Expires at the basket’s own date",
    maxProfit: !expiry.available ? expiry.reason ?? "The server could not price this basket’s limits"
      : expiry.maxProfitUnbounded ? "Unlimited" : limit(expiry.maxProfit) ?? "Not stated by the server",
    maxLoss: !expiry.available ? expiry.reason ?? "The server could not price this basket’s limits"
      : expiry.maxLossUnbounded ? "Unlimited - one side is naked" : limit(expiry.maxLoss) ?? "Not stated by the server",
    pop: pop.available === false ? pop.reason
      : `${(pop.value * 100).toFixed(2)}% · ${pop.basis}${booked ? " · open legs" : ""}`,
    net: Number.isFinite(debit)
      ? `${debit < 0 ? "Net credit" : "Net debit"} ${rupees(Math.abs(debit))}`
      : "The server sent no net cost for these legs",
    breakEvens: breakEvens.length
      ? breakEvens.slice(0, 4).map(value => value.toLocaleString("en-IN", { maximumFractionDigits: 2 })).join("  ·  ")
      : "None inside the range the curve was drawn over",
    greeks: greeks.available === false ? greeks.reason
      : `Δ ${greeks.delta.toFixed(2)}  ·  Γ ${greeks.gamma.toFixed(4)}  ·  Θ ${greeks.theta.toFixed(2)}/day  ·  Vega ${greeks.vega.toFixed(2)}  ·  IV ${greeks.ivPct.toFixed(1)}%`,
  };
}

/** The mark a leg is worth right now, for the legs table: a closed leg shows its booked exit, not a mark. */
export function legValue(leg: BasketLeg): { price: number | null; label: string } {
  if (leg.quantity <= 0) {
    return {
      price: finite(leg.exitPrice),
      label: leg.exitSource === "Broker trade book" ? "broker book"
        : leg.exitSource === "Recorded by you" ? "you recorded"
        : leg.exitSource ? leg.exitSource : "on record",
    };
  }
  if (leg.pending) return { price: finite(leg.markPrice), label: "order still working" };
  return { price: finite(leg.markPrice), label: "current price" };
}

/** How much of a leg was already closed, so a partly exited leg can say "85 of 170". */
export const closedUnits = (leg: BasketLeg): number => (Number.isFinite(leg.exited) && leg.exited > 0 ? leg.exited : 0);

/**
 * Resolves the canonical instrument ID for a basket leg, allowing WebSocket subscriptions
 * even if leg.instrumentId is an order token (e.g. NIFTY_20261201_25000_PE) or broker symbol.
 */
export function canonicalLegInstrumentId(leg: BasketLeg, basket?: Basket): string | null {
  if (leg.instrumentId && leg.instrumentId.startsWith("instrument:v1:")) {
    return leg.instrumentId;
  }
  // Only an exact identity counts: substring matches against other legs (strike "2500" inside "25000",
  // or an empty symbol matching every id) priced a leg off another contract.
  // Parse order token format: e.g. HINLEV_20261229_2200_PE or NIFTY_20261201_25000_PE
  const sym = (leg.symbol ?? leg.instrumentId ?? "").trim().toUpperCase();
  const parsed = /^([A-Z0-9&-]+)_(\d{8})_([\dP]+)_(CE|PE)$/.exec(sym);
  if (parsed) {
    const underlying = parsed[1]!;
    const isoDate = `${parsed[2]!.slice(0, 4)}-${parsed[2]!.slice(4, 6)}-${parsed[2]!.slice(6, 8)}`;
    const strike = parsed[3]!.replace("P", ".");
    const right = parsed[4]!;
    const venue = leg.exchange === "BSE" ? "BSE" : "NSE";
    return optionStreamId(venue, underlying, isoDate, strike, right);
  }
  return null;
}

/** The open legs' canonical ids, the ones the live price socket can stream. */
export function basketStreamIds(baskets: readonly Basket[]): string[] {
  const ids = new Set<string>();
  for (const basket of baskets) {
    if (basket.provider === "paper") continue;
    for (const leg of basket.legs) {
      if (leg.quantity > 0) {
        const canonical = canonicalLegInstrumentId(leg, basket);
        if (canonical) ids.add(canonical);
      }
    }
  }
  return [...ids].sort();
}

/**
 * Open legs marked from the live price socket between /v1/baskets reads. Only a tick the server calls
 * fresh replaces the mark, so a quiet socket never turns an old price into a live-looking one; every
 * figure (leg P&L, basket P&L, the desk totals) is computed from `markPrice`, so they all move together.
 */
export function withStreamMarks(baskets: readonly Basket[], ticks: readonly QuoteTick[]): Basket[] {
  const fresh = new Map<string, number>();
  for (const tick of ticks) {
    if (tick.fresh && tick.price > 0) fresh.set(tick.id, tick.price);
  }
  if (!fresh.size) return [...baskets];
  return baskets.map(basket => {
    if (basket.provider === "paper") return basket;
    let changed = false;
    const legs = basket.legs.map(leg => {
      if (leg.quantity <= 0) return leg;
      const canonical = canonicalLegInstrumentId(leg, basket);
      const live = (canonical ? fresh.get(canonical) : undefined) ?? fresh.get(leg.instrumentId);
      if (live === undefined || live === leg.markPrice) return leg;
      changed = true;
      return { ...leg, markPrice: live };
    });
    return changed ? { ...basket, legs } : basket;
  });
}
