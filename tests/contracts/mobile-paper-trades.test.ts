import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { createApiClient } from "../../packages/shared/src/api/client.ts";
import {
  entryStamp,
  exitStamp,
  paperCurrentPrice,
  paperDetail,
  paperEntryPrice,
  paperMoney,
  paperRows,
  paperSide,
  paperStatus,
  paperTotals,
  paperWarnings,
  priceNote,
  type PaperTrade,
} from "../../packages/shared/src/api/paper-trades.ts";

const root = resolve(__dirname, "../..");
const read = (path: string) => resolve(root, path);
const hooks = readFileSync(read("packages/shared/src/api/hooks.ts"), "utf8");
const desk = readFileSync(read("packages/shared/src/api/basket-desk.ts"), "utf8");
const inbox = readFileSync(read("packages/shared/src/api/order-inbox.ts"), "utf8");
const barrel = readFileSync(read("packages/shared/src/api/index.ts"), "utf8");
const portfolio = readFileSync(read("apps/mobile/app/(tabs)/portfolio.tsx"), "utf8");

/** One engine row, as `paper_workspace.trade()` builds it: money is a string, an unknown figure is null. */
const trade = (over: Partial<PaperTrade>): PaperTrade => ({
  key: "manual:1",
  id: "1",
  kind: "manual",
  name: "Manual paper buy",
  source: "App scanner",
  mode: "manual",
  managementMode: "manual",
  status: "open",
  legs: [{ instrumentId: "NSE:EQ:TATA:MARGIN", label: "NSE:TATA", side: "buy", quantity: 10 }],
  grossPnl: "150.00",
  netPnl: "120.50",
  costs: "29.50",
  basis: "Simulated prices.",
  entryAt: "2026-11-20T04:35:00+00:00",
  exitAt: null,
  ...over,
});

/**
 * The phone reads prod's paper book and adds nothing to it.
 *
 * `GET /v1/paper-trades` already merges every paper ledger the workspace has into one row shape with its own
 * money strings. The mobile tab is a reader of that body, so the contract worth pinning is the one the owner
 * asked for: read-only. Nothing here may place, edit or close a paper trade, and nothing here may let a
 * simulated row into the two live tabs.
 */

describe("the money a paper row carries is the engine's", () => {
  it("reads the server's formatted strings without rounding them into a claim", () => {
    expect(paperMoney("120.50")).toBe(120.5);
    expect(paperMoney("-1,234.00")).toBe(-1234);
    expect(paperMoney("₹80.00")).toBe(80);
    expect(paperMoney(42)).toBe(42);
  });

  it("keeps a figure the engine never worked out as no figure, not as zero", () => {
    expect(paperMoney(null)).toBeNull();
    expect(paperMoney(undefined)).toBeNull();
    expect(paperMoney("")).toBeNull();
    expect(paperMoney("None")).toBeNull();
    expect(paperMoney(Number.NaN)).toBeNull();
  });

  it("sums only the rows that carry a net figure, and counts the rows it skipped", () => {
    const totals = paperTotals([
      trade({ key: "a", netPnl: "100.00" }),
      trade({ key: "b", netPnl: "-40.00", status: "closed" }),
      trade({ key: "c", netPnl: null }),
    ]);
    expect(totals).toEqual({ net: 60, netRows: 2, gross: 450, grossRows: 3, open: 2, rows: 3 });
  });

  it("sums gross on its own terms, because the card is the only place it is still claimed", () => {
    const totals = paperTotals([
      trade({ key: "a", grossPnl: "100.00", netPnl: "80.00" }),
      trade({ key: "b", grossPnl: null, netPnl: null }),
    ]);
    expect(totals.gross).toBe(100);
    expect(totals.grossRows).toBe(1);
    expect(totals.netRows).toBe(1);
  });

  it("reports an empty book as no figures rather than a flat zero", () => {
    expect(paperTotals([])).toEqual({ net: 0, netRows: 0, gross: 0, grossRows: 0, open: 0, rows: 0 });
  });
});

