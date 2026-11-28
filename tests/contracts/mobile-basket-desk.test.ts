import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  basketPnl,
  bookHolds,
  buildAnalysis,
  closedUnits,
  curves,
  deskList,
  expiryKey,
  heldPayoff,
  heldLots,
  isLiveMoney,
  isLiveRun,
  ladderUnderlying,
  legValue,
  manualPayoff,
  openLiveBaskets,
  payoffExpiries,
  payoffFigures,
  priceProvenance,
  rupees,
  sameContract,
  valueAt,
  withBookMarks,
} from "../../packages/shared/src/api/basket-desk.ts";

const root = resolve(__dirname, "../..");

/** A leg as BasketLegOut sends it: `quantity` is what remains, and the mark arrives without a time. */
function brokerLeg(over: Record<string, unknown> = {}) {
  return {
    instrumentId: "instrument:v1:NSE:FO:NIFTY:CE:2026-11-27:25600:CE",
    symbol: "NIFTY26NOV25600CE",
    exchange: "NSE",
    product: "OPTIONS",
    side: "SELL",
    quantity: 65,
    entryPrice: 96.5,
    exitPrice: null,
    markPrice: 71.05,
    lots: 1,
    lotSize: 65,
    role: "short",
    exited: 0,
    bookedPnl: null,
    pending: false,
    exitSource: null,
    exitAt: null,
    exitNote: null,
    bookedBasis: null,
    ...over,
  };
}

/** A contract as PayoffLeg sends it, which is the only row carrying strike, right and expiry. */
function contract(over: Record<string, unknown> = {}) {
  return {
    instrumentId: "instrument:v1:NSE:FO:NIFTY:CE:2026-11-27:25600:CE",
    underlying: "NIFTY",
    symbol: "NIFTY26NOV25600CE",
    expiry: "2026-11-27",
    strike: "25600",
    right: "CE",
    action: "sell",
    lots: 1,
    lotSize: 65,
    entryPrice: "96.50",
    ...over,
  };
}

function deskBasket(over: Record<string, unknown> = {}) {
  return {
    id: "b1",
    name: "NIFTY SHORT STRADDLE",
    kind: "order",
    sourceRef: null,
    underlying: "NIFTY",
    expiry: "2026-11-27",
    spot: 25418.35,
    tau: 0.02,
    legs: [],
    margin: 0,
    account: "9231",
    provider: "icici",
    attribution: "linked by its order",
    realized: 0,
    status: "open",
    working: null,
    tags: [],
    openedAt: "2026-11-24T10:00:00+05:30",
    closedAt: null,
    payoffLegs: [],
    warnings: [],
    charges: null,
    ...over,
  };
}

function ladder(over: Record<string, unknown> = {}) {
  return {
    underlying: "NIFTY",
    expiry: "2026-11-27",
    expiries: ["2026-11-27", "2026-12-01"],
    lotSize: 65,
    spot: { price: "25418.35", quality: "live", at: "2026-11-24T14:52:03+05:30" },
    atTheMoneyStrike: "25600",
    rows: [
      {
        strike: "25600",
        isAtTheMoney: true,
        call: {
          symbol: "NIFTY26NOV25600CE",
          order: null,
          instrumentId: "instrument:v1:NSE:FO:NIFTY:CE:2026-11-27:25600:CE",
          ltp: "96.55",
          bid: "96.40",
          ask: "96.70",
          iv: 0.13,
          delta: 0.48,
          oi: 1200,
          oiChangePct: null,
          volume: 340,
          ltpAt: "2026-11-24T14:52:01+05:30",
          quote: { at: "2026-11-24T14:52:01+05:30", quality: "live" },
        },
        put: null,
      },
      {
        strike: "25200",
        isAtTheMoney: false,
        call: null,
        put: {
          symbol: "NIFTY26NOV25200PE",
          order: null,
          instrumentId: "instrument:v1:NSE:FO:NIFTY:PE:2026-11-27:25200:PE",
          ltp: "88.10",
          bid: "87.90",
          ask: "88.35",
          iv: 0.14,
          delta: -0.42,
          oi: 900,
          oiChangePct: null,
          volume: 210,
          ltpAt: "2026-11-24T14:52:02+05:30",
          quote: { at: "2026-11-24T14:52:02+05:30", quality: "live" },
        },
      },
    ],
    marketOpen: true,
    basis: "ICICI Breeze live",
    provider: "icici",
    asOf: "2026-11-24T14:52:03+05:30",
    ...over,
  };
}

/** A broker open-position row, as the Positions book maps it from ICICI's own columns. */
function bookRow(over: Record<string, unknown> = {}) {
  return {
    symbol: "NIFTY26NOV25600CE",
    side: "SELL",
    quantity: 65,
    entryPrice: 96.5,
    markPrice: 71.05,
    unrealizedPnl: 1654.25,
    broker: "icici",
    account: "9231",
    product: "MIS",
    exchange: "NFO",
    expiry: "2026-11-27",
    strike: "25600",
    right: "CE",
    ...over,
  };
}

it("lists only baskets holding real broker money, and never a closed one", () => {
  const rows = [
    deskBasket({ id: "paper-kind", kind: "paper" }),
    deskBasket({ id: "paper-run", kind: "run", provider: "paper" }),
    deskBasket({ id: "live-run", kind: "run", provider: "icici" }),
    deskBasket({ id: "manual", kind: "manual" }),
    deskBasket({ id: "ticket", kind: "order" }),
    deskBasket({ id: "done", kind: "order", status: "closed" }),
  ];
  // Ordering is the next case's business; here only membership matters, so the comparison ignores it.
  expect(openLiveBaskets(rows).map(basket => basket.id).sort()).toEqual(["live-run", "manual", "ticket"]);
  expect(isLiveMoney(rows[0])).toBe(false);
  expect(isLiveRun(rows[1])).toBe(false);
  expect(isLiveRun(rows[2])).toBe(true);
});

it("sorts the desk by the day the basket was opened, newest first", () => {
  const rows = [
    deskBasket({ id: "old", openedAt: "2026-11-20T09:20:00+05:30" }),
    deskBasket({ id: "new", openedAt: "2026-11-24T09:20:00+05:30" }),
    deskBasket({ id: "undated", openedAt: null }),
  ];
  expect(openLiveBaskets(rows).map(basket => basket.id)).toEqual(["new", "old", "undated"]);
});

it("lists a ticket basket only while the broker's book still holds its legs", () => {
  const exited = deskBasket({ id: "exited", name: "NIFTY STRADDLE", legs: [brokerLeg()] });
  const rows = (baskets: unknown[]) => baskets as Parameters<typeof deskList>[0];
  const book = (positions: unknown[]) => positions as Parameters<typeof deskList>[1];
  // The book answered and carries nothing: the legs were bought back, and prod's basket row simply has
  // not caught up. The web desk already hides this card; the phone now agrees instead of showing a
  // position the account no longer has.
  expect(deskList(rows([exited]), book([]), true)).toEqual({ listed: [], emptied: [exited] });
  // The same row, with the contract still in the book, stays on the desk.
  expect(deskList(rows([exited]), book([bookRow()]), true).listed.map(basket => basket.id)).toEqual(["exited"]);
  // One leg held is enough: a partially closed basket is still money on the table.
  const spread = deskBasket({ id: "spread", legs: [brokerLeg(), brokerLeg({ symbol: "NIFTY26NOV25400PE" })] });
  expect(deskList(rows([spread]), book([bookRow()]), true).listed.map(basket => basket.id)).toEqual(["spread"]);
});

it("gives a basket it just filled time to reach the position book", () => {
  // The book the desk compares against is a cached broker read that runs seconds behind the fill, so a
  // ticket that went off minutes ago must not be called exited before its rows arrive.
  const fresh = deskBasket({ id: "fresh", openedAt: new Date(Date.now() - 40_000).toISOString(), legs: [brokerLeg()] });
  expect(deskList([fresh] as Parameters<typeof deskList>[0], [] as Parameters<typeof deskList>[1], true).listed)
    .toEqual([fresh]);
  // Past the grace period the same record is judged like any other, which is how a phantom basket leaves.
  const aged = deskBasket({ id: "aged", openedAt: new Date(Date.now() - 6 * 60_000).toISOString(), legs: [brokerLeg()] });
  expect(deskList([aged] as Parameters<typeof deskList>[0], [] as Parameters<typeof deskList>[1], true).emptied)
    .toEqual([aged]);
});

