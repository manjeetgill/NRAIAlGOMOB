/**
 * The paper book, as the phone reads it.
 *
 * Prod already owns this list. `GET /v1/paper-trades` (`api/paper_workspace.py`, mounted from
 * `api/draft_performance.py`) reads every paper ledger the signed-in workspace has - options strategies,
 * Chartink entries, manual scanner buys, automated runs, paper baskets and the algo-managed runs - puts each
 * one into a single row shape, and prices the open ones. Every number this module returns came out of that
 * route: the phone adds no figure, and no post, patch or close is ever reached from here. The write routes
 * sit on the same prefix (`/holdings`, `/scanner-drafts/{id}/start`, `/{kind}/{id}/close`) and all of them
 * require `confirmed: true`, so the absence of a call is the whole of the read-only promise.
 *
 * Money arrives as the server's own formatted string (`services/strategy_payoff.format_amount`) and a figure
 * it could not work out arrives as `null`. Both are kept: `null` becomes no figure on screen rather than a
 * zero the engine never claimed.
 */

import { formatIST, isTodayIST } from "../utils";

/** One leg of a paper trade. Field names are the server's; a leg carries more, and none of it is rendered. */
export interface PaperLeg {
  instrumentId: string;
  label?: string | null;
  /** "buy"/"sell" from the scanner ledgers, "BUY"/"SELL" from the options one. */
  side: string;
  quantity: number;
  entryPrice?: string | number | null;
  markPrice?: string | number | null;
  exitPrice?: string | number | null;
  /** The latest traded price when the server supplied one; only the manual ledgers do. */
  ltp?: string | number | null;
  /** When this leg was last priced, and the server's own words for how much that price is worth. */
  at?: string | null;
  quality?: string | null;
  underlying?: string | null;
  expiry?: string | null;
  strike?: string | null;
  right?: string | null;
  lots?: number | null;
  lotSize?: number | null;
  /** Only the algo-managed reader sends it: the part of the leg the run still holds. */
  openQuantity?: number | null;
}

/** One paper trade as the read model builds it. `kind` names the ledger it was read out of. */
export interface PaperTrade {
  key: string;
  id: string;
  kind: string;
  name: string;
  /** The server's own name for where the trade came from: "Options strategy", "Chartink", "App scanner". */
  source: string;
  mode: string;
  managementMode: string;
  status: string;
  legs: PaperLeg[];
  grossPnl?: string | number | null;
  netPnl?: string | number | null;
  costs?: string | number | null;
  /** Prod's sentence on how this row was valued. Shown on the tab, never rewritten here. */
  basis?: string | null;
  entryAt?: string | null;
  exitAt?: string | null;
  automationId?: string | null;
  automationName?: string | null;
  notes?: string | null;
  /** The engine's own gate on a manual close, which this app does not offer. */
  canClose?: boolean;
}

/** The body of `GET /v1/paper-trades`. A ledger that failed is named, not silently missing. */
export interface PaperTradesBody {
  trades?: PaperTrade[] | null;
  /** Sentences prod wrote about the read itself - slow quotes, an incomplete ledger. */
  warnings?: string[] | null;
  /** The `kind`s whose reader did not answer, so an empty list can say why. */
  failedKinds?: string[] | null;
  asOf?: string | null;
}

/** A leg the trade still holds. An algo run names the open part; the other ledgers price the whole leg. */
const held = (leg: PaperLeg): boolean => (leg.openQuantity ?? leg.quantity) > 0;

const word = (value: unknown): string => String(value ?? "").trim();

/**
 * One of the engine's money strings as a number.
 *
 * The route sends `format_amount` output - two decimals, a leading minus, sometimes a thousands separator -
 * or `null` when it worked out nothing. Anything that is not a number stays `null`: a coerced 0 would be a
 * figure the engine never claimed, and it would pull itself into a sum.
 */