describe("a row with no figure says why in the server's words", () => {
  it("quotes the sentence prod put on the leg it could not price", () => {
    const legs = [{ instrumentId: "a", side: "buy", quantity: 1, quality: "Saved strategy reference" }];
    expect(priceNote(trade({ legs }))).toBe("Saved strategy reference");
  });

  it("says nothing for a leg that was priced, and nothing for one with no stated reason", () => {
    expect(priceNote(trade({ legs: [{ instrumentId: "a", side: "buy", quantity: 1, markPrice: "104.20", quality: "Verified market price" }] })))
      .toBe("");
    expect(priceNote(trade({ legs: [{ instrumentId: "a", side: "buy", quantity: 1, exitPrice: "96.00" }] }))).toBe("");
    expect(priceNote(trade({ legs: [{ instrumentId: "a", side: "buy", quantity: 1 }] }))).toBe("");
  });

  it("does not blame a leg the run already came out of", () => {
    const legs = [
      { instrumentId: "a", side: "buy", quantity: 1, openQuantity: 0, quality: "Quote window closed" },
      { instrumentId: "b", side: "buy", quantity: 1 },
    ];
    expect(priceNote(trade({ legs }))).toBe("");
  });
});

describe("a row is described by what the engine holds", () => {
  it("names the side a single-leg trade points", () => {
    expect(paperSide(trade({}))).toBe("BUY");
    expect(paperSide(trade({ legs: [{ instrumentId: "x", side: "SELL", quantity: 2 }] }))).toBe("SELL");
  });

  it("refuses to call a two-leg strategy one-sided", () => {
    const legs = [
      { instrumentId: "a", side: "buy", quantity: 250 },
      { instrumentId: "b", side: "sell", quantity: 250 },
    ];
    expect(paperSide(trade({ legs }))).toBe("Mixed");
    expect(paperDetail(trade({ legs }))).toBe("2 legs");
  });

  it("counts a leg the run has already exited as nothing held", () => {
    const legs = [{ instrumentId: "a", side: "buy", quantity: 250, openQuantity: 0 }];
    expect(paperSide(trade({ legs }))).toBe("Flat");
    expect(paperDetail(trade({ legs }))).toBe("manual record · nothing held");
  });

  it("shows the one contract a single-leg trade holds", () => {
    const one = trade({ legs: [{ instrumentId: "x", label: "RELIANCE 2500 CE · 27-Nov", side: "sell", quantity: 130 }] });
    expect(paperDetail(one)).toBe("RELIANCE 2500 CE · 27-Nov");
  });

  it("names the underlying a multi-leg trade was built on", () => {
    const legs = [
      { instrumentId: "a", side: "buy", quantity: 1, underlying: "NIFTY" },
      { instrumentId: "b", side: "sell", quantity: 1, underlying: "NIFTY" },
    ];
    expect(paperDetail(trade({ legs }))).toBe("2 legs · NIFTY");
  });

  it("titles the state in words rather than dropping the ledger's own", () => {
    expect(paperStatus(trade({ status: "open" }))).toBe("Open");
    expect(paperStatus(trade({ status: "cancelled" }))).toBe("Cancelled");
    expect(paperStatus(trade({ status: "" }))).toBe("Unknown");
  });

  it("says why rows are blank above the table, where a sentence has room", () => {
    expect(portfolio).toContain("priceNote(row)");
    expect(portfolio).toContain("Trades with no figure:");
  });
});

describe("a price column claims the engine's price, not one derived here", () => {
  const leg = (over: Partial<PaperTrade["legs"][number]>) => [{ instrumentId: "x", side: "buy", quantity: 1, ...over }];

  it("reads the entry price the server sent for a one-leg row", () => {
    expect(paperEntryPrice(trade({ legs: leg({ entryPrice: "84.25" }) }))).toBe(84.25);
    expect(paperEntryPrice(trade({ legs: leg({ entryPrice: null }) }))).toBeNull();
  });

  it("prices an open row at the latest traded price, falling back to the saved mark", () => {
    expect(paperCurrentPrice(trade({ legs: leg({ ltp: "96.10", markPrice: "95.80" }) }))).toBe(96.1);
    expect(paperCurrentPrice(trade({ legs: leg({ markPrice: "95.80" }) }))).toBe(95.8);
    expect(paperCurrentPrice(trade({ legs: leg({}) }))).toBeNull();
  });

  it("freezes a closed row at its exit price rather than the last mark it saw", () => {
    expect(paperCurrentPrice(trade({ status: "closed", legs: leg({ exitPrice: "2918.75", markPrice: "2930.00" }) })))
      .toBe(2918.75);
  });

  it("leaves both cells quiet on a basket, which has no one entry or current price", () => {
    const legs = [
      { instrumentId: "a", side: "buy", quantity: 1, entryPrice: "10.00", markPrice: "12.00" },
      { instrumentId: "b", side: "sell", quantity: 1, entryPrice: "20.00", markPrice: "18.00" },
    ];
    expect(paperEntryPrice(trade({ legs }))).toBeNull();
    expect(paperCurrentPrice(trade({ legs }))).toBeNull();
  });

  it("draws both columns and keeps gross off the row, where seven columns cannot fit", () => {
    expect(portfolio).toContain('label: "Entry ₹", width: 54');
    expect(portfolio).toContain('label: "Current ₹", width: 54');
    expect(portfolio).toContain("gross ${sumText(summary.gross)} on the same ${summary.grossRows}");
    expect(portfolio).not.toContain('label: "Gross ₹"');
  });
});