it("will not hide a basket on a position book that never answered", () => {
  const exited = deskBasket({ id: "exited", legs: [brokerLeg()] });
  // `answered` false is a cold, failed or unreadable read. Empty rows from that are not proof of an exit,
  // so the card stays rather than vanishing on a server hiccup.
  const blind = deskList(
    [exited] as Parameters<typeof deskList>[0],
    [] as Parameters<typeof deskList>[1],
    false,
  );
  expect(blind.listed.map(basket => basket.id)).toEqual(["exited"]);
  expect(blind.emptied).toEqual([]);
});

it("keeps a basket the moment money is still in motion", () => {
  // A leg with an order riding on it is a position the broker has not finished moving, whatever the book
  // row says this second.
  const pending = deskBasket({ id: "pending", legs: [brokerLeg({ pending: true })] });
  // Same for a live algo run the server still marks working.
  const working = deskBasket({ id: "working", legs: [brokerLeg()], working: { label: "1 order open", filled: 0, total: 1 } });
  const listed = deskList(
    [pending, working] as Parameters<typeof deskList>[0],
    [] as Parameters<typeof deskList>[1],
    true,
  );
  expect(listed.listed.map(basket => basket.id)).toEqual(["pending", "working"]);
  expect(listed.emptied).toEqual([]);
});

it("reads a run's own record for what it holds, and the book only for a ticket basket", () => {
  // An algo run's legs are what its durable record says, so an empty book does not flatten it - the web
  // desk's `withBook` zeroes only order and manual rows.
  const run = deskBasket({ id: "run", kind: "run", provider: "icici", legs: [brokerLeg()] });
  expect(deskList([run] as Parameters<typeof deskList>[0], [] as Parameters<typeof deskList>[1], true).listed)
    .toEqual([run]);
  // A run whose own record shows nothing left is a finished one, and it comes off the desk without the
  // book being asked.
  const done = deskBasket({ id: "done", kind: "run", provider: "icici", legs: [brokerLeg({ quantity: 0, exited: 65 })] });
  const split = deskList(
    [run, done] as Parameters<typeof deskList>[0],
    [] as Parameters<typeof deskList>[1],
    false,
  );
  expect(split.listed.map(basket => basket.id)).toEqual(["run"]);
  expect(split.emptied.map(basket => basket.id)).toEqual(["done"]);
});

it("recognises a held contract by its token, not only by the broker's own code", () => {
  // The order-token shape (UNDERLYING_YYYYMMDD_STRIKE_RIGHT) beside the book row that embeds the same
  // contract as ICICI writes it, so a basket named from a ticket is not hidden as exited.
  const token = deskBasket({ id: "token", legs: [brokerLeg({ symbol: "NIFTY_20261127_25600_CE" })] });
  const listed = deskList([token] as Parameters<typeof deskList>[0], [bookRow()] as Parameters<typeof deskList>[1], true);
  expect(listed.listed.map(basket => basket.id)).toEqual(["token"]);
  // A different strike in the book is not this contract, so no match still empties the basket.
  const flat = deskList(
    [token] as Parameters<typeof deskList>[0],
    [bookRow({ symbol: "NIFTY26NOV25800CE", strike: "25800" })] as Parameters<typeof deskList>[1],
    true,
  );
  expect(flat.emptied.map(basket => basket.id)).toEqual(["token"]);
});

it("keeps a basket the book cannot name rather than blanking the desk", () => {
  // Breeze names an option position by its scrip in `stock_code` and by three further fields, and prod
  // forwards one only where the broker's row actually carried it (backend services/portfolio.py:264-267).
  // So a row that states the contract's strike and right but no date the phone can read is the book being
  // silent about the leg, not the book proving it gone - and silence may only ever keep a card. The web
  // desk already reads it that way (matchesBasketLeg compares expiries only when both sides state one),
  // and a phone that hides instead shows an empty desk while the broker still holds the legs.
  const token = deskBasket({ id: "token", legs: [brokerLeg({ symbol: "NIFTY_20261127_25600_CE" })] });
  const undated = bookRow({ symbol: "NIFTY", strike: "25600.00", right: "Call", expiry: null });
  const kept = deskList(
    [token] as Parameters<typeof deskList>[0],
    [undated] as Parameters<typeof deskList>[1],
    true,
  );
  expect(kept.listed.map(basket => basket.id)).toEqual(["token"]);
  expect(kept.emptied).toEqual([]);

  // The same row is still refused as a price, because a mark is a number and not a card.
  const unpriced = withBookMarks(
    [deskBasket({ legs: [brokerLeg({ symbol: "NIFTY_20261127_25600_CE", markPrice: null })] })] as Parameters<typeof withBookMarks>[0],
    [undated] as Parameters<typeof withBookMarks>[1],
  );
  expect(unpriced.marked).toBe(0);
  expect(unpriced.baskets[0].legs[0].markPrice).toBeNull();

  // Being silent about the date is not the same as naming a different contract: the book holding the scrip
  // at another strike is still the exit this rule was written for.
  const otherStrike = deskList(
    [token] as Parameters<typeof deskList>[0],
    [bookRow({ symbol: "NIFTY", strike: "25800", right: "Call", expiry: null })] as Parameters<typeof deskList>[1],
    true,
  );
  expect(otherStrike.emptied.map(basket => basket.id)).toEqual(["token"]);
  // Nor is a date the row does state and that disagrees with the leg.
  const otherDate = deskList(
    [token] as Parameters<typeof deskList>[0],
    [bookRow({ symbol: "NIFTY", strike: "25600", right: "Call", expiry: "2026-12-31" })] as Parameters<typeof deskList>[1],
    true,
  );
  expect(otherDate.emptied.map(basket => basket.id)).toEqual(["token"]);
});

/**
 * What the level tests below assert is a sign, not a number: prod forwards `strike_price` only where the
 * broker's own row carried it (backend services/portfolio.py:264-267), so an option position can arrive
 * with the strike blank, and the phone's job is to say "the book did not tell me" rather than "the book
 * told me zero". Casting once, here, keeps every case below honest about which field it is talking about.
 */
const asRow = (over: Record<string, unknown>) => bookRow(over) as Parameters<typeof bookHolds>[0];
const asLeg = (over: Record<string, unknown> = {}) => brokerLeg(over) as Parameters<typeof bookHolds>[1];

/** The leg the desk asks about: named by its order token, so only the four fields can identify it. */
const tokenLeg = () => asLeg({ symbol: "NIFTY_20261127_25600_CE" });

/**
 * `Number(null)` is `0`, and so are `Number("")`, a run of spaces and `Number("not a number")`. Read
 * through as a stated strike, all four fabricate a contract at the bottom of the chain, which the phone
 * then refuses as "not this leg" - the exact blank-the-desk move PR #56 exists to stop, just triggered by
 * an empty column instead of an empty date.
 */
it("reads a row that states no strike as silence, never as a contract struck at zero", () => {
  const leg = tokenLeg();
  for (const strike of [null, undefined, "", "   ", "not a number"]) {
    const row = asRow({ symbol: "NIFTY", strike, right: "Call", expiry: "2026-11-27" });
    // Silence keeps the card, the same way silence about the date does...
    expect(bookHolds(row, leg)).toBe(true);
    // ...and prices nothing, because a mark is a number and a row that never named its level cannot be
    // this contract.
    expect(sameContract(row, leg)).toBe(false);
  }
});

/** The desk-level consequence, on the shape prod actually sends for an unlevelled row. */
it("keeps the unlevelled basket on the desk and still leaves it unpriced", () => {
  const token = deskBasket({ id: "token", legs: [brokerLeg({ symbol: "NIFTY_20261127_25600_CE" })] });
  const blank = bookRow({ symbol: "NIFTY", strike: null, right: "Call", expiry: "2026-11-27" });
  const desk = deskList(
    [token] as Parameters<typeof deskList>[0],
    [blank] as Parameters<typeof deskList>[1],
    true,
  );
  expect(desk.listed.map(basket => basket.id)).toEqual(["token"]);
  expect(desk.emptied).toEqual([]);

  // The card is on the desk without a number it has no right to claim.
  const joined = withBookMarks(
    [deskBasket({ legs: [brokerLeg({ symbol: "NIFTY_20261127_25600_CE", markPrice: null })] })] as Parameters<typeof withBookMarks>[0],
    [blank] as Parameters<typeof withBookMarks>[1],
  );
  expect(joined.marked).toBe(0);
  expect(joined.baskets[0].legs[0].markPrice).toBeNull();
});

