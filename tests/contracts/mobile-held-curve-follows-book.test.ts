import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { heldPayoff, narrowToBook } from "../../packages/shared/src/api/basket-desk.ts";

const root = resolve(__dirname, "../..");
const CE = "NIFTY26NOV25600CE";
const PE = "NIFTY26NOV25200PE";
const CE_ID = "instrument:v1:NSE:FO:NIFTY:CE:2026-11-27:25600:CE";
const PE_ID = "instrument:v1:NSE:FO:NIFTY:PE:2026-11-27:25200:PE";

/** Two lots of each wing of a short strangle, as `/v1/baskets` files the order it filled. */
function leg(over: Record<string, unknown> = {}) {
  return {
    instrumentId: CE_ID, symbol: CE, exchange: "NSE", product: "OPTIONS", side: "SELL",
    quantity: 130, entryPrice: 96.5, exitPrice: null, markPrice: 71.05, lots: 2, lotSize: 65,
    role: "short", exited: 0, bookedPnl: null, pending: false, exitSource: null, exitAt: null,
    exitNote: null, bookedBasis: null, ...over,
  };
}
function peLeg(over: Record<string, unknown> = {}) {
  return leg({ instrumentId: PE_ID, symbol: PE, entryPrice: 88.1, markPrice: 64.2, ...over });
}
function contract(over: Record<string, unknown> = {}) {
  return {
    instrumentId: CE_ID, underlying: "NIFTY", symbol: CE, expiry: "2026-11-27", strike: "25600",
    right: "CE", action: "sell", lots: 2, lotSize: 65, entryPrice: "96.50", ...over,
  };
}
function peContract(over: Record<string, unknown> = {}) {
  return contract({ instrumentId: PE_ID, symbol: PE, strike: "25200", right: "PE", entryPrice: "88.10", ...over });
}
function basket(over: Record<string, unknown> = {}) {
  return {
    id: "b1", name: "NIFTY SHORT STRADDLE", kind: "order", sourceRef: null, underlying: "NIFTY",
    expiry: "2026-11-27", spot: 25418.35, tau: 0.02, legs: [leg(), peLeg()], margin: 0, account: "9231",
    provider: "icici", attribution: "linked by its order", realized: 0, status: "open", working: null,
    tags: [], openedAt: "2026-11-24T10:00:00+05:30", closedAt: null,
    payoffLegs: [contract(), peContract()], warnings: [], charges: null, ...over,
  };
}
function bookRow(over: Record<string, unknown> = {}) {
  return {
    symbol: CE, side: "SELL", quantity: 130, entryPrice: 96.5, markPrice: 71.05, unrealizedPnl: 1654.25,
    broker: "icici", account: "9231", product: "MIS", exchange: "NFO", expiry: "2026-11-27",
    strike: "25600", right: "CE", ...over,
  };
}
const peRow = (over: Record<string, unknown> = {}) =>
  bookRow({ symbol: PE, entryPrice: 88.1, markPrice: 64.2, strike: "25200", right: "PE", ...over });

/** The peak of the strangle is the premium still on the book: 96.50 a lot CE, 88.10 a lot PE, lot 65. */
const whole = (96.5 + 88.1) * 130;
const oneCeLot = 96.5 * 65 + 88.1 * 130;

it("restates the curve at the lots the broker's book still holds", () => {
  // Nothing closed: the desk and the Builder both draw the full two lots on each wing.
  const before = heldPayoff(basket());
  expect(before?.max).toBeCloseTo(whole, 2);
  expect(whole).toBe(23998);

  // The trader squared off one CE lot inside ICICI, so this app's rows still claim two.
  const shown = narrowToBook(basket(), [bookRow({ quantity: 65 }), peRow()], true);
  expect(shown.legs[0]).toMatchObject({ quantity: 65, lots: 1, exited: 65 });
  expect(shown.payoffLegs[0]).toMatchObject({ lots: 1, lotSize: 65 });
  expect(shown.payoffLegs[1]).toMatchObject({ lots: 2, lotSize: 65 });
  const after = heldPayoff(shown);
  expect(after?.max).toBeCloseTo(oneCeLot, 2);
  expect(oneCeLot).toBe(17725.5);
  // The closed units are not lost money: they sit in the leg's own exit tally for the card to read.
  expect(shown.legs[0].exited).toBe(65);
});