export function paperMoney(value: string | number | null | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = word(value).replace(/,/g, "").replace(/^₹/, "");
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The rows in the order the server sorted them (newest entry first), with the ledgers it could not read left out. */
export function paperRows(body: PaperTradesBody | undefined | null): PaperTrade[] {
  const rows = body?.trades;
  if (!Array.isArray(rows)) return [];
  return rows.filter((row): row is PaperTrade => !!row && Array.isArray(row.legs));
}

/**
 * Which way the trade points.
 *
 * A one-leg entry has a side. A strategy basket has a long leg and a short one, and naming either would be
 * a claim about the trade the engine never made, so a book with both says `Mixed` and the row's detail line
 * says how many legs it is mixed out of.
 */
export function paperSide(row: PaperTrade): string {
  const legs = row.legs.filter(held);
  if (legs.length === 0) return "Flat";
  const first = word(legs[0].side).toUpperCase();
  return legs.every((leg) => word(leg.side).toUpperCase() === first) ? first : "Mixed";
}

/** The line under a trade's name: the contract it holds, or how many contracts it holds. */
export function paperDetail(row: PaperTrade): string {
  const legs = row.legs.filter(held);
  if (legs.length === 0) return `${row.kind} record · nothing held`;
  if (legs.length === 1) return word(legs[0].label) || word(legs[0].instrumentId);
  const underlying = word(legs.find((leg) => leg.underlying)?.underlying);
  return `${legs.length} legs${underlying ? ` · ${underlying}` : ""}`;
}

/** The ledger's own state, in title case: open, closed, cancelled, draft. */
export function paperStatus(row: PaperTrade): string {
  const status = word(row.status).toLowerCase();
  return status ? status[0].toUpperCase() + status.slice(1) : "Unknown";
}

/** The rupee figures of the book, each with the row counts that produced them. */
export interface PaperTotals {
  net: number;
  netRows: number;
  /** The gross figures on the same terms: only the rows that carry one, counted beside the sum. */
  gross: number;
  grossRows: number;
  open: number;
  rows: number;
}

/**
 * Why a row carries no rupee figure, in prod's words.
 *
 * The route sends `null` for a P&L it could not work out, and it already named the cause on the leg it
 * failed to price: `quality` carries the quote's pedigree, and the options reader puts its own refusal
 * reason there. A blank would make a row that was never priced look like a row this phone dropped, so the
 * server's sentence is shown. A row whose legs all carry prices but still has no figure has no stated cause,
 * and gets an empty string rather than one invented here.
 */
export function priceNote(row: PaperTrade): string {
  const unpriced = row.legs.filter((leg) => held(leg) && !word(leg.markPrice) && !word(leg.exitPrice));
  for (const leg of unpriced) {
    const reason = word(leg.quality);
    if (reason) return reason;
  }
  return "";
}

/**
 * The price a one-leg trade was entered at, and what it is worth now.
 *
 * The web desk prints these two columns for a single contract and leaves them blank for a basket, which has
 * no one entry price; the row's detail line already says how many legs it is made of. The same rule holds
 * here, so both answer null as soon as a row holds more than one leg.
 *
 * "Now" is the frozen exit price once the engine has closed the trade, never the last mark it happened to see;
 * an open trade reads the latest traded price when the server sent one, and otherwise the saved mark. Nothing
 * is recomputed - each figure is the server's own string read as a number.
 */
export function paperEntryPrice(row: PaperTrade): number | null {
  return row.legs.length === 1 ? paperMoney(row.legs[0]?.entryPrice) : null;
}

export function paperCurrentPrice(row: PaperTrade): number | null {
  if (row.legs.length !== 1) return null;
  const leg = row.legs[0];
  if (word(row.status).toLowerCase() === "closed") return paperMoney(leg?.exitPrice);
  return paperMoney(leg?.ltp) ?? paperMoney(leg?.markPrice);
}

/**
 * The sums the paper tab is read for.
 *
 * Only rows the engine priced are added, and the counts travel with the figure: a net P&L built from 4 of
 * 26 rows is a different claim than one that reads as the whole book. Nothing here sums a leg - the trade
 * row already carries the server's net figure, charges and all. Gross is summed on the same terms, because
 * it no longer has a column of its own and the card is the only place it is still claimed.
 */
export function paperTotals(rows: readonly PaperTrade[]): PaperTotals {
  let net = 0;
  let netRows = 0;
  let gross = 0;
  let grossRows = 0;
  let open = 0;
  for (const row of rows) {
    const value = paperMoney(row.netPnl);
    if (value !== null) {
      net += value;
      netRows += 1;
    }
    const grossValue = paperMoney(row.grossPnl);
    if (grossValue !== null) {
      gross += grossValue;
      grossRows += 1;
    }
    if (word(row.status).toLowerCase() === "open") open += 1;
  }
  return { net, netRows, gross, grossRows, open, rows: rows.length };
}

/**
 * What the read itself says about the rows underneath it.
 *
 * Prod writes these sentences when a ledger is slow or a quote pass came back short, and it sends an empty
 * `warnings` list for a clean read. A trader looking at a paper book has to know whether a missing row was
 * never opened or merely not loaded, so the screen shows every line the server sent, in the server's words.
 */
export function paperWarnings(body: PaperTradesBody | undefined | null): string[] {
  const lines = body?.warnings;
  if (!Array.isArray(lines)) return [];
  return lines.map(word).filter(Boolean);
}

/**
 * When a trade was opened, in as few characters as a table column has.
 *
 * A row entered today is timed and a row from an earlier session is dated, the same way the broker
 * connection and the basket desk stamp their own ages: a paper book holds trades for weeks, so a column of
 * times would say nothing about which session they belong to. The date is written "24 Nov" rather than
 * `2026-11-24` because the column that holds it is about fifty dp wide: an ISO date is ellipsised on every
 * row, and a half-shown date names nothing.
 */
export function entryStamp(row: PaperTrade): string {
  return stamp(row.entryAt);
}

/** When it was closed, or empty while the engine still holds it. */
export function exitStamp(row: PaperTrade): string {
  return stamp(row.exitAt);
}

function stamp(value: unknown): string {
  const at = word(value);
  if (!at || !Number.isFinite(Date.parse(at))) return "";
  return isTodayIST(at)
    ? formatIST(at, { dateStyle: undefined, timeStyle: "short" })
    : formatIST(at, { dateStyle: undefined, timeStyle: undefined, month: "short", day: "2-digit" });
}