/**
 * Zero is a price the broker can state, so the fix cannot be "treat zero as absent". A row that says `0`
 * still matches a zero-strike leg and still rejects a levelled one.
 */
it("still honours a strike the book really did state as zero", () => {
  const zero = asLeg({ symbol: "NIFTY_20261127_0_CE" });
  expect(sameContract(asRow({ symbol: "NIFTY", strike: "0", right: "Call", expiry: "2026-11-27" }), zero)).toBe(true);
  expect(bookHolds(asRow({ symbol: "NIFTY", strike: "0.00", right: "Call", expiry: "2026-11-27" }), zero)).toBe(true);
  // A stated zero is not the same contract as a stated 25600, and a blank is not either.
  expect(bookHolds(asRow({ symbol: "NIFTY", strike: "0", right: "Call", expiry: "2026-11-27" }), tokenLeg())).toBe(false);
});

/**
 * Softening the level must not turn `bookHolds` into a scrip match, since that is the bug the strict test
 * was written for - every NIFTY position in the book credited to the newest NIFTY basket.
 */
it("does not let an unstated level widen the row to any NIFTY position", () => {
  const leg = tokenLeg();
  // A cash row names no option right, so it cannot be an option leg's contract however blank its fields.
  expect(bookHolds(asRow({ symbol: "NIFTY", strike: null, right: null, expiry: null }), leg)).toBe(false);
  // The other half of the same name is a different contract, stated level or not.
  expect(bookHolds(asRow({ symbol: "NIFTY", strike: null, right: "Put", expiry: "2026-11-27" }), leg)).toBe(false);
  // A different scrip is not this scrip, and a date the row does state still has to agree.
  expect(bookHolds(asRow({ symbol: "BANKNIFTY", strike: null, right: "Call", expiry: "2026-11-27" }), leg)).toBe(false);
  expect(bookHolds(asRow({ symbol: "NIFTY", strike: null, right: "Call", expiry: "2026-12-31" }), leg)).toBe(false);
});

it("keeps booked and total present even when the open half has no price", () => {
  const booked = basketPnl([brokerLeg({ quantity: 0, exitPrice: 44, bookedPnl: 2150 })], 2150);
  expect(booked.booked).toBe(2150);
  expect(booked.open).toBeNull();
  expect(booked.total).toBe(2150);

  const blind = basketPnl([brokerLeg({ markPrice: null })], 400);
  expect(blind.unpriced).toBe(1);
  expect(blind.open).toBeNull();
  expect(blind.total).toBe(400);

  const held = basketPnl([brokerLeg({ side: "SELL", markPrice: 71.05, entryPrice: 96.5, quantity: 65 })], 0);
  expect(held.open).toBeCloseTo(1654.25, 2);
  expect(held.total).toBeCloseTo(1654.25, 2);
});

it("prices a bought leg up and a sold leg down, and counts only what is still open", () => {
  const long = basketPnl([brokerLeg({ side: "BUY", quantity: 130, entryPrice: 100, markPrice: 110 })], 0);
  expect(long.open).toBe(1300);
  const closed = basketPnl([brokerLeg({ quantity: 0, markPrice: 999 })], 0);
  expect(closed.open).toBeNull();
  expect(closed.unpriced).toBe(0);
});

it("reads an expiry in every shape the broker sources send", () => {
  expect(expiryKey("2026-11-26")).toBe("2026-11-26");
  expect(expiryKey("20261126")).toBe("2026-11-26");
  expect(expiryKey("26-Nov-2026")).toBe("2026-11-26");
  expect(expiryKey("26 NOV 2026")).toBe("2026-11-26");
  // An ambiguous number-only form is not guessed at; the caller falls back to the broker's own words.
  expect(expiryKey("26-11-2026")).toBeNull();
  expect(expiryKey(null)).toBeNull();
});

it("marks a leg only from the row that is exactly that contract", () => {
  const leg = brokerLeg() as Parameters<typeof sameContract>[1];
  expect(sameContract(bookRow() as Parameters<typeof sameContract>[0], leg)).toBe(true);
  // The same underlying at another strike or right is a different contract: matching on the name alone is
  // how every NIFTY position in the book gets attributed to the newest NIFTY basket.
  expect(sameContract(bookRow({ symbol: "NIFTY26NOV25200PE", strike: "25200", right: "PE" }), leg)).toBe(false);
  expect(sameContract(bookRow({ symbol: "UNAVAILABLE" }), leg)).toBe(false);

  // The other shape: an order token beside a book row whose code embeds the underlying.
  const token = brokerLeg({ symbol: "HINLEV_20261229_2200_PE" }) as Parameters<typeof sameContract>[1];
  expect(sameContract(bookRow({ symbol: "HINLEV26DEC2200PE", strike: "2200", right: "P", expiry: "29-DEC-2026" }), token)).toBe(true);
  expect(sameContract(bookRow({ symbol: "HINLEV26DEC2200CE", strike: "2200", right: "CE", expiry: "2026-12-29" }), token)).toBe(false);
  expect(sameContract(bookRow({ symbol: "HINLEV26NOV2200PE", strike: "2200", right: "PE", expiry: "2026-11-25" }), token)).toBe(false);
  expect(sameContract(bookRow({ symbol: "HINLEV26DEC2250PE", strike: "2250", right: "PE", expiry: "2026-12-29" }), token)).toBe(false);
});

it("fills the marks prod leaves empty on an order or manual basket", () => {
  const held = deskBasket({
    id: "ticket",
    legs: [brokerLeg({ markPrice: null }), brokerLeg({ symbol: "NIFTY26NOV25200PE", strike: "25200", right: "PE", side: "BUY", markPrice: null, entryPrice: 88.1 })],
  });
  const priced = deskBasket({ id: "server-priced", legs: [brokerLeg()] });
  const paper = deskBasket({ id: "paper", kind: "run", provider: "paper", legs: [brokerLeg({ markPrice: null })] });
  const rows = [
    bookRow(),
    bookRow({ symbol: "NIFTY26NOV25200PE", strike: "25200", right: "PE", markPrice: 82.4 }),
  ] as Parameters<typeof withBookMarks>[1];
  const joined = withBookMarks(
    [held, priced, paper] as Parameters<typeof withBookMarks>[0],
    rows,
  );
  expect(joined.marked).toBe(2);
  expect(joined.baskets[0].legs.map(leg => leg.markPrice)).toEqual([71.05, 82.4]);
  // A leg the server already priced keeps the server's number, and a paper basket is never touched.
  expect(joined.baskets[1].legs[0].markPrice).toBe(71.05);
  expect(joined.baskets[2].legs[0].markPrice).toBeNull();
  // The joined card now reports the return the owner decides on, instead of "no price".
  const value = basketPnl(joined.baskets[0].legs, 0);
  expect(value.unpriced).toBe(0);
  expect(value.total).toBeCloseTo((71.05 - 96.5) * 65 * -1 + (82.4 - 88.1) * 65, 2);
});

it("leaves every figure blank when the book holds nothing for the basket", () => {
  const held = [deskBasket({ legs: [brokerLeg({ markPrice: null })] })] as Parameters<typeof withBookMarks>[0];
  const rows = [
    bookRow({ quantity: 0 }),
    bookRow({ markPrice: null }),
    bookRow({ markPrice: 0 }),
  ] as Parameters<typeof withBookMarks>[1];
  const joined = withBookMarks(held, rows);
  expect(joined.marked).toBe(0);
  expect(joined.baskets[0].legs[0].markPrice).toBeNull();
  // No price is not a flat leg: the open half stays null rather than becoming ₹0.00.
  const value = basketPnl(joined.baskets[0].legs, 400);
  expect(value.open).toBeNull();
  expect(value.total).toBe(400);
  expect(value.unpriced).toBe(1);
});