describe("the paper table fits the phone it is drawn on", () => {
  it("keeps its columns inside the 336 dp a 360 dp screen has, so nothing is squeezed into an ellipsis", () => {
    const columns = portfolio.slice(
      portfolio.indexOf("const PAPER_COLUMNS"),
      portfolio.indexOf("export default function PortfolioScreen"),
    );
    const widths = Array.from(columns.matchAll(/width: (\d+)/g)).map((match) => Number(match[1]));
    expect(widths).toHaveLength(6);
    expect(widths.reduce((sum, width) => sum + width, 0)).toBeLessThanOrEqual(336);
  });
});

describe("dates read as the trader's own session", () => {
  it("says nothing for a row the engine never timestamped", () => {
    expect(entryStamp(trade({ entryAt: null }))).toBe("");
    expect(entryStamp(trade({ entryAt: "not a date" }))).toBe("");
    expect(exitStamp(trade({ exitAt: null }))).toBe("");
  });

  it("dates a trade opened in an earlier session and times one opened today", () => {
    const older = new Date(Date.now() - 3 * 86_400_000).toISOString();
    // Short enough for the column: an ISO date is ellipsised on every row ("2026-11-…"), which names nothing.
    expect(entryStamp(trade({ entryAt: older }))).toMatch(/^\d{2} [A-Za-z]{3}$/);
    expect(exitStamp(trade({ entryAt: older, exitAt: older }))).toMatch(/^\d{2} [A-Za-z]{3}$/);
    expect(entryStamp(trade({ entryAt: new Date().toISOString() }))).not.toBe("");
  });
});

describe("the body is read as sent, and a ledger that failed is not a silent gap", () => {
  it("treats a missing or malformed trades list as an empty book", () => {
    expect(paperRows(undefined)).toEqual([]);
    expect(paperRows({ trades: null })).toEqual([]);
    expect(paperRows({ trades: [trade({}), null as unknown as PaperTrade] })).toHaveLength(1);
  });

  it("drops a row with no legs rather than painting a row it cannot describe", () => {
    expect(paperRows({ trades: [{ ...trade({}), legs: "none" as unknown as [] }] })).toEqual([]);
  });

  it("keeps prod's sentences about the read", () => {
    expect(paperWarnings({ warnings: ["  ", "Options paper records could not be loaded."] })).toEqual(
      ["Options paper records could not be loaded."]);
    expect(paperWarnings({})).toEqual([]);
    expect(paperWarnings(undefined)).toEqual([]);
  });
});

describe("the book is read priced, once, and never on a timer", () => {
  it("asks the route's own parameter for the priced rows and nothing else", () => {
    expect(hooks).toContain('client.get<PaperTradesBody>("/v1/paper-trades", { params: { valuation: "current" }, timeout: null })');
    expect(hooks).toContain("queryKey: queryKeys.paperTrades.current()");
    // The stored phase answered in the time a database read takes, and it had no net and no current price on
    // any open trade to show for it. It is not read, and its cache key is gone with it.
    expect(hooks).not.toContain('valuation: "stored"');
    expect(hooks).not.toContain("queryKeys.paperTrades.stored");
  });

  it("refuses to put the fan-out on a timer, a focus change or a retry loop", () => {
    const hook = hooks.slice(hooks.indexOf("const usePaperTrades"), hooks.indexOf("const usePaperTrades") + 1200);
    expect(hook).toContain("refetchInterval: false");
    expect(hook).toContain("refetchOnWindowFocus: false");
    expect(hook).toContain("retry: false");
    expect(hook).toContain("timeout: null");
  });

  it("shows a waiting screen instead of an unpriced book, and says nothing about phases", () => {
    // The old failure was the tab blanking a book it had already painted because the price pass timed out.
    // The answer is not to paint a half-book while it runs: rows arrive priced or they do not arrive.
    expect(portfolio).toContain("if (paperRead.isPending)");
    expect(portfolio).toContain("Reading the paper book and its current prices…");
    expect(portfolio).not.toContain("paperPriceNote");
    expect(portfolio).not.toContain("awaitingPrices");
    expect(portfolio).not.toContain("pricesFailed");
    // Prod's own reasons for a row it could not price even now still go on screen.
    expect(portfolio).toContain("Trades with no figure:");
    expect(portfolio).toContain("warningLines(paperNotes)");
  });
});