it("will not narrow a basket on a book that never answered, a paper run, or a fresh fill", () => {
  // A failed or cold read is not evidence that a position is gone.
  const unanswered = basket();
  expect(narrowToBook(unanswered, [bookRow({ quantity: 65 })], false)).toBe(unanswered);
  // Paper is this app's own book, and ICICI's positions say nothing about it.
  const paper = narrowToBook(basket({ provider: "paper" }), [bookRow({ quantity: 0 })], true);
  expect(paper.payoffLegs.map(item => item.lots)).toEqual([2, 2]);
  // A basket filled minutes ago has not reached the cached snapshot yet.
  const fresh = narrowToBook(basket({ openedAt: new Date().toISOString() }), [bookRow({ quantity: 0 })], true);
  expect(fresh.payoffLegs.map(item => item.lots)).toEqual([2, 2]);
  // An order still working has no position to be contradicted about.
  const pending = basket({ legs: [leg({ pending: true }), peLeg()], payoffLegs: [contract({ lots: 2 })] });
  expect(narrowToBook(pending, [bookRow({ quantity: 0 })], true).legs[0].quantity).toBe(130);
});

it("leaves a contract the phone cannot spell exactly as it was filed", () => {
  // A hand-made basket names its legs by the broker's label, and a cash share is no ICICI option code.
  const cash = basket({
    legs: [leg({ instrumentId: "instrument:v1:NSE:EQ:RELIANCE:2026-11-24", symbol: "RELIANCE" })],
    payoffLegs: [contract({ instrumentId: "instrument:v1:NSE:EQ:RELIANCE:2026-11-24", symbol: "RELIANCE", strike: "1420", right: "EQ" })],
  });
  const kept = narrowToBook(cash, [], true);
  expect(kept).toBe(cash);
});

it("drops the wing the book no longer shows, and never counts one row twice", () => {
  const gone = narrowToBook(basket(), [peRow()], true);
  expect(gone.payoffLegs.map(item => item.symbol)).toEqual([PE]);
  expect(gone.legs[0]).toMatchObject({ quantity: 0, lots: 0, exited: 130 });
  // Two fills of one contract draw on the same holding, so the second cannot reuse the first's units.
  const twice = basket({
    legs: [leg({ quantity: 65, lots: 1 }), leg({ quantity: 65, lots: 1 }), peLeg()],
    payoffLegs: [contract({ lots: 2 }), peContract()],
  });
  const shared = narrowToBook(twice, [bookRow({ quantity: 65 }), peRow()], true);
  expect(shared.legs.slice(0, 2).map(item => item.quantity)).toEqual([65, 0]);
  expect(shared.payoffLegs[0]).toMatchObject({ lots: 1, lotSize: 65 });
  // A remainder that is not a whole lot is stated in units, so lots times lotSize is still the holding.
  const part = narrowToBook(basket(), [bookRow({ quantity: 100 }), peRow()], true);
  expect(part.legs[0].quantity).toBe(100);
  expect(part.legs[0].lots).toBe(1);
  expect(part.payoffLegs[0]).toMatchObject({ lots: 100, lotSize: 1 });
});

it("sizes the held curve by the units the rows still hold, not by their lot field", () => {
  // Prod nets a recorded close into the row itself: `quantity` is what remains, `exited` the units gone,
  // and `lots` the remainder. Subtracting the units from the lots zeroed a wing that was still open.
  const booked = basket({
    legs: [leg({ quantity: 65, lots: 1, exited: 65 }), peLeg()],
    payoffLegs: [contract({ lots: 1 }), peContract()],
  });
  const curve = heldPayoff(booked);
  expect(curve, "a partly exited wing still has a curve").not.toBeNull();
  expect(curve!.max).toBeCloseTo(oneCeLot, 2);
  // Several fills of one contract add up rather than the last row winning.
  const filled = basket({
    legs: [leg({ quantity: 65, lots: 1 }), leg({ quantity: 65, lots: 1 }), peLeg()],
    payoffLegs: [contract(), peContract()],
  });
  expect(heldPayoff(filled)!.max).toBeCloseTo(whole, 2);
  // A wing with nothing left is not drawn at all, which is what the guard was written for.
  const flat = basket({
    legs: [leg({ quantity: 0, lots: 0, exited: 130 }), peLeg()],
    payoffLegs: [contract({ lots: 0 }), peContract()],
  });
  expect(heldPayoff(flat)).toBeNull();
});

it("hands the Builder the basket the book backs, not the one the order filed", () => {
  const desk = readFileSync(resolve(root, "apps/mobile/src/components/BasketDesk.tsx"), "utf8");
  const line = desk.indexOf("narrowToBook(basket, positions.data ?? [], answered)");
  expect(line).toBeGreaterThan(-1);
  // Narrowing has to happen before the marks are copied and before any card is built from the row.
  expect(line).toBeLessThan(desk.indexOf("withBookMarks(narrowed"));
  expect(desk).toMatch(/onAdjust=\{onAdjust\}/);
});