it("asks for one ladder per distinct expiry and no more", () => {
  expect(payoffExpiries(deskBasket({ payoffLegs: [contract(), contract({ right: "PE", strike: "25200" })] })))
    .toEqual(["2026-11-27"]);
  expect(payoffExpiries(deskBasket({
    payoffLegs: [contract(), contract({ expiry: "2026-12-01", strike: "25700" }), contract({ expiry: "2026-11-27" })],
  }))).toEqual(["2026-11-27", "2026-12-01"]);
  expect(payoffExpiries(deskBasket())).toEqual(["2026-11-27"]);
});

it("builds the model body with exactly the keys the server allows", () => {
  const built = buildAnalysis(deskBasket({
    payoffLegs: [contract(), contract({
      instrumentId: "instrument:v1:NSE:FO:NIFTY:PE:2026-11-27:25200:PE",
      symbol: "NIFTY26NOV25200PE",
      strike: "25200",
      right: "PE",
      action: "sell",
      entryPrice: "88.10",
    })],
  }), [ladder()]);
  expect(built.body).not.toBeNull();
  expect(built.unpriced).toEqual([]);
  expect(Object.keys(built.body).sort()).toEqual(["dividend", "legs", "rate", "spot"]);
  expect(Object.keys(built.body.legs[0]).sort())
    .toEqual(["action", "entryPrice", "entrySpot", "exchange", "expiry", "lotSize", "lots", "price", "pricedAt", "right", "strike"]);
  expect(built.body.legs[0].price).toBe("96.55");
  expect(built.body.legs[0].entrySpot).toBe("25418.35");
  expect(built.body.spot).toBe("25418.35");
  expect(built.margin.legs).toHaveLength(2);
  // Every priced leg carries the time and state it was priced in, for the caption under the chart.
  expect(built.marks).toEqual([
    { contract: "NIFTY 25600 CE", priceAt: "2026-11-24T14:52:01+05:30", quality: "live" },
    { contract: "NIFTY 25200 PE", priceAt: "2026-11-24T14:52:02+05:30", quality: "live" },
  ]);
});

it("refuses the model with the leg named, rather than drawing a curve missing a wing", () => {
  // The desk weighs each leg's expiry against today, so the clock here is pinned to the day every fixture
  // in this file is stamped. On the live clock these legs roll past 2026-11-27 and the refusal silently
  // changes reason, which is a date, not a defect.
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-24T10:00:00+05:30"));

  const noContracts = buildAnalysis(deskBasket(), [ladder()]);
  expect(noContracts.body).toBeNull();
  expect(noContracts.unpriced.join(" ")).toContain("contracts");

  const noLadder = buildAnalysis(deskBasket({ payoffLegs: [contract()] }), [undefined]);
  expect(noLadder.body).toBeNull();
  expect(noLadder.unpriced).toEqual(["no ladder read for NIFTY yet"]);

  // The other half of that branch: a date the exchange no longer lists is named, not waited for.
  const gone = buildAnalysis(deskBasket({ payoffLegs: [contract({ expiry: "2026-11-20" })] }), [undefined]);
  expect(gone.body).toBeNull();
  expect(gone.unpriced).toEqual(["these legs expired on 2026-11-20"]);

  const absentStrike = buildAnalysis(deskBasket({ payoffLegs: [contract({ strike: "26000" })] }), [ladder()]);
  expect(absentStrike.unpriced).toEqual(["NIFTY 26000 CE"]);
});

afterEach(() => {
  vi.useRealTimers();
});

it("sends a price the model can date, and none it cannot", () => {
  const undated = ladder({
    rows: [{ ...ladder().rows[0], call: { ...ladder().rows[0].call, ltpAt: "2026-11-24 14:52", quote: { at: null, quality: "live" } } }],
    // The ladder's own read time carries a real offset, so it is exactly what a fabricated stamp looks
    // like. The model works each leg's remaining maturity from pricedAt, so borrowing it here would make
    // a trade from last week look like one from this second and lengthen the T+0 line.
    asOf: "2026-11-24T14:52:03+05:30",
  });
  const built = buildAnalysis(deskBasket({ payoffLegs: [contract()] }), [undated]);
  expect(built.body).not.toBeNull();
  // A local-time string would be a guess about the timezone, so the leg goes without its forward inputs.
  expect(built.body.legs[0].pricedAt).toBeUndefined();
  expect(built.body.legs[0].entrySpot).toBeUndefined();
  expect(built.marks[0].priceAt).toBeNull();
});

it("says when the priced legs were priced, in the words the broker used", () => {
  // Nothing dated: the model falls back to the request spot, and the screen has to admit that.
  expect(priceProvenance([{ contract: "NIFTY 25600 CE", priceAt: null, quality: "live" }]))
    .toContain("no leg price carries a time");
  expect(priceProvenance([])).toBe("");

  // An old session is printed with its date, never as a bare clock time that reads as now.
  const lastWeek = priceProvenance([{ contract: "NIFTY 25600 CE", priceAt: "2026-01-05T10:00:00+05:30", quality: "eod" }]);
  expect(lastWeek).toContain("2026-01-05");
  expect(lastWeek).toContain("last close");
  expect(lastWeek).toContain("excludes exit charges");

  // The oldest observation decides the caption: a curve is only as fresh as its stalest wing, and a
  // basket half live and half closing is never printed as if all of it were live.
  const mixed = priceProvenance([
    { contract: "NIFTY 25600 CE", priceAt: new Date().toISOString(), quality: "live" },
    { contract: "NIFTY 25200 PE", priceAt: "2026-01-05T10:00:00+05:30", quality: "eod" },
  ]);
  expect(mixed).toContain("2026-01-05");
  expect(mixed).toContain("mixed prices");
  // One leg dated and one not is counted, not quietly drawn as if both were dated.
  const half = priceProvenance([
    { contract: "NIFTY 25600 CE", priceAt: "2026-01-05T10:00:00+05:30", quality: "live" },
    { contract: "NIFTY 25200 PE", priceAt: null, quality: "live" },
  ]);
  expect(half).toContain("1 leg has no recorded time");
});

it("refuses to draw one index's curve over a basket built on two", () => {
  // /v1/strategy-analysis has no underlying per leg: one spot axis prices everything, so a mixed basket
  // would read as a hedge that moves together when it does not.
  const mixed = buildAnalysis(deskBasket({
    payoffLegs: [contract(), contract({ underlying: "BANKNIFTY", symbol: "BANKNIFTY26NOV56000CE", strike: "56000" })],
  }), [ladder()]);
  expect(mixed.body).toBeNull();
  expect(mixed.unpriced.join(" ")).toContain("one index wide");
  expect(mixed.unpriced.join(" ")).toContain("BANKNIFTY");
});

it("will not ask for margin for a basket wider than the endpoint takes", () => {
  const legs = Array.from({ length: 9 }, (_, index) => contract({ strike: String(25000 + index * 100) }));
  const wide = buildAnalysis(deskBasket({ payoffLegs: legs }), [ladder()]);
  expect(wide.body).toBeNull();
  const eight = buildAnalysis(deskBasket({
    payoffLegs: Array.from({ length: 8 }, (_, index) => contract({ strike: index < 4 ? "25600" : "25200", right: index < 4 ? "CE" : "PE" })),
  }), [ladder()]);
  expect(eight.body).not.toBeNull();
  expect(eight.margin.legs).toHaveLength(8);
});

it("reads the basket's value between the samples, not from the nearest one", () => {
  const spots = [25000, 25200, 25400];
  expect(valueAt(spots, [100, 200, 300], 25300)).toBe(250);
  expect(valueAt(spots, [100, 200, 300], 24000)).toBe(100);
  expect(valueAt(spots, null, 25300)).toBeNull();
  const model = curves({
    spot: "25300",
    curve: { spots, expiry: [100, 200, 300], today: [10, 20, 30] },
  });
  expect(model.atSpot).toBe(250);
  expect(model.atSpotToday).toBe(25);
  expect(curves({ spot: "25300", curve: { spots: [25000, 25200], expiry: [1, 2], today: null } })).toBeNull();
});

it("lifts both model curves by the money the exited units already made", () => {
  const model = curves({
    spot: "25300",
    curve: { spots: [25000, 25200, 25400], expiry: [100, 200, 300], today: [10, 20, 30] },
  }, 1500);
  // Without the shift the chart answers a different question than the Total P&L printed above it.
  expect(model.expiry).toEqual([1600, 1700, 1800]);
  expect(model.today).toEqual([1510, 1520, 1530]);
  expect(model.atSpot).toBe(1750);
  expect(model.atSpotToday).toBe(1525);
});