describe("the phone does not abandon a read the server left open", () => {
  /** A server that answers only after `ms`, and honours the abort the phone could hand it. */
  const answersAfter = (ms: number) => async (_url: string, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify({ trades: [] }), { status: 200 })), ms);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("The operation was aborted.", "AbortError"));
      });
    });

  const api = () => createApiClient({
    baseUrl: "https://paper.test",
    wsUrl: "wss://paper.test",
    getToken: async () => null,
    setToken: async () => {},
    clearToken: async () => {},
  });

  it("still bounds an ordinary call at its default budget", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", answersAfter(60_000));
    try {
      const failed = api().get("/v1/paper-trades").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(failed).resolves.toMatchObject({ status: 408, code: "TIMEOUT" });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("waits out a four-minute price pass when the call asks for no budget", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", answersAfter(240_000));
    try {
      const read = api().get("/v1/paper-trades", { params: { valuation: "current" }, timeout: null });
      await vi.advanceTimersByTimeAsync(240_000);
      // The body arrives instead of the phone inventing a deadline the server never agreed to.
      await expect(read).resolves.toEqual({ trades: [] });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("never calls a caller's cancellation a request timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", answersAfter(60_000));
    try {
      const caller = new AbortController();
      let settled = false;
      const read = api().get("/v1/paper-trades", { timeout: null, signal: caller.signal })
        .catch((error: unknown) => error)
        .then((value) => { settled = true; return value; });
      // A whole old default budget, and the phone still has not given up on the call.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(settled).toBe(false);
      caller.abort();
      const error = await read;
      expect((error as DOMException).name).toBe("AbortError");
      expect(error).not.toMatchObject({ status: 408 });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("nothing on the phone may change the paper book", () => {
  it("reaches only the list route, never an entry, edit or close on the same prefix", () => {
    expect(hooks).not.toMatch(/paper-trades\/(holdings|scanner-drafts|\$|.*close)/);
    expect(portfolio).not.toMatch(/client\.(post|patch|put|delete)/);
    for (const write of ["usePlaceOrder", "useExitLeg", "useRecordExitPrice", "useRemoveLeg", "useCloseBasket", "useStartLiveCopy", "useCloseRun"]) {
      expect(portfolio).not.toContain(write);
    }
  });

  it("gives the paper table no row press, so no tap can open a ticket", () => {
    const paperView = portfolio.slice(
      portfolio.indexOf("const renderPaper"),
      portfolio.indexOf("return (\n    <View style={styles.container}>"),
    );
    expect(paperView.length).toBeGreaterThan(200);
    expect(paperView).toContain("rows={paperList}");
    expect(paperView).not.toContain("onRowPress");
  });

  it("hides the new-order button while the paper tab is on screen", () => {
    expect(portfolio).toContain('{tab === "paper" ? null : (');
    expect(portfolio).toContain('accessibilityLabel="New order"');
  });

  it("reads the book only while its own tab is the one the trader is looking at", () => {
    expect(portfolio).toContain('usePaperTrades({ enabled: focused && tab === "paper" })');
  });
});

describe("the paper tab stays out of the live book", () => {
  it("keeps the live desk's exclusion of simulated baskets", () => {
    expect(desk).toContain('basket.kind === "run" && basket.provider !== "paper"');
    expect(desk).toContain('if (basket.provider === "paper") return basket;');
  });

  it("keeps the inbox live-only, which is why the paper rows need a tab of their own", () => {
    expect(hooks).toContain("liveNotices(await client.get<OrderInboxBody>");
    expect(inbox).toContain('return rows.filter(row => row && row.mode === "live");');
  });

  it("feeds paper rows to no live marker, so a simulated price can never stream a broker row", () => {
    expect(portfolio).toContain("markPositions(savedPositions, feed.quotes, underlyings)");
    expect(portfolio).not.toContain("markPositions(prodPaper");
    expect(portfolio).not.toContain("markHoldings(prodPaper");
  });

  it("exports the reader from the barrel the screens import", () => {
    for (const name of ["paperRows", "paperSide", "paperDetail", "paperStatus", "paperTotals", "paperWarnings", "paperMoney", "paperEntryPrice", "paperCurrentPrice", "entryStamp", "exitStamp", "priceNote"]) {
      expect(barrel).toContain(`${name},`);
    }
    expect(barrel).toContain('} from "./paper-trades";');
  });
});