/**
 * Four baskets run through prod's own settlement engine (`strategy_payoff.payoff_at` and `analyze`, the
 * shipped service, called directly in Python), so the phone's local curve is checked against the same
 * arithmetic the web desk prints rather than against a hand-worked number. Each case probes both sides of
 * every kink, the kink itself, and spots outside the outer strikes.
 */
const SERVER_CURVE = [
  { name: "condor", netDebit: -2140.00, maxProfit: 14640.00, maxLoss: -10360.00,
    breakEvens: [25585.60], unboundedLoss: false, legs: [{ strike: "24500", right: "PE", action: "sell", entryPrice: "95.50", lots: 1, lotSize: 25 }, { strike: "25000", right: "PE", action: "buy", entryPrice: "60.25", lots: 1, lotSize: 25 }, { strike: "25500", right: "CE", action: "sell", entryPrice: "105.75", lots: 1, lotSize: 25 }, { strike: "26000", right: "CE", action: "buy", entryPrice: "55.40", lots: 1, lotSize: 25 }],
    probe: [[23600, 14640], [24499, 14640], [24499.99, 14640], [24500, 14640], [25500, 2140], [25180.55, 2140], [25999, -10335], [26000, -10360], [26000.01, -10360], [26001, -10360], [26600, -10360], [27200, -10360]] },
  { name: "naked_short_ce", netDebit: -2643.75, maxProfit: 2643.75, maxLoss: null,
    breakEvens: [25605.75], unboundedLoss: true, legs: [{ strike: "25500", right: "CE", action: "sell", entryPrice: "105.75", lots: 1, lotSize: 25 }],
    probe: [[24600, 2643.75], [25499, 2643.75], [25500, 2643.75], [25180.55, 2643.75], [25500.01, 2643.5], [25501, 2618.75], [26100, -12356.25], [26700, -27356.25]] },
  { name: "bull_call", netDebit: 3256.25, maxProfit: 14243.75, maxLoss: -3256.25,
    breakEvens: [24630.25], unboundedLoss: false, legs: [{ strike: "24500", right: "CE", action: "buy", entryPrice: "220.35", lots: 1, lotSize: 25 }, { strike: "25200", right: "CE", action: "sell", entryPrice: "90.10", lots: 1, lotSize: 25 }],
    probe: [[23600, -3256.25], [24499, -3256.25], [24499.99, -3256.25], [24500, -3256.25], [25200, 14243.75], [25180.55, 13757.5], [25199, 14218.75], [25200.01, 14243.75], [25800, 14243.75], [26400, 14243.75]] },
  { name: "wide_uneven", netDebit: -825.00, maxProfit: 125825.00, maxLoss: 825.00,
    breakEvens: [], unboundedLoss: false, legs: [{ strike: "20000", right: "PE", action: "sell", entryPrice: "120.00", lots: 1, lotSize: 25 }, { strike: "25000", right: "PE", action: "buy", entryPrice: "45.00", lots: 1, lotSize: 25 }, { strike: "26000", right: "CE", action: "buy", entryPrice: "60.00", lots: 1, lotSize: 25 }, { strike: "31000", right: "CE", action: "sell", entryPrice: "18.00", lots: 1, lotSize: 25 }],
    probe: [[19100, 125825], [19999, 125825], [19999.99, 125825], [20000, 125825], [26000, 825], [25180.55, 825], [30999, 125800], [31000, 125825], [31000.01, 125825], [31600, 125825], [32200, 125825]] },
] as const;

it("draws the held curve exactly where prod's own settlement engine puts it", () => {
  for (const fixture of SERVER_CURVE) {
    const held = heldPayoff(deskBasket({ payoffLegs: fixture.legs.map(leg => contract({ ...leg })) }));
    expect(held, fixture.name).not.toBeNull();
    for (const [spot, value] of fixture.probe) {
      // Inside the drawn range, so the reading is an interpolation of a straight line and not an edge clamp.
      expect(spot).toBeGreaterThanOrEqual(held!.spots[0]!);
      expect(spot).toBeLessThanOrEqual(held!.spots.at(-1)!);
      expect(valueAt(held!.spots, held!.values, spot), `${fixture.name} at ${spot}`).toBeCloseTo(value, 1);
    }
    expect(held!.netDebit, `${fixture.name} net debit`).toBeCloseTo(fixture.netDebit, 2);
    expect(held!.max, `${fixture.name} best`).toBeCloseTo(fixture.maxProfit, 1);
    // A tail still climbing at the edge is unlimited, which is the one case a bare number would lie about.
    if (fixture.unboundedLoss) expect(held!.min).toBeNull();
    else expect(held!.min, `${fixture.name} worst`).toBeCloseTo(fixture.maxLoss!, 1);
    expect(held!.breakEvens.map(Math.round), `${fixture.name} break-evens`).toEqual(fixture.breakEvens.map(Math.round));
    expect(held!.breakEvens.length).toBe(fixture.breakEvens.length);
  }
});

it("declines to draw a held curve it cannot charge, and folds booked money into the one it does", () => {
  // A leg with no recorded premium has an unknown cost basis, so the line would be a guess.
  expect(heldPayoff(deskBasket({ payoffLegs: [contract({ entryPrice: "0" })] }))).toBeNull();
  expect(heldPayoff(deskBasket({ payoffLegs: [contract({ entryPrice: null })] }))).toBeNull();
  expect(heldPayoff(deskBasket())).toBeNull();

  const basket = deskBasket({ payoffLegs: [contract({ strike: "25500", right: "CE", action: "sell", entryPrice: "105.75", lots: 1, lotSize: 25 })] });
  const flat = heldPayoff(basket);
  const booked = heldPayoff(basket, 5000);
  for (const [index, value] of booked.values.entries()) expect(value - 5000).toBeCloseTo(flat.values[index]!, 2);
  // The exited units moved the crossing, exactly as they moved the card's Total P&L.
  expect(booked.breakEvens[0]).toBeCloseTo(flat.breakEvens[0]! + 5000 / 25, 2);
});

it("asks the ladder for the index the contract is listed on, not the broker's own code", () => {
  const withCanonical = deskBasket({ payoffLegs: [contract({ underlying: "NIFTY" })] });
  expect(ladderUnderlying(withCanonical)).toBe("NIFTY");
  // An empty `underlying` is what prod sends for a row keyed by a broker symbol; the name is then the
  // basket's own, which is the string the chain route takes.
  expect(ladderUnderlying(deskBasket({ underlying: "BANKNIFTY", payoffLegs: [contract({ underlying: "" })] }))).toBe("BANKNIFTY");
  expect(ladderUnderlying(deskBasket({ payoffLegs: [contract({ underlying: null })] }))).toBe("NIFTY");
});

it("prints the server's figures, and the server's reason when a figure has none", () => {
  const priced = payoffFigures({
    expiry: {
      available: true, maxProfit: null, maxProfitUnbounded: true, maxLoss: "12820", maxLossUnbounded: false,
      breakevens: ["24902.5", "25896"], netDebit: "-23764", settlement: "2026-11-27",
    },
    pop: { available: true, value: 0.6234, basis: "lognormal move to expiry" },
    greeks: { available: true, delta: -1.2, gamma: 0.00034, theta: -412.5, vega: 88.4, ivPct: 13.4 },
    assumptions: { ratePct: 0, dividendPct: 0 },
  });
  expect(priced.maxProfit).toBe("Unlimited");
  expect(priced.maxLoss).toBe("₹12,820.00");
  expect(priced.pop).toBe("62.34% · lognormal move to expiry");
  expect(priced.net).toBe("Net credit ₹23,764.00");
  expect(priced.breakEvens).toContain("24,902.5");
  // ivPct already arrives multiplied by 100, so a second scaling would print 1340%.
  expect(priced.greeks).toContain("IV 13.4%");
  expect(priced.horizon).toBe("Expires 2026-11-27");

  const refused = payoffFigures({
    expiry: { available: false, reason: "The legs expire on dates the model cannot resolve" },
    pop: { available: false, reason: "POP needs a volatility for every leg" },
    greeks: { available: false, reason: "No greeks for a basket with a leg out of range" },
    assumptions: { ratePct: 0, dividendPct: 0 },
  }, "2026-12-01");
  expect(refused.maxProfit).toContain("cannot resolve");
  expect(refused.pop).toContain("needs a volatility");
  expect(refused.greeks).toContain("out of range");
  // A single-expiry answer carries no settlement date, but the phone drew the curve for a date it read
  // off the legs, so the horizon names it instead of pointing at "the basket's own date".
  expect(refused.horizon).toBe("Expires 2026-12-01");
  expect(Object.values(refused).every(value => value.trim() !== "")).toBe(true);
  // With neither the server nor the legs giving a date, the sentence stays a sentence, never a blank.
  expect(payoffFigures({
    expiry: { available: false, reason: "no limits" },
    pop: { available: false, reason: "no pop" },
    greeks: { available: false, reason: "no greeks" },
    assumptions: { ratePct: 0, dividendPct: 0 },
  }, null).horizon).toBe("Expires at the basket’s own date");
});

it("calls a price by what it is and says whose price an exit was", () => {
  expect(legValue(brokerLeg()).label).toBe("current price");
  expect(legValue(brokerLeg({ pending: true })).label).toBe("order still working");
  expect(legValue(brokerLeg({ quantity: 0, exitPrice: 44, exitSource: "Recorded by you" })))
    .toEqual({ price: 44, label: "you recorded" });
  expect(legValue(brokerLeg({ quantity: 0, exitPrice: 44, exitSource: "Broker trade book" })).label).toBe("broker book");
  expect(closedUnits(brokerLeg({ exited: 85 }))).toBe(85);
  expect(closedUnits(brokerLeg())).toBe(0);
  expect(rupees(-1234.5, true)).toBe("−₹1,234.50");
  expect(rupees(null)).toBeNull();
});

it("asks the routes prod actually serves and never a basket detail one", () => {
  const hooks = readFileSync(resolve(root, "packages/shared/src/api/hooks.ts"), "utf8");
  expect(hooks).toContain('client.get<BasketListResponse>("/v1/baskets"');
  expect(hooks).toContain('client.post<StrategyAnalysis>("/v1/strategy-analysis", body)');
  expect(hooks).toContain('client.post<MarginEstimate>("/v1/planning-margin", body)');
  expect(hooks).toContain("/v1/baskets/${basketId}/close");
  expect(hooks).not.toContain("useBasketDetail");
  expect(hooks).toMatch(/queryKeys\.baskets\.(all|history)[\s\S]{0,400}?invalidateQueries\(\{ queryKey: \["baskets"\] \}\)/);
});

it("keeps the phone honest about what it will not send", () => {
  const desk = readFileSync(resolve(root, "apps/mobile/src/components/BasketDesk.tsx"), "utf8");
  expect(desk).not.toContain("usePlaceOrder");
  expect(desk).not.toContain("useExitLeg");
  expect(desk).toContain("Adjust in Builder");
});

it("prices the desk from the broker book and follows the theme", () => {
  const desk = readFileSync(resolve(root, "apps/mobile/src/components/BasketDesk.tsx"), "utf8");
  expect(desk).toContain("withBookMarks(");
  // One cached account read feeds both: the mapped rows price the legs, and the response's own state is
  // what proves the book answered. The positions query is told not to poll the same route twice.
  expect(desk).toContain("useOpenPositions({ refetchInterval: false })");
  expect(desk).toContain("useIciciAccount(");
  expect(desk).toContain('iciciAccountSection(account, "portfoliopositions")');
  // The two figures the owner decides on stay on every card, not only in the opened basket.
  expect(desk).toContain("Booked");
  expect(desk).toContain("Total P&amp;L");
  // Where a price came from is stated, and a missing one is named instead of counted as flat.
  expect(desk).toContain("priced from the broker's positions");
  expect(desk).toContain("without a price, not counted");
  // A broker row that reports no spot is not printed as ₹0.00, and the sheet follows the app theme.
  expect(desk).toContain("spot > 0");
  expect(desk).toContain("sheet(resolvedTheme)");
  // A broker-shaped expiry ("26-Nov-2026") is normalised before it prints, not sliced as if it were ISO.
  expect(desk).toContain("expiryKey(value)");
  // A figure that is exactly zero is not drawn in the profit colour.
  expect(desk).toContain("moneyColor(value.booked, styles)");
  expect(desk).not.toContain("booked >= 0 ? styles.cPos");
  expect(desk).not.toContain("const BRAND =");
});

it("names the baskets the book no longer backs instead of dropping them quietly", () => {
  const desk = readFileSync(resolve(root, "apps/mobile/src/components/BasketDesk.tsx"), "utf8");
  // The filter runs before the cards are painted, on the same rule the web desk uses.
  expect(desk).toContain("deskList(openLiveBaskets(");
  // And what it removed is said out loud, by name, so a card that vanished is never mistaken for a
  // position the trader never had.
  expect(desk).toContain("left this list because ICICI's open positions hold none of their legs");
  expect(desk).toContain("desk.emptied");
  // The empty desk says why it is empty when the book is the reason.
  expect(desk).toContain("Every basket this app recorded has been exited at the broker");
});

it("lets only a book that names the contract hide a card", () => {
  const shared = readFileSync(resolve(root, "packages/shared/src/api/basket-desk.ts"), "utf8");
  const desk = readFileSync(resolve(root, "apps/mobile/src/components/BasketDesk.tsx"), "utf8");
  // Listing and pricing ask different questions: the list keeps a card the book cannot name, while a leg is
  // still paid for only out of a row that names the exact contract.
  expect(shared).toMatch(/deskList[\s\S]{0,900}?held\.some\(row => bookHolds\(row, leg\)\)/);
  expect(shared).toMatch(/export function withBookMarks[\s\S]{0,900}?sameContract\(item, leg\)/);
  // And a positions section that only partly answered is not a book that answered, so it hides nothing.
  expect(desk).toContain('const answered = state.kind === "ready" || state.kind === "stale";');
  expect(desk).not.toContain('state.kind === "degraded"');
});

it("puts the two tabs on the spread screen and hands the legs to the builder", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  expect(screen).toContain('useState<"builder" | "basket">("builder")');
  expect(screen).toContain("<BasketDesk onAdjust={adjustFromBasket} />");
  expect(screen).toContain("row.payoffLegs");
  // The builder asks the canonical underlying for its ladder, so a broker code ("SENSEX" rows that carry
  // "BSECNXBANK") still finds the chain it needs, and the held strike is staged exactly as the book has it.
  expect(screen).toContain("ladderUnderlying(row)");
  expect(screen).toContain("held: { lots, lotSize: leg.lotSize, entry: leg.entryPrice }");
  // A held contract is not moved to the nearest listed strike: that would send an order for a contract
  // nobody holds, so the strike stays and an off-ladder one is refused by name instead.
  expect(screen).not.toContain("nearestStrike");
});

it("narrows a held leg only on a book row that actually counts lots", () => {
  // `/v1/baskets` fills an order ticket's legs from filled quantity and hard-codes lots: 0, so a row that
  // reports no lots is not evidence of an exit. Reading it as one left every staged lot at zero and the
  // Adjust press on a basket the account still held had nothing to send.
  expect(heldLots(2, 0)).toBe(2);
  expect(heldLots(2, undefined)).toBe(2);
  expect(heldLots(2, null)).toBe(2);
  expect(heldLots(2, NaN)).toBe(2);
  // A row that does count narrows, because closing more than the broker holds opens a fresh position.
  expect(heldLots(2, 1)).toBe(1);
  expect(heldLots(2, 2)).toBe(2);
  expect(heldLots(2, 5)).toBe(2);
});

it("stages an adjustment with the payoff's lots and says why a press sent nothing", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  // The staging rule is the shared one, so a ticket row carrying no lot count cannot zero the basket.
  expect(screen).toContain("lots: heldLots(leg.lots, held?.lots)");
  expect(screen).not.toContain("Math.min(leg.lots, held.lots)");
  // Every refusal, thrown error and suppressed receipt of this screen is written to `note`. The builder tab
  // had no place that rendered it, so a press that sent nothing looked exactly like one that worked.
  expect(screen).toContain("<View style={styles.noteCard}");
  expect(screen.indexOf("<View style={styles.noteCard}")).toBeGreaterThan(screen.indexOf("onPress={ask}"));
  expect(screen).toContain("<Text style={styles.note}>{note}</Text>");
  // A held basket is staged once its ladder answers, which takes seconds, so the wait is named too rather
  // than leaving an empty builder that reads like the press did nothing.
  expect(screen).toContain("ladder of ${staging.underlying} to stage ${staging.name}");
});

/** One leg exactly as `/v1/baskets` files it on a hand-made basket, read off prod's own rows. */
function manualLeg(over: Record<string, unknown> = {}) {
  return {
    instrumentId: "icici:AG297134:NFO:NIFTY 27000 Put:Options",
    symbol: "NIFTY 27000 Put",
    exchange: "NFO",
    product: "Options",
    side: "SELL",
    quantity: 910,
    entryPrice: 1138.52,
    markPrice: 1138.52,
    lots: 910,
    lotSize: 1,
    exited: 0,
    pending: false,
    ...over,
  };
}

/** The desk row of a hand-made basket, whose legs carry no strike, right or expiry at all. */
function handmade(legs: unknown[], over: Record<string, unknown> = {}, lotSize = 65) {
  return manualPayoff(
    deskBasket({ kind: "manual", underlying: "NIFTY", expiry: "01-Dec-2026", legs, ...over }) as Parameters<typeof manualPayoff>[0],
    lotSize
  );
}

it("rebuilds a hand-made basket's contracts from the broker label and the ladder's lot size", () => {
  // Prod's row for "3rd DEC NIFTY": 910 contracts of a 65-lot NIFTY put, filed as `lots` 910 and `lotSize` 1.
  // Taking either number literally would have staged a close sixty-five times the size of the book.
  expect(handmade([manualLeg()])).toEqual({
    contracts: [{
      instrumentId: "icici:AG297134:NFO:NIFTY 27000 Put:Options",
      underlying: "NIFTY",
      symbol: "NIFTY 27000 Put",
      expiry: "2026-12-01",
      strike: "27000",
      right: "PE",
      action: "sell",
      lots: 14,
      lotSize: 65,
      entryPrice: "1138.52",
    }],
    refused: [],
  });
  // The other two label shapes prod holds: a BSE index call, and a stock leg with a decimal strike.
  expect(handmade([manualLeg({ symbol: "BSESEN 84000 Call", quantity: 120 })], { underlying: "BSESEN" }, 20).contracts[0])
    .toMatchObject({ strike: "84000", right: "CE", action: "sell", lots: 6, expiry: "2026-12-01" });
  expect(handmade([manualLeg({ symbol: "INFTEC 1294.50 Put", quantity: 400 })], {}, 200).contracts[0])
    .toMatchObject({ strike: "1294.5", right: "PE", lots: 2 });
  // A leg the broker no longer holds is not a leg of the adjustment, and it is not a refusal either.
  expect(handmade([manualLeg({ quantity: 0 })])).toEqual({ contracts: [], refused: [] });
});

it("refuses a hand-made leg it cannot count instead of guessing it", () => {
  // 900 of a 65-lot strike is neither 13 nor 14 lots. Rounding would stage a close the broker cannot fill, or
  // one that leaves a contract unmentioned, so the leg is named and the whole staging stops.
  expect(handmade([manualLeg({ symbol: "NIFTY 26000 Put", quantity: 900 })]).refused[0])
    .toContain("NIFTY 26000 Put: the broker holds 900 contracts, which is not a whole number of 65-sized lots");
  // A compact order token is not a label with a strike and a right in it, and a prefix is never stripped off.
  expect(handmade([manualLeg({ symbol: "NIFTY26DEC27000PE" })]).refused[0])
    .toContain("names no strike and call or put");
  // A side the desk did not file as a buy or a sell has no direction to close with.
  expect(handmade([manualLeg({ side: "OTHER" })]).refused[0]).toContain('files it as "OTHER"');
  // Until the ladder reports a lot size, nothing can be divided, so the screen stages after that read.
  expect(handmade([manualLeg()], {}, 0).refused[0]).toContain("no lot size has been reported for NIFTY yet");
  // A card with no readable date cannot be put on a ladder.
  expect(handmade([manualLeg()], { expiry: "" }).refused[0]).toContain("not a date the ladder can be read for");
});

it("stages a hand-made basket once the master names its ladder and that ladder has answered", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  // A basket with no exact contracts is held pending, not refused: the row's own legs are the book's truth.
  expect(screen).toContain("stageContracts(row, row.payoffLegs)");
  expect(screen).toContain("manual: row, brokerCode: code");
  // The broker's code (RELIND, HINLEV) is not the name the chain answers to, so prod's derivatives master is
  // asked - and only while such a basket is actually waiting, which keeps the cost off every other press.
  expect(screen).toContain("staging?.brokerCode ? [staging.brokerCode] : []");
  // Both waits are printed, so a press that is still working reads as working rather than as nothing.
  expect(screen).toContain("Asking prod which exchange underlying");
  expect(screen).toContain("ladder of ${staging.underlying} to count ${staging.name}");
  // The code is resolved before any chain read is aimed at it, and the lots are counted only after the
  // ladder for the basket's own date has answered, which is the only place the exchange's lot size lives.
  expect(screen.indexOf("if (staging.brokerCode) {")).toBeLessThan(screen.indexOf("chain.underlying.toUpperCase() !== staging.underlying"));
  expect(screen.indexOf("manualPayoff(staging.manual, chain.lotSize)")).toBeGreaterThan(screen.indexOf("if (chain.expiry !== staging.ladder)"));
  expect(screen).toContain("stageContracts(staging.manual, built.contracts, staging.underlying)");
  // A refused leg is written out in full, and the basket's money at the broker is stated as untouched.
  expect(screen).toContain("built.refused.join(\"; \")");
  expect(screen).toContain("Its legs at the broker are unchanged; nothing was staged.");
});

it("makes every held leg read-only and marks a close instead of deleting the row", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  // The held row is text, not a control: no side flip, no right flip, no strike stepper.
  expect(screen).toContain("{leg.held ? (");
  expect(screen).toContain("{`${leg.side} ${leg.strike} ${leg.right}`}");
  // The x marks a close and can be taken back; nothing is sent by that press.
  expect(screen).toContain("onPress={() => (leg.held ? markClose(leg) : remove(leg))}");
  expect(screen).toContain('closingNow ? "arrow-undo" : "close"');
  expect(screen).toContain("struck");
  // A staged basket shows no strategy templates: they would add legs to a book, not build a new one.
  expect(screen).toContain("{adjusting ? null : (");
  expect(screen).toContain("Press x on a leg to close it, then step the lots down to close only part of it; a leg without a mark is left exactly as the broker holds it.");
});

it("closes part of a held leg without pretending the whole leg left", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  // A mark defaults to the whole holding and is then stepped, so the count lives with the mark, not the row.
  expect(screen).toContain("useState<Record<string, number>>({})");
  expect(screen).toContain("else next[leg.id] = leg.held?.lots ?? 1;");
  expect(screen).toContain("setMarked(current => ({ ...current, [leg.id]: Math.min(max, Math.max(1, (current[leg.id] ?? max) + direction)) }))");
  // The order line carries the stepped count, and the curve keeps the lots that were not closed.
  expect(screen).toContain("lots: closingNow ? closeLotsOf(leg) : leg.lots,");
  expect(screen).toContain("const left = (leg.held?.lots ?? leg.lots) - closeLotsOf(leg);");
  // The button cannot read as a whole-leg close when it is not one.
  expect(screen).toContain("wholeCloses === closes ? `Close ${closes}` : `Close ${closeLots} lots`");
});

it("sends each leg on its own date and prices it off that date's chain", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  // A held leg is staged with the expiry the broker bought it on, and a basket spanning dates is staged
  // rather than sent back to the web desk.
  expect(screen).toContain("expiry: leg.expiry,");
  expect(screen).toContain("const dates = [...new Set(contracts.map(leg => leg.expiry))].sort();");
  expect(screen).not.toContain("a calendar basket is worked from the web desk");
  // The draft line names the leg's own date: one press can close one date and add another.
  expect(screen).toContain("expiry: line.expiry,");
  // Prices, lot sizes and the strike stepper come off the ladder the leg actually lives on, read by
  // useOptionChains so a date that is not on screen never borrows this one's premium.
  expect(screen).toContain("const extra = useOptionChains(underlying, offDates, offDates.length > 0);");
  expect(screen).toContain("const read = chainOf.get(leg.expiry);");
  // The date is part of what would be sent, so it is part of the reference key: tapping the strip above
  // can no longer re-aim every contract under a reference that named the old ones.
  expect(screen).toContain('["hold", leg.expiry, leg.strike, leg.right, leg.side, closeLotsOf(leg), leg.limit ?? ""]');
  // An unpriced line names the date it could not be priced on, and stops the whole press.
  expect(screen).toContain("${unpriced.strike} ${unpriced.right} ${unpriced.expiry} has no price from the broker.");
});

it("shows the bid, the ask and the exact price each leg is placed at", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  // Both sides of the book for the leg's own date, so the placed price is visibly sitting inside a spread.
  expect(screen).toContain("function bookOf(chain: OptionChainData | undefined, strike: string, right: \"CE\" | \"PE\")");
  expect(screen).toContain("<Text style={styles.bid}>{price(twoSided.bid)}</Text>");
  expect(screen).toContain("<Text style={styles.ask}>{price(twoSided.ask)}</Text>");
  // The limit price is named with the side it was taken from.
  expect(screen).toContain("return read ? legQuote(read, leg.strike, leg.right, side) : null;");
  expect(screen).toContain('const order: Array<["bid" | "ask" | "ltp", string | null]> = side === "BUY"');
});

it("sends only the marked closes and the new legs, never the rest of the book", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  // An unmarked held leg contributes no order line at all.
  expect(screen).toContain("if (leg.held && !closingNow) return [];");
  // The close takes the opposite side of what is held, at the held leg's own lot size.
  expect(screen).toContain('const side = closingNow ? (leg.side === "BUY" ? "SELL" : "BUY") : leg.side;');
  expect(screen).toContain("const sizeOf = (leg: Leg) => leg.held?.lotSize || chainOf.get(leg.expiry)?.lotSize || lotSize;");
  expect(screen).toContain('kind: leg.held ? "close" : "add",');
  // The button names what the press will do, and an unpriced line stops the whole send.
  expect(screen).toContain('[closeText, adds ? `Add ${adds}` : ""].filter(Boolean).join("  ·  ")');
  expect(screen).toContain("has no price from the broker. Nothing was sent.");
  expect(screen).toContain("The broker still holds every leg of this basket.");
});

it("re-targets unexecuted legs and refreshes payoff when trader taps another expiry chip", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  expect(screen).toContain("const switchExpiry = (targetDay: string) => {");
  expect(screen).toContain("onPress={() => switchExpiry(day)}");
  // Does not re-target held legs from the broker
  expect(screen).toContain("if (item.held) return item;");
  // Matches templates to re-anchor strikes cleanly on the new date
  expect(screen).toContain("const templateMatch = TEMPLATES.find(");
  expect(screen).toContain("expiry: targetDay,");
});

it("asks for a basket name at Execute and sends every order under it", () => {
  const screen = readFileSync(resolve(root, "apps/mobile/app/spread-builder.tsx"), "utf8");
  // Execute opens the naming sheet; only the sheet's Send talks to prod.
  expect(screen).toContain("onPress={ask}");
  expect(screen).toContain("setSendSheet(true);");
  // An adjustment of a basket the desk already names shows a confirmation modal before sending; clearing the
  // name is the one case that brings the prompt back.
  expect(screen).toContain("if (adjusting && basket.trim()) { setConfirmExecute(true); return; }");
  expect(screen).toContain("Execute adjustment?");
  // A basket that cannot go out never gets a sheet: the same refusals run before it opens.
  expect(screen).toContain("const reason = refusal();\n    if (reason) { setNote(reason); return; }");
  // The name is always sent, so the intent is never an anonymous one the desk cannot file.
  expect(screen).toContain("basketName: name,");
  expect(screen).not.toContain("...(basket.trim() ? { basketName: basket.trim() } : {})");
  // Clearing the name stops the press instead of silently filing the basket under nothing.
  expect(screen).toContain('if (!name) { setSendSheet(false); setNote("Name the basket before sending. Nothing was sent."); return; }');
  // Every basket is nameable, not only a multi-leg one.
  expect(screen).not.toContain("{legs.length > 1 ? (");
  // An adjusted basket is filed back onto its own card, and a symbol switch drops the old name.
  expect(screen).toContain("if (basket.trim()) return basket.trim();");
  expect(screen).toContain('setBasket("");');
});

it("ticks open legs from the price socket and leaves the rest on the read's mark", async () => {
  const { withStreamMarks, basketStreamIds } = await import("../../packages/shared/src/api/basket-desk.ts");
  const id = "instrument:v1:NSE:FO:NIFTY:CE:2026-11-27:25600:CE";
  const basket = {
    id: "b1", provider: "icici",
    legs: [
      { ...brokerLeg(), instrumentId: id, quantity: 65, markPrice: 100 },
      { ...brokerLeg(), instrumentId: "NIFTY25NOV25600PE", quantity: 65, markPrice: 50 },
      { ...brokerLeg(), instrumentId: "instrument:v1:NSE:FO:NIFTY:PE:2026-11-27:25500:PE", quantity: 0, markPrice: 40 },
    ],
  } as never;
  expect(basketStreamIds([basket])).toEqual([id]);
  const tick = (over: Record<string, unknown>) => ({ id, price: 112.5, at: null, fresh: true, status: "LIVE", source: "icici",
    broker: "icici", subscriptionId: "s", ...over }) as never;
  const [live] = withStreamMarks([basket], [tick({})]) as Array<{ legs: Array<{ markPrice: number }> }>;
  expect(live.legs.map(leg => leg.markPrice)).toEqual([112.5, 50, 40]);
  // A tick the server does not call fresh never replaces the read's mark.
  const [stale] = withStreamMarks([basket], [tick({ fresh: false })]) as Array<{ legs: Array<{ markPrice: number }> }>;
  expect(stale.legs[0].markPrice).toBe(100);
  expect(basketStreamIds([{ ...(basket as object), provider: "paper" } as never])).toEqual([]);
});

it("never borrows another leg's contract by substring when resolving a stream id", async () => {
  const { canonicalLegInstrumentId } = await import("../../packages/shared/src/api/basket-desk.ts");
  const other = "instrument:v1:NSE:FO:NIFTY:OPT:2026-12-01:25000:CE";
  const basket = { provider: "icici", payoffLegs: [{ instrumentId: other, strike: "2500", right: "CE" }], legs: [] } as never;
  // Strike 2500 sits inside "25000", and an empty symbol used to match every id.
  expect(canonicalLegInstrumentId({ instrumentId: "XYZ25000CE", symbol: "XYZ25000CE", exchange: "NSE" } as never, basket)).toBeNull();
  expect(canonicalLegInstrumentId({ instrumentId: "", symbol: "", exchange: "NSE" } as never, basket)).toBeNull();
  expect(canonicalLegInstrumentId({ instrumentId: "NIFTY_20261201_25000_PE", exchange: "NSE" } as never, basket))
    .toBe("instrument:v1:NSE:FO:NIFTY:OPT:2026-12-01:25000:PE");
});

it("derives stream ids the server's grammar round-trips (normalised strike, ISO expiry)", async () => {
  const { canonicalLegInstrumentId } = await import("../../packages/shared/src/api/basket-desk.ts");
  const { optionStreamId } = await import("../../packages/shared/src/api/account-quotes.ts");
  // 11000P50 is 11000.50; the server's Decimal.normalize() makes it 11000.5 and rejects any other text.
  expect(canonicalLegInstrumentId({ instrumentId: "X_20261201_11000P50_CE", exchange: "NSE" } as never))
    .toBe("instrument:v1:NSE:FO:X:OPT:2026-12-01:11000.5:CE");
  expect(optionStreamId("NSE", "NIFTY", "2026-12-01", "25000.00", "CE")).toBe("instrument:v1:NSE:FO:NIFTY:OPT:2026-12-01:25000:CE");
  expect(optionStreamId("NSE", "NIFTY", "", "25000", "CE")).toBeNull();
});
