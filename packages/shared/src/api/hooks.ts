/**
 * TanStack Query Hooks - Shared data fetching for web and mobile
 *
 * Provides typed hooks for all /v1/* endpoints
 * Uses the shared ApiClient for consistent behavior
 */

import { useEffect, useMemo, useRef } from "react";
import { useQuery, useQueries, useMutation, useQueryClient, keepPreviousData, UseQueryOptions, UseMutationOptions, QueryClient } from "@tanstack/react-query";
import { createApiClient, ApiClient, ApiError } from "./client";
import { brokerConnections, type BrokerConnection, type ProviderTimestamps } from "./broker-connection";
import { readMfaStatus, type MfaStatus } from "./security";
import { subscribeSSE, subscribeSSEEvents, type SseSubscription } from "./sse";
import { liveNotices, type OrderInboxBody, type OrderNotice } from "./order-inbox";
import type { PaperTradesBody } from "./paper-trades";
import { COMMAND_WAIT_TRIES, SETTLED_STATES, type BrokerCommand, type CommandIn } from "./broker-command";
import type { SectorRotationBody } from "./sector-rotation";
import { quoteStreamCarries } from "./websocket";
import { Constants } from "../constants";
import { formatISTDate } from "../utils";

/**
 * Stream first, REST as a safety net (owner, 25 Nov 2026: "use websocket and SSE instead of REST").
 * While the price socket or the account stream is alive, a screen re-reads REST only this often;
 * when the stream is down it falls back to its normal poll.
 */
const STREAM_SAFETY_POLL_MS = 2 * 60 * 1000;
const CLOSED_CHAIN_POLL_MS = 60 * 1000;
/** The seed a cold watchlist waits for is reused for exactly this long, so asking faster repeats the same work. */
const SEED_POLL_MS = 5_000;
const SEED_POLL_TRIES = 3;
/** A ticket that the order stream is not feeding is re-read this often; the stream itself needs no timer. */
const ORDER_POLL_MS = 60_000;
/** Algo entries and exits are execution intents, so one burst of frames is one re-read of the live-trades list. */
const LIVE_TRADES_DEBOUNCE_MS = 1_000;
/**
 * The instrument ids a screen ticks from the price socket, read when a poll is scheduled. Only a screen
 * that passes one may slow its REST read, and only while every one of those ids is ticking
 * (quoteStreamCarries). null means the screen shows something the socket cannot carry.
 */
export type StreamedIds = () => readonly string[] | null;

/**
 * One account-stream frame, one GET. Positions and the account body come from the same route and the
 * account read seeds the positions cache, so only one of them re-reads: the account when a screen is
 * showing it, else the positions list. The other is only marked stale.
 */
export function rereadAccountOnFrame(queryClient: QueryClient): void {
  const accountKey = queryKeys.brokerAccount.icici();
  const positionsKey = queryKeys.positions.open();
  const account = queryClient.getQueryCache().find({ queryKey: accountKey, exact: true });
  const [read, mark] = account && account.getObserversCount() > 0 ? [accountKey, positionsKey] : [positionsKey, accountKey];
  void queryClient.invalidateQueries({ queryKey: read, exact: true });
  void queryClient.invalidateQueries({ queryKey: mark, exact: true, refetchType: "none" });
}

/** At most one call per `ms`: the first runs at once, later ones inside the window share one trailing run. */
export function throttleReread(run: () => void, ms: number) {
  let last = -Infinity;
  let trailing: ReturnType<typeof setTimeout> | null = null;
  const fire = () => { last = Date.now(); run(); };
  return {
    request() {
      const wait = ms - (Date.now() - last);
      if (wait <= 0) return fire();
      if (!trailing) trailing = setTimeout(() => { trailing = null; fire(); }, wait);
    },
    cancel() { if (trailing) clearTimeout(trailing); trailing = null; },
  };
}
let accountStream: SseSubscription | null = null;
let accountStreamUsers = 0;
let alertStream: SseSubscription | null = null;
let alertStreamUsers = 0;
let orderStream: SseSubscription | null = null;
let orderStreamUsers = 0;
const orderStreamHandlers = new Set<(event: string, payload: unknown) => void>();
/** Which named events the connection opened right now has actually delivered. Cleared the moment it reconnects. */
let orderStreamEvents = new Set<string>();

/** True while the order stream is delivering any frame, including a keepalive — which is not what a screen gates a read on. */
function orderStreamAlive(): boolean {
  return orderStream !== null && orderStream.alive();
}

/**
 * True while the stream is both up and known to carry this event, which is not the same fact as being up.
 *
 * `alive` only means bytes arrived, and a keepalive arrives on a stream whose event the server never sends —
 * on a build before the GTT frames existed that is every connection. A screen that stops its timer on
 * `orderStreamAlive` alone therefore freezes the moment it connects, and TanStack re-reads `refetchInterval`
 * only after a settled fetch, so a `false` here is never picked up again until something else changes. Each
 * consumer keeps its 60 s timer and skips only the read inside it, which is why the answer has to name the
 * event rather than the connection.
 */
export function orderStreamCarries(event: string): boolean {
  return orderStreamAlive() && orderStreamEvents.has(event);
}

function noteOrderStreamEvent(event: string): void {
  orderStreamEvents.add(event);
}

/**
 * Follows the one `/v1/broker-auth/order/stream` every screen that tracks an execution shares, opening it the
 * first time a screen asks and closing it when the last one lets go. Returns the detach.
 *
 * The server answers two named events on it: `order` carries `{intents, asOf}` — the execution rows and their
 * legs, re-checked once a second and sent only when something moved, with finished intents kept for ten
 * minutes — and `gtt` carries `{gtts, asOf}`, the same rows `GET /v1/orders/gtt` returns, re-checked every five
 * seconds with the first frame sent on connect. Each consumer takes the event it reads, so the ticket, the GTT
 * list and Algo Lab hold one connection between them instead of three.
 */
export function subscribeOrderStream(onEvent: (event: string, payload: unknown) => void): () => void {
  orderStreamHandlers.add(onEvent);
  orderStreamUsers += 1;
  if (!orderStream) {
    orderStreamEvents = new Set();
    orderStream = subscribeSSEEvents(`${Constants.API.BASE_URL}/v1/broker-auth/order/stream`, (event, data) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(data) as unknown;
      } catch {
        // A keepalive carries no body, so it keeps the connection alive without ever naming an event. That is
        // the difference between a stream the screens may trust and a stream they must keep polling.
        return;
      }
      noteOrderStreamEvent(event);
      for (const listener of orderStreamHandlers) listener(event, payload);
    });
  }
  return () => {
    orderStreamHandlers.delete(onEvent);
    orderStreamUsers -= 1;
    if (orderStreamUsers === 0 && orderStream) {
      orderStream.close();
      orderStream = null;
    }
  };
}

/** The hook a screen uses. A re-render on every tick never re-arms the connection, only a mount or unmount does. */
export function useOrderStream(onEvent: (event: string, payload: unknown) => void, wanted = true): void {
  const latest = useRef(onEvent);
  latest.current = onEvent;
  useEffect(() => {
    if (!wanted) return;
    return subscribeOrderStream((event, payload) => latest.current(event, payload));
  }, [wanted]);
}

/** One leg as the order stream names it: the projection of the server's own execution row. */
export interface OrderStreamLeg {
  index?: number;
  state?: string | null;
  filledQuantity?: number | string | null;
  averagePrice?: number | string | null;
  brokerOrderId?: string | null;
  message?: string | null;
}

/** One instruction as the order stream names it, keyed by the `client_id` the ticket was sent with. */
export interface OrderStreamIntent {
  client_id?: string | null;
  clientId?: string | null;
  status?: string | null;
  message?: string | null;
  legs?: OrderStreamLeg[] | null;
}

/** The `order` frame is `{intents: [...], asOf}`; anything else carries no instruction. */
export function orderFrameIntents(payload: unknown): OrderStreamIntent[] {
  const intents = (payload as { intents?: unknown } | null)?.intents;
  return Array.isArray(intents) ? (intents as OrderStreamIntent[]) : [];
}

/** The `gtt` frame is `{gtts: [...], asOf}` with the same rows as GET /v1/orders/gtt; null means no list. */
export function orderFrameGtts<T>(payload: unknown): T[] | null {
  const gtts = (payload as { gtts?: unknown } | null)?.gtts;
  return Array.isArray(gtts) ? (gtts as T[]) : null;
}

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
const count = (value: unknown): number | null => {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/**
 * Fold one order-stream intent into the ticket body already in the cache, so a leg repaints from the frame
 * instead of paying a REST read for it.
 *
 * Only fields the frame actually carries are written: the frame is the execution row, while the ticket body
 * also holds the basket name, the phase and the cancel flag that only the REST route returns, and those stay
 * as they were read. A leg the frame does not name is left alone, so a partial frame never blanks a row.
 */
export function applyOrderFrame(snapshot: OrderSnapshot, intent: OrderStreamIntent): OrderSnapshot {
  const legs = Array.isArray(intent.legs) ? intent.legs : [];
  const byIndex = new Map<number, OrderStreamLeg>();
  for (const leg of legs) {
    if (leg && typeof leg.index === "number") byIndex.set(leg.index, leg);
  }
  const status = text(intent.status);
  return {
    ...snapshot,
    status: status ?? snapshot.status,
    message: intent.message === undefined ? snapshot.message : intent.message,
    orders: snapshot.orders.map((leg) => {
      const frame = byIndex.get(leg.index);
      if (!frame) return leg;
      const state = text(frame.state);
      return {
        ...leg,
        state: state ?? leg.state,
        filledQuantity: frame.filledQuantity === undefined ? leg.filledQuantity : count(frame.filledQuantity),
        averagePrice: frame.averagePrice === undefined ? leg.averagePrice : text(frame.averagePrice),
        orderId: frame.brokerOrderId === undefined ? leg.orderId : text(frame.brokerOrderId),
        message: frame.message === undefined ? leg.message : frame.message,
      };
    }),
  };
}

/**
 * While the server seeds a cold watchlist's prices it answers `pricesPending`, and the socket prices the rows
 * the moment that seed lands, so the REST read only exists to catch the seed: three tries at the quote TTL
 * (a batch read is reused for exactly that long), then the page falls back to its ordinary safety net instead
 * of starting another seed every five seconds for the rest of the session.
 */
export function watchlistPoll(pricesPending: boolean | undefined, dataUpdateCount: number, streamedCarries: boolean): number {
  if (pricesPending && dataUpdateCount <= SEED_POLL_TRIES) return SEED_POLL_MS;
  return streamedCarries ? STREAM_SAFETY_POLL_MS : 15_000;
}

/** The server's own ceiling, documented as "comfortably the whole ladder", so a read never hides strikes. */
const FULL_WINDOW = 400;

/** How long a full-ladder read stays good. See `useOptionChains` for why this runs longer than a chain. */
const LADDER_STALE_MS = 5 * 60 * 1000;

/** The periods `/v1/technical-events/evidence` accepts, copied from its own Literal. */
const EVIDENCE_TIMEFRAMES = new Set(["1d", "1w", "1M", "1h", "30m", "15m"]);

/**
 * Leg states prod still moves on. Anything else is where the basket landed, so a screen following one
 * instruction can stop asking without guessing at a finish.
 */
const UNSETTLED_LEG_STATES = new Set(["queued", "dispatching", "acknowledged", "unknown", "partially_filled"]);

// Query params type - TanStack Query expects string | number | boolean values
export type QueryParams = Record<string, string | number | boolean | null | undefined>;

/** Which saved scan one chart read is about. The server keys evidence on all four, so the identity that
 *  asks is the identity that caches: a row from a run and a row from the standing scan never share an entry. */
export interface ScannerEvidenceIdentity {
  instrument: string;
  session: string;
  timeframe: string;
  runId?: string;
}

/** The exact query one saved scan is read with, plus the period it was asked under after the server's own
 *  Literal is applied. Split out so a test can see what goes on the wire without rendering a screen. */
export function evidenceRequest(identity: ScannerEvidenceIdentity): { path: string; timeframe: string } {
  const timeframe = EVIDENCE_TIMEFRAMES.has(identity.timeframe) ? identity.timeframe : "1d";
  const path = `/v1/technical-events/evidence?instrument=${encodeURIComponent(identity.instrument)}`
    + `&session=${encodeURIComponent(identity.session)}&timeframe=${timeframe}`
    + (identity.runId ? `&run_id=${encodeURIComponent(identity.runId)}` : "");
  return { path, timeframe };
}

// Query key factory for consistent cache keys
export const queryKeys = {
  // Auth
  auth: {
    me: () => ["auth", "me"] as const,
    brokerConnection: () => ["auth", "broker-connection"] as const,
    mfa: () => ["auth", "mfa"] as const,
  },

  // Baskets. Prod serves the whole desk from GET /v1/baskets - there is no single-basket read, so a
  // write invalidates the list it came from rather than a detail key nothing can fetch.
  baskets: {
    all: (source?: string) => ["baskets", source ?? "all"] as const,
    history: (params?: QueryParams) => ["baskets", "history", params] as const,
  },

  // Positions
  positions: {
    open: (broker?: string) => ["positions", "open", broker ?? "all"] as const,
    closed: (params?: QueryParams) => ["positions", "closed", params] as const,
  },

  // The paper book, in the two phases the route itself offers. `stored` is the engine's own rows with no
  // vendor re-pricing, so it answers without waiting on a broker; `current` is the same body priced now.
  paperTrades: {
    stored: () => ["paper-trades", "stored"] as const,
    current: () => ["paper-trades", "current"] as const,
  },

  // The whole ICICI account response: funds, holdings and positions arrive in one body, so the
  // Portfolio screen reads its state from this key while the rows keep their own.
  brokerAccount: {
    icici: () => ["broker-account", "icici"] as const,
  },

  // Watchlist
  watchlist: {
    list: (number: number) => ["watchlist", "list", number] as const,
    builtin: (name: string, page: number) => ["watchlist", "builtin", name, page] as const,
    search: (query: string) => ["watchlist", "search", query] as const,
  },

  // Option Chain
  optionChain: {
    chain: (underlying: string, expiry: string, window?: number) => ["option-chain", "chain", underlying, expiry || "auto", window ?? "default"] as const,
    underlyings: () => ["option-chain", "underlyings"] as const,
    // The analysis body is the key: the server answers a POST, and two different baskets must never
    // share one cached curve.
    analysis: (body: StrategyAnalysisRequest) => ["option-chain", "analysis", body] as const,
    margin: (body: MarginRequest) => ["option-chain", "margin", body] as const,
  },

  // Orders
  orders: {
    intents: (params?: QueryParams) => ["orders", "intents", params] as const,
    live: ["orders", "live"] as const,
    ticket: (symbol: string) => ["orders", "ticket", symbol] as const,
    quote: (exchange: string, symbol: string) => ["orders", "quote", exchange, symbol] as const,
    destinations: () => ["orders", "destinations"] as const,
    snapshot: (clientId: string) => ["orders", "snapshot", clientId] as const,
    gtt: () => ["orders", "gtt"] as const,
  },

  // The order inbox prod projects for the signed-in owner (GET /v1/alerts/orders). One cache, read by the
  // toast above every screen, which is the only notice surface the phone has.
  alerts: {
    orderInbox: () => ["alerts", "order-inbox"] as const,
  },

  // Market Data
  market: {
    quotes: (symbols: string[]) => ["market", "quotes", symbols.sort().join(",")] as const,
    indices: () => ["market", "indices"] as const,
    depth: (symbol: string) => ["market", "depth", symbol] as const,
  },

  // Scanner/Automations
  scanner: {
    automations: () => ["scanner", "automations"] as const,
    liveTrades: () => ["scanner", "live-trades"] as const,
    results: (params?: QueryParams) => ["scanner", "results", params] as const,
    technicalEvents: () => ["scanner", "technical-events"] as const,
    evidence: (identity: ScannerEvidenceIdentity) => ["scanner", "evidence", identity] as const,
  },

  // The stored end-of-day sector dataset. One body carries all four periods and every constituent, so the
  // board and the buildup table under it are the same cache key — a period switch never reads again.
  sectorRotation: {
    body: () => ["sector-rotation"] as const,
  },

  // Algo Lab
  algoLab: {
    fleet: () => ["algo-lab", "fleet"] as const,
    // The engine's own managed runs, which is the only honest source for "what is running now".
    engine: () => ["algo-lab", "engine", "runs"] as const,
    // /v1/strategy-drafts carries the saved strategy copies; /v1/algo-lab/drafts is not a real route.
    drafts: () => ["algo-lab", "drafts"] as const,
    strategyDrafts: () => ["strategy-drafts", "list"] as const,
    draftDetail: (id: string) => ["strategy-drafts", "detail", id] as const,
    liveReadiness: () => ["scanner-automations", "live-readiness"] as const,
    strategies: (params?: QueryParams) => ["algo-lab", "strategies", params] as const,
  },

  // Terminal
  terminal: {
    /** `day` is part of the key, so two sessions of one symbol are two caches rather than one chart that flips. */
    chart: (symbol: string, interval: string, day: string | null = null) => ["terminal", "chart", symbol, interval, day] as const,
  },

  // History
  history: {
    all: (params?: QueryParams) => ["history", "all", params] as const,
  },
} as const;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today in the exchange's own calendar, whichever timezone the device happens to sit in. */
export const todayIST = (): string => formatISTDate(new Date());

/** The strike band the single-expiry desk asks for: ~100 quotes, enough to fill a phone screen. */
const CHAIN_WINDOW = 30;

/**
 * The chain read the desk opens with, spelled once.
 *
 * The screen and the warm-up on a tab press ask for the same contract, so they must agree on the cache key as
 * well as the query — a prefetch that lands on a different key is a broker read the screen then repeats. A
 * settled or malformed expiry is dropped rather than sent, because the server rejects the whole read for it;
 * the key comes off the same test, so prod's front-expiry chain cannot be filed under a date it is not and
 * make the trader pay for the ladder a second time.
 */
export function chainRequest(underlying: string, expiry: string) {
  const asked = ISO_DATE.test(expiry) && expiry >= todayIST() ? expiry : "";
  return {
    asked,
    queryKey: queryKeys.optionChain.chain(underlying, asked, CHAIN_WINDOW),
    params: { underlying, window: CHAIN_WINDOW, rate: 0, dividend: 0, ...(asked ? { expiry: asked } : {}) },
  };
}

/**
 * How many dates behind the expiry picker are worth warming.
 *
 * One of these is a full broker chain read of a few seconds, asked on the same lane that places the trader's
 * orders, and a picker lists every date the exchange carries. Three is the band a trader actually taps from
 * (the next weekly or two, then the month-end) and stays cheaper than the single window-400 ladder that
 * "All dates" already pays for.
 */
export const CHAIN_WARM_LIMIT = 3;

/**
 * The dates to warm before a tap, in the order to ask for them, each as the read the tap itself will make.
 *
 * Listed order is soonest first, which is where a tap lands, so the queue is that list without the date
 * already on screen — that one is cached or in flight, and asking twice for it is the whole cost of the
 * warm-up with none of the benefit. A settled date drops out rather than warming: `chainRequest` turns one
 * into "whatever your front expiry is", so it would re-pay the read on screen instead of buying the one ahead.
 */
export function chainWarmTargets(
  underlying: string,
  expiries: readonly string[],
  onScreen: string,
  limit = CHAIN_WARM_LIMIT,
) {
  const queued: ReturnType<typeof chainRequest>[] = [];
  for (const expiry of expiries) {
    if (queued.length >= limit) break;
    const request = chainRequest(underlying, expiry);
    if (ISO_DATE.test(expiry) && request.asked === expiry && expiry !== onScreen) queued.push(request);
  }
  return queued;
}

/**
 * The listed contract that closes out the nearest month, which is the one a desk opens on. Weeklies
 * are listed earlier in their own month, so the last date of a month is that month's monthly — the
 * same rule the web desk prints "Monthly" under. Empty when nothing on the ladder is still live.
 */
export function nearestMonthlyExpiry(expiries: readonly string[], today: string): string {
  const live = expiries.filter(iso => ISO_DATE.test(iso) && iso >= today).sort();
  const lastOfMonth = new Map<string, string>();
  for (const iso of live) lastOfMonth.set(iso.slice(0, 7), iso); // `live` ascends, so a month's last write wins
  return live.find(iso => lastOfMonth.get(iso.slice(0, 7)) === iso) ?? "";
}

const DAILY_INTERVALS = new Set(["1d", "1w", "1M"]);
// SENSEX and BANKEX options are listed on BSE's derivatives segment; every other underlying is NSE.
const BSE_UNDERLYINGS = new Set(["SENSEX", "BANKEX"]);
const CHART_KEY = /^(NSE|BSE|NFO|BFO|MCX|CDS):/;

/** The instrument key the chart routes expect: an exchange prefix, never a bare symbol. */
export function chartInstrument(name: string): string {
  const symbol = (name || "").trim().toUpperCase();
  if (!symbol) return "";
  if (CHART_KEY.test(symbol)) return symbol;
  return `${BSE_UNDERLYINGS.has(symbol) ? "BSE" : "NSE"}:${symbol}`;
}

/**
 * Daily and weekly candles live on the history route; minutes and hours on the intraday route.
 * Asking either one for the other's interval is a 422, which is why a chart can fail without the
 * symbol being wrong.
 *
 * `day` picks one recorded session out of the intraday archive. Without it the route answers for the newest
 * day it holds, which is how a chart that has past sessions on the server showed only today. Daily candles
 * ignore it: the history route returns the whole stored series, so there is no session to choose.
 *
 * `before` is the oldest bar the chart is showing. The intraday route answers with whole sessions older than
 * that stamp, and the daily route with the stored sessions older than it, which is how scrolling left backwards
 * loads the next page instead of the same session again.
 */
export function chartRequest(
  instrument: string,
  interval: string,
  day?: string | null,
  before?: number | null,
): {
  path: string;
  params: { instrument: string; interval: string; day?: string; before?: number };
} {
  const daily = DAILY_INTERVALS.has(interval);
  return {
    path: daily ? "/v1/charts/history" : "/v1/charts/intraday",
    params: {
      instrument,
      interval,
      ...(day && !daily ? { day } : {}),
      ...(before != null ? { before } : {}),
    },
  };
}

/**
 * Whether a chart page says older bars exist. The intraday route names the sessions it holds (`moreHistory`);
 * the daily archive flags that its page was cut (`hasMore`). A window trimmed on the phone is not the record
 * running out, so the chart asks rather than stopping at its first bar.
 */
export function olderAhead(page: Pick<ChartData, "moreHistory" | "hasMore"> | null | undefined): boolean {
  return page?.moreHistory === true || page?.hasMore === true;
}

/**
 * The sessions paged in behind a chart's left edge, oldest bar first, one bar per timestamp, with the newest
 * `keep` of them kept. Two scrolls can land on the same session, so a repeat is folded into the bar the
 * chart already has rather than drawn beside it.
 */
export function mergeOlderCandles(held: readonly Candle[], page: readonly Candle[], keep: number): Candle[] {
  const byTimestamp = new Map<number, Candle>();
  for (const bar of [...held, ...page]) byTimestamp.set(bar.timestamp, bar);
  return [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-keep);
}

/** Prod puts its reason in `detail`; a status line alone leaves the trader with a blank that is not a blank. */
export function chartFailureReason(error: unknown, fallback = "The chart could not be loaded."): string {
  const detail = (error as { details?: unknown } | null)?.details;
  if (detail && typeof detail === "object") {
    const message = (detail as { detail?: unknown }).detail;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  const message = (error as Error | null)?.message;
  return message && !/^HTTP \d{3}/.test(message) ? message : fallback;
}

/**
 * The symbol picker's two groups, narrowed by whatever the trader typed. A group with no rows is left
 * out entirely, so the list never shows a heading sitting over nothing.
 */
export function chartPickerSections(
  items: readonly UnderlyingInfo[],
  search: string,
): { title: string; data: UnderlyingInfo[] }[] {
  const needle = search.trim().toUpperCase();
  const matches = (item: UnderlyingInfo) => !needle || item.name.includes(needle);
  return [
    { title: "Indices", data: items.filter((item) => item.index && matches(item)) },
    { title: "F&O stocks", data: items.filter((item) => !item.index && matches(item)) },
  ].filter((section) => section.data.length > 0);
}

// ===== TECHNICAL EVENTS (SCANNER) TYPES =====
export type ScannerSignalType = 
  | "breakout" 
  | "breakdown" 
  | "support_touch" 
  | "resistance_touch" 
  | "breakout_retest" 
  | "breakdown_retest"
  | "hm_rsi_supertrend_buy"
  | "hm_rsi_supertrend_sell";

/** One rule match inside a saved scan. `/v1/technical-events` answers with the event's kind, the candle it
 *  was seen on and that candle's close; the owner's copy carries the rule explanation beside them. */
export interface ScannerEvent {
  kind: string;
  timestamp?: number | string | null;
  close?: number | null;
  explanation?: string;
}

export interface ScannerSignal {
  instrument: string;
  session: string;
  timeframe?: string;
  run_id?: string;
  read?: boolean;
  result?: {
    events?: ScannerEvent[];
    timeframe?: string;
    previousClose?: number | null;
    signalCompletedAt?: string | null;
  };
}

export interface TechnicalEventsResponse {
  items: ScannerSignal[];
  session?: string;
  coverage?: { status: string; count: number }[];
  run?: {
    id: string;
    status: string;
    session: string;
    created_at?: string;
  };
  preferences?: {
    universe: string;
    event_kinds?: string[];
    timeframe?: string;
  };
}

/** One confirmed extremum of the saved scan's own history, with the candle that proved it. */
export interface ScannerPivot {
  price: number;
  originTimestamp: number;
  confirmedAt: number;
}

export interface ScannerIndicatorRow {
  timestamp: number;
  rsi14?: number | null;
  support?: number;
  resistance?: number;
  atr?: number;
  volumeMean20?: number | null;
}

export interface ScannerHmRow {
  timestamp: number;
  rsi?: number | null;
  ema?: number | null;
  wma?: number | null;
  supertrend?: number | null;
  direction?: number | null;
}

export interface ScannerHmSignal {
  timestamp: number;
  kind: string;
  actions: string[];
}

/** One rule match with the level it was tested against. The owner's copy carries these; a member's copy of
 *  the same scan is stripped to kind, timestamp and close server-side, so nothing may assume a level exists. */
export interface ScannerEvidenceEvent {
  kind: string;
  timestamp?: number | string | null;
  close?: number | null;
  level?: number;
  tolerance?: number;
  origin?: number | string | null;
  explanation?: string;
  evidence?: { lower?: number; upper?: number; volumeRatio?: number | null; volumeStatus?: string };
}

/**
 * The candles and levels behind one saved scan, from `GET /v1/technical-events/evidence`.
 *
 * `chartCandles` is the saved window extended with older archived history; `candles` is what the rule itself
 * was run on. Both stay exactly as the scan stored them, so the chart shows the completed candles the
 * signal was seen on and never a live price that arrived after it.
 */
export interface ScannerEvidence {
  source?: string;
  session?: string;
  timeframe?: string;
  candles?: Candle[];
  chartCandles?: Candle[];
  events: ScannerEvidenceEvent[];
  indicatorSeries?: ScannerIndicatorRow[];
  context?: { pivots?: { high?: ScannerPivot | null; low?: ScannerPivot | null } };
  hmSeries?: ScannerHmRow[];
  hmSignals?: ScannerHmSignal[];
  support?: number;
  resistance?: number;
  tolerance?: number;
  atr?: number;
  previousClose?: number | null;
  signalCompletedAt?: number | null;
}

// Hook factory for creating typed API hooks
/** The caller's own query client is required: the cache operations in these hooks run outside React, so
 *  whatever is passed here is the only cache they can reach. A client invented here would leave every
 *  invalidation and the logout clear landing on a cache no screen reads. */
export function createApiHooks(client: ApiClient, queryClient: QueryClient) {
  const qc = queryClient;

  // ===== AUTH =====
  const useMe = (options?: UseQueryOptions<User, ApiError>) => {
    return useQuery({
      queryKey: queryKeys.auth.me(),
      queryFn: () => client.get<User>("/v1/auth/me"),
      staleTime: 5 * 60 * 1000,
      ...options,
    });
  };

  /**
   * Whether the phone may read the broker at all.
   *
   * Prod has no single broker route: the saved-credentials map and the live-session map are two reads, and an
   * expired session is only distinguishable from a never-authorized one by putting them together, so they
   * travel as one query and `brokerConnections` folds them. The hook this replaced named an auth path the
   * backend never registered, so it could only ever have errored.
   */
  const useBrokerConnection = (options?: Omit<UseQueryOptions<BrokerConnection[], ApiError>, "queryKey" | "queryFn">) => {
    return useQuery({
      queryKey: queryKeys.auth.brokerConnection(),
      queryFn: async () => {
        const [credentials, session] = await Promise.all([
          client.get<ProviderTimestamps>("/v1/broker-credentials/status"),
          client.get<ProviderTimestamps>("/v1/broker-auth/status"),
        ]);
        return brokerConnections(credentials, session);
      },
      staleTime: 30 * 1000,
      ...options,
    });
  };

  /**
   * The account's two-factor facts, as one object the screen can print.
   *
   * The route is deliberately parsed rather than cast: prod's body is the difference between telling a trader
   * two-factor is off and telling them this session still owes a code, and a silent `undefined` reads as the
   * first of those.
   */
  const useMfa = (options?: Omit<UseQueryOptions<MfaStatus, ApiError>, "queryKey" | "queryFn">) => {
    return useQuery({
      queryKey: queryKeys.auth.mfa(),
      queryFn: async () => readMfaStatus(await client.get("/v1/auth/mfa")),
      staleTime: 60 * 1000,
      ...options,
    });
  };

  const useLogin = (options?: UseMutationOptions<LoginResponse, ApiError, LoginRequest>) => {
    return useMutation({
      mutationFn: (body) => client.post<LoginResponse>("/v1/auth/login", body),
      ...options,
    });
  };

  // The options used to be spread after onSuccess, so a caller that passed its own callback — to navigate
  // away after signing out — replaced the cache clear outright and the last account's holdings and orders
  // stayed readable on a phone someone else picks up.
  const useLogout = (options?: UseMutationOptions<void, ApiError, void>) => {
    const { onSuccess, ...rest } = options ?? {};
    return useMutation({
      ...rest,
      mutationFn: () => client.post<void>("/v1/auth/logout"),
      onSuccess: async (data, variables, context, meta) => {
        qc.clear();
        await onSuccess?.(data, variables, context, meta);
      },
    });
  };

  /**
   * Ends every session the account holds, not just this phone's: the route deletes the session rows and
   * revokes the registered devices, so this device is signed out by the same call and the cache clear is not
   * optional. Same guard as `useLogout` — a caller that passes its own `onSuccess` extends it, it cannot
   * replace the clear and leave the next person holding this account's books.
   */
  const useLogoutAll = (options?: UseMutationOptions<void, ApiError, void>) => {
    const { onSuccess, ...rest } = options ?? {};
    return useMutation({
      ...rest,
      mutationFn: () => client.post<void>("/v1/auth/logout-all"),
      onSuccess: async (data, variables, context, meta) => {
        qc.clear();
        await onSuccess?.(data, variables, context, meta);
      },
    });
  };

  // ===== BASKETS =====
  // One read answers the whole desk: every basket arrives with its legs, marks, booked P&L, close charges
  // and the payoff contracts, so opening a basket costs the phone nothing extra.
  const useBaskets = (source?: string, options?: Omit<UseQueryOptions<BasketListResponse, ApiError>, "queryKey" | "queryFn">, streamed?: StreamedIds) => {
    return useQuery({
      queryKey: queryKeys.baskets.all(source),
      queryFn: () => client.get<BasketListResponse>("/v1/baskets", { params: { source } }),
      staleTime: 5 * 1000,
      // Open legs tick from the price socket on the desk, so the read is a safety net while it is up.
      refetchInterval: () => (quoteStreamCarries(streamed?.()) ? 60 * 1000 : 30 * 1000),
      ...options,
    });
  };

  const invalidateBaskets = () => qc.invalidateQueries({ queryKey: ["baskets"] });

  /** The leg is named by its contract identity, which is what the basket row carries. */
  const useExitLeg = (options?: UseMutationOptions<ExitLegResult, ApiError, ExitLegRequest>) => {
    return useMutation({
      mutationFn: ({ basketId, instrumentId, ...body }) =>
        client.post<ExitLegResult>(`/v1/baskets/${basketId}/legs/${instrumentId}/exit`, body),
      onSuccess: invalidateBaskets,
      ...options,
    });
  };

  const useRecordExitPrice = (options?: UseMutationOptions<void, ApiError, RecordExitPriceRequest>) => {
    return useMutation({
      mutationFn: ({ basketId, ...body }) => client.post(`/v1/baskets/${basketId}/legs/exit-price`, body),
      onSuccess: invalidateBaskets,
      ...options,
    });
  };

  const useRemoveLeg = (options?: UseMutationOptions<void, ApiError, RemoveLegRequest>) => {
    return useMutation({
      mutationFn: ({ basketId, ...body }) => client.post(`/v1/baskets/${basketId}/legs/remove`, body),
      onSuccess: invalidateBaskets,
      ...options,
    });
  };

  const useCloseBasket = (options?: UseMutationOptions<CloseBasketResult, ApiError, CloseBasketRequest>) => {
    return useMutation({
      mutationFn: ({ basketId, ...body }) =>
        client.post<CloseBasketResult>(`/v1/baskets/${basketId}/close`, body),
      onSuccess: invalidateBaskets,
      ...options,
    });
  };

  /** Un-groups a basket from the desk. The broker's book is untouched; the row simply stops being listed. */
  const useDeleteBasket = (options?: UseMutationOptions<void, ApiError, string>) => {
    return useMutation({
      mutationFn: (basketId: string) => client.delete<void>(`/v1/baskets/${basketId}`),
      onSuccess: invalidateBaskets,
      ...options,
    });
  };

  const useBackfillExits = (options?: UseMutationOptions<BackfillResponse, ApiError, BackfillRequest>) => {
    return useMutation({
      mutationFn: (body) => client.post<BackfillResponse>("/v1/baskets/backfill-exits", body),
      ...options,
    });
  };

  // ===== ACCOUNT STREAM =====
  // One /v1/broker-auth/account/stream connection for every screen that shows the ICICI account
  // (positions, orders). Each frame re-reads both queries at once, so while the stream is alive the
  // timed REST read below is only a two-minute safety net instead of a poll.
  const useAccountStream = () => {
    useEffect(() => {
      accountStreamUsers += 1;
      if (!accountStream) {
        accountStream = subscribeSSE(
          `${Constants.API.BASE_URL}/v1/broker-auth/account/stream`,
          // A frame means "the account changed", nothing more. It carries the raw display snapshot wrapped
          // as {accounts: {icici: ...}, asOf}, not the /v1/broker-auth/icici/account body (no `sections`
          // at the top, no price-source enrichment), so writing it into the caches blanked Positions and
          // Orders until the next poll. Re-read the REST body instead: one read of the server's cached
          // copy per account change, never a broker call.
          //
          // Both caches come from the same route, and the account read seeds the positions cache itself, so
          // one GET per frame is enough: the account read when a screen is showing it, else the positions read.
          () => rereadAccountOnFrame(queryClient),
        );
      }
      return () => {
        accountStreamUsers -= 1;
        if (accountStreamUsers === 0 && accountStream) {
          accountStream.close();
          accountStream = null;
        }
      };
    }, []);
  };
  const accountPoll = () => (accountStream?.alive() ? STREAM_SAFETY_POLL_MS : 30 * 1000);

  // ===== POSITIONS =====
  // Prod has no /v1/positions/open. The desk the owner reads on the web is /v1/broker-auth/icici/account:
  // ICICI's own position rows, each carrying average, last price and marked P&L, and it keeps serving them
  // after the market closes. /v1/hub/positions is a live broker read only, so it returns zero off-hours.
  const useOpenPositions = (options?: Omit<UseQueryOptions<OpenPosition[], ApiError>, "queryKey" | "queryFn">) => {
    useAccountStream();
    return useQuery({
      queryKey: queryKeys.positions.open(),
      queryFn: async () =>
        iciciOpenPositions(await client.get<IciciAccountPayload>("/v1/broker-auth/icici/account")),
      staleTime: 3 * 1000,
      refetchInterval: accountPoll, // live rows arrive on the account SSE; this is only a fallback
      ...options,
    });
  };

  // The same account response, unpickled, so a screen can read prod's own state for both lists —
  // cold, stale, degraded or available — without asking for a second, unrelated snapshot. This is a
  // poll of the server's cached copy, not another broker call.
  const useIciciAccount = (options?: UseQueryOptions<IciciAccountPayload, ApiError>) => {
    useAccountStream();

    return useQuery({
      queryKey: queryKeys.brokerAccount.icici(),
      queryFn: async () => {
        const read = await client.get<IciciAccountPayload>("/v1/broker-auth/icici/account");
        // An Orders open/refresh may have just read ICICI's book directly; this poll's copy must not undo it.
        const account = keepNewerOrders(queryClient.getQueryData<IciciAccountPayload>(queryKeys.brokerAccount.icici()), read);
        // Seed the derived open-positions cache so screens using useOpenPositions()
        // receive fresh rows without firing a duplicate /v1/broker-auth/icici/account poll.
        queryClient.setQueryData(queryKeys.positions.open(), iciciOpenPositions(account));
        return account;
      },
      staleTime: 3 * 1000,
      refetchInterval: accountPoll,
      ...options,
    });
  };

  // Orders screen opened or refreshed (Manjeet, 26 Nov 2026): one direct ICICI order-book read, never a
  // cache. Only the order list is taken from it; a second call while one is reading is ignored.
  let freshOrdersRead: Promise<void> | null = null;
  const readFreshOrders = (): Promise<void> => {
    if (freshOrdersRead) return freshOrdersRead;
    freshOrdersRead = (async () => {
      try {
        const fresh = await client.get<IciciAccountPayload>("/v1/broker-auth/icici/account?orders=fresh");
        const order = fresh?.sections?.order;
        if (!order) return;
        queryClient.setQueryData<IciciAccountPayload>(queryKeys.brokerAccount.icici(), current =>
          current && current.accountId === fresh.accountId ? { ...current, sections: { ...current.sections, order } } : current ?? fresh);
      } finally { freshOrdersRead = null; }
    })();
    return freshOrdersRead;
  };

  const useClosedPositions = (params?: QueryParams, options?: UseQueryOptions<ClosedPosition[], ApiError>) => {
    return useQuery({
      queryKey: queryKeys.positions.closed(params),
      queryFn: () => client.get<ClosedPosition[]>("/v1/positions/closed", { params: params as Record<string, string | number | boolean | null | undefined> | undefined }),
      staleTime: 30 * 1000,
      ...options,
    });
  };

  /**
   * The engine's paper book, exactly as `GET /v1/paper-trades` builds it - read in the two phases the route
   * itself offers, so a slow price pass can neither blank the tab nor fail it.
   *
   * Read-only by construction: the route's own `format_amount` strings, `null` for a figure the engine could
   * not work out, and its `warnings`/`failedKinds` for a ledger that did not answer. Nothing on this screen
   * places, edits or closes a paper trade, so none of the sibling `POST` routes is called.
   *
   * `valuation=stored` hands prod's readers no chain service, so they answer out of their own ledger rows and
   * the book is on screen in the time a database read takes. `valuation=current` asks the same eleven readers
   * to price every open row from the vendor again, and the server puts no time limit on that answer by design
   * (backend #436, "if its loading let it run"). Its ceiling is the SDK's own 45 s per read, chained twice for
   * contracts then quotes, with three underlyings in flight at a time - so any number the phone picks is a
   * guess about the size of work it cannot see, and a guess below the real cost is the timeout the trader was
   * reading as a failed book. The stored rows therefore paint the tab, the priced rows replace them when they
   * land, and the priced read carries no abort timer.
   *
   * Neither phase polls: no interval, no refetch on focus, no retry - a retry would repeat a fan-out this size
   * for nothing. Each is asked for once while the paper tab is on screen, and the cache answers a return visit.
   */
  const usePaperTrades = (options?: { enabled?: boolean }) => {
    const once: Omit<UseQueryOptions<PaperTradesBody, ApiError>, "queryKey" | "queryFn"> = {
      enabled: options?.enabled ?? true,
      staleTime: 30 * 1000,
      refetchInterval: false,
      refetchOnWindowFocus: false,
      retry: false,
    };
    const stored = useQuery({
      queryKey: queryKeys.paperTrades.stored(),
      queryFn: () => client.get<PaperTradesBody>("/v1/paper-trades", { params: { valuation: "stored" } }),
      ...once,
    });
    const priced = useQuery({
      queryKey: queryKeys.paperTrades.current(),
      queryFn: () => client.get<PaperTradesBody>("/v1/paper-trades", { params: { valuation: "current" }, timeout: null }),
      ...once,
    });
    // The body the rows on screen came from: the priced one as soon as it has answered, the stored one until
    // then. A phase that failed is not a body, so the rows never switch to an empty book over a live one.
    const shown = priced.data ? priced : stored;
    return {
      data: shown.data,
      /** These rows are the stored ones while the price pass still owes an answer. */
      awaitingPrices: !priced.data && (priced.isPending || priced.isFetching),
      /** The price pass answered with a failure, so what is on screen is all the engine has saved. */
      pricesFailed: !priced.data && priced.isError,
      isPending: !shown.data && (stored.isPending || priced.isPending),
      isFetching: stored.isFetching || priced.isFetching,
      // Only a book neither phase could produce counts as a read that failed.
      isError: !stored.isPending && !priced.isPending && stored.isError && priced.isError,
      error: stored.isError && priced.isError ? (stored.error ?? priced.error) : undefined,
      refetch: () => Promise.all([stored.refetch(), priced.refetch()]),
    };
  };

  // ===== WATCHLIST =====
  // Prod owns the lists: /v1/watchlist?list=N returns the saved symbols already priced by the
  // server, /v1/watchlist/builtin/{name} returns read-only index constituents, and /v1/index-strip
  // returns the headline indices. The /v1/watchlist/snapshot and /v1/watchlist/radar routes this
  // screen used to call do not exist on prod, so nothing here may assume them.
  const useWatchlist = (number: number, options?: UseQueryOptions<WatchlistPage, ApiError>, streamed?: StreamedIds) => {
    return useQuery({
      queryKey: queryKeys.watchlist.list(number),
      queryFn: () => client.get<WatchlistPage>("/v1/watchlist", { params: { list: number } }),
      staleTime: 2 * 1000,
      refetchInterval: (query) => watchlistPoll(query.state.data?.pricesPending, query.state.dataUpdateCount, quoteStreamCarries(streamed?.())),
      placeholderData: keepPreviousData,
      ...options,
    });
  };

  // Prod answers a cold list with its membership first and keeps seeding the prices in the
  // background, so the first page says pricesPending until that seed lands. Measured on prod
  // 2026-11-22: a 50-symbol list turns priced 3 s after the cold call, and a batch read is
  // only reused for 5 s (QUOTES_TTL), so a faster refresh arrives before the first seed has
  // finished and starts a second one behind it. `watchlistPoll` waits the TTL between tries and
  // gives up after three; from there the socket prices the rows and the ordinary net catches a
  // stream that never arrived.
  const useBuiltinWatchlist = (name: BuiltinListName, page = 0, options?: UseQueryOptions<WatchlistPage, ApiError>, streamed?: StreamedIds) => {
    return useQuery({
      queryKey: queryKeys.watchlist.builtin(name, page),
      queryFn: () => client.get<WatchlistPage>(`/v1/watchlist/builtin/${name}`, { params: { page } }),
      staleTime: 10 * 1000,
      refetchInterval: (query) => watchlistPoll(query.state.data?.pricesPending, query.state.dataUpdateCount, quoteStreamCarries(streamed?.())),
      placeholderData: keepPreviousData,
      ...options,
    });
  };

  const useEquitySearch = (query: string, options?: UseQueryOptions<SecuritySearch, ApiError>) => {
    return useQuery({
      queryKey: queryKeys.watchlist.search(query.trim().toUpperCase()),
      queryFn: () => client.get<SecuritySearch>("/v1/equities/search", { params: { q: query.trim() } }),
      enabled: query.trim().length >= 2,
      staleTime: 60 * 60 * 1000,
      ...options,
    });
  };

  /** Adds a symbol to one of the user's own lists; the response is that list, priced. */
  const useAddToWatchlist = (options?: UseMutationOptions<WatchlistPage, ApiError, WatchlistAdd>) => {
    return useMutation({
      mutationFn: ({ exchange, symbol, list }) => client.post<WatchlistPage>("/v1/watchlist", { exchange, symbol, list }),
      onSuccess: (page) => {
        qc.setQueryData(queryKeys.watchlist.list(page.list), page);
        qc.invalidateQueries({ queryKey: ["watchlist", "list"] });
      },
      ...options,
    });
  };

  const useRemoveFromWatchlist = (options?: UseMutationOptions<WatchlistPage, ApiError, WatchlistAdd>) => {
    return useMutation({
      mutationFn: ({ exchange, symbol, list }) =>
        client.delete<WatchlistPage>(`/v1/watchlist/${exchange}/${encodeURIComponent(symbol)}`, { params: { list } }),
      onSuccess: (page) => {
        qc.setQueryData(queryKeys.watchlist.list(page.list), page);
        qc.invalidateQueries({ queryKey: ["watchlist", "list"] });
      },
      ...options,
    });
  };

  /** The lowest unused list number, or a 409 once the user already holds all five. */
  const useCreateWatchlist = (options?: UseMutationOptions<WatchlistPage, ApiError, void>) => {
    return useMutation({
      mutationFn: () => client.post<WatchlistPage>("/v1/watchlist/lists"),
      onSuccess: () => qc.invalidateQueries({ queryKey: ["watchlist"] }),
      ...options,
    });
  };

  const useRenameWatchlist = (options?: UseMutationOptions<{ lists: WatchlistInfo[] }, ApiError, { list: number; name: string }>) => {
    return useMutation({
      mutationFn: ({ list, name }) => client.patch<{ lists: WatchlistInfo[] }>(`/v1/watchlist/lists/${list}`, { name }),
      onSuccess: () => qc.invalidateQueries({ queryKey: ["watchlist"] }),
      ...options,
    });
  };

  // ===== OPTION CHAIN =====
  // Prod answers /v1/option-chain with the whole expiry ladder inside the chain and picks the front
  // expiry when the caller sends none, so an empty expiry means "the nearest one the server chose".
  // There is no separate expiries route; nothing here may wait for one.
  const useOptionChain = (
    underlying: string,
    expiry: string,
    // The key and the read are `chainRequest`'s business, not the caller's; a caller sets when the read
    // runs, never what it is cached under, because the warm-up on tab focus writes that same key.
    options?: Omit<UseQueryOptions<OptionChainData, ApiError>, "queryKey" | "queryFn">,
    // Only a screen that ticks its visible strikes from the price socket (the chain tab) may slow the
    // whole-chain re-read; the strategy builder and Algo Lab payoff read prices from this poll alone.
    streamed?: StreamedIds,
  ) => {
    const { asked, queryKey, params } = chainRequest(underlying, expiry);
    return useQuery({
      queryKey,
      queryFn: async () => {
        const data = await client.get<OptionChainData>("/v1/option-chain", { params });
        if (data?.expiry && !asked) {
          queryClient.setQueryData(queryKeys.optionChain.chain(underlying, data.expiry, CHAIN_WINDOW), data);
        }
        return data;
      },
      enabled: !!underlying,
      placeholderData: (previousData, previousQuery) => {
        const prevUnderlying = (previousQuery?.queryKey as readonly unknown[] | undefined)?.[2];
        return prevUnderlying === underlying ? previousData : undefined;
      },
      staleTime: 60 * 1000,
      // Re-polling a chain that has never arrived turns one failure into an endless spinner.
      // While F&O is closed the ladder is closing prices that change a few times an evening (the 15:40
      // close, then the NSE bhavcopy), so it re-reads once a minute, not every 5 seconds. A minute, not
      // longer, so the morning open (marketOpen turns true at 09:15) shows up within a minute.
      refetchInterval: ({ state }) => {
        if (!state.data) return false;
        if (state.data.marketOpen === false) return CLOSED_CHAIN_POLL_MS;
        // While the socket carries the index spot, prod prices every strike in the window from socket ticks
        // and re-reads the whole-expiry ICICI snapshot only every five minutes, so this poll is no longer how
        // a price arrives. It stays at a minute as the net for strikes that have just entered the window.
        return quoteStreamCarries(streamed?.()) ? 60 * 1000 : 5 * 1000;
      },
      ...options,
    });
  };

  /**
   * Every listed expiry of one underlying, each holding its own full-window entry.
   *
   * These deliberately do not re-poll: eight live ladders every three seconds would occupy the same
   * broker lane that places the trader's orders, while the expiry on screen keeps polling on its own.
   *
   * A whole-expiry read is the heaviest chain call there is — the server walks the ladder it selects and
   * asks the broker for every contract in it, which is measured at seconds apiece in prod. So the ladder
   * also declines the two app-wide defaults that would fire it again unasked: an alert returning to the
   * foreground, or a network handoff, repaints from the entry already cached rather than paying for the
   * ladder a second time. Each section prints its own read age, so the trade-off is a date on the number,
   * not a silent one.
   */
  const useOptionChains = (underlying: string, expiries: readonly string[], wanted: boolean) => {
    // The expiry list is the whole request: each entry reads one listed day of one underlying. Rebuilding
    // the array on every render makes the query layer re-arm every observer per paint, and the chain screen
    // paints on each price tick, so the ladder never settles. The joined list is the identity.
    const expiryList = expiries.join(",");
    const today = todayIST();
    return useQueries({
      queries: useMemo(() => {
        if (!expiryList) return [];
        return expiryList.split(",").map(expiry => ({
          queryKey: queryKeys.optionChain.chain(underlying, expiry, FULL_WINDOW),
          queryFn: () => client.get<OptionChainData>("/v1/option-chain", {
            params: { underlying, expiry, window: FULL_WINDOW, rate: 0, dividend: 0 },
          }),
          enabled: wanted && !!underlying && ISO_DATE.test(expiry) && expiry >= today,
          staleTime: LADDER_STALE_MS,
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
        }));
      }, [client, underlying, expiryList, wanted, today]),
    });
  };

  /** Every underlying with listed options, indices first, read from the same derivatives master the chain is built from. */
  const useChainUnderlyings = (options?: UseQueryOptions<UnderlyingList, ApiError>) => {
    return useQuery({
      queryKey: queryKeys.optionChain.underlyings(),
      queryFn: () => client.get<UnderlyingList>("/v1/option-chain/underlyings"),
      staleTime: 60 * 60 * 1000,
      ...options,
    });
  };

  /**
   * The exchange-facing underlying behind each broker contract code the book holds.
   *
   * A position row's `stock_code` is ICICI's own token (RELIND, NIFFIN), which is not the name the quote stream
   * subscribes by and cannot be derived from it. Prod answers from the day-cached derivatives master: no broker
   * session, no account read. Codes the master does not list come back unknown and are never guessed into an id.
   */
  const useContractUnderlyings = (codes: readonly string[], options?: Omit<UseQueryOptions<Record<string, string>, ApiError>, "queryKey" | "queryFn">) => {
    const sorted = [...new Set(codes)].sort();
    return useQuery({
      queryKey: ["option-chain", "contract-underlyings", sorted.join(",")] as const,
      queryFn: async () => {
        const body = await client.get<{ items?: { code?: string; underlying?: string }[] }>("/v1/option-chain/contract-underlyings", {
          params: { codes: sorted.join(",") },
        });
        const map: Record<string, string> = {};
        for (const item of body?.items ?? []) {
          const code = String(item?.code ?? "").trim().toUpperCase();
          const underlying = String(item?.underlying ?? "").trim().toUpperCase();
          if (code && underlying) map[code] = underlying;
        }
        return map;
      },
      enabled: sorted.length > 0,
      staleTime: 60 * 60 * 1000,
      ...options,
    });
  };

  /**
   * The server's own basket model: it inverts each leg's volatility from the price sent, so it answers
   * the T+0 curve, the probability of profit and the greeks that no client arithmetic can honestly give.
   * A POST, because the leg set travels in the body. It never re-reads on a timer: this is arithmetic the
   * server does from the legs it was sent, with no broker call in it, and the leg set is already part of the
   * query key — edit a leg and a new key reads a new answer. What moves while a basket is held is its P&L,
   * and that ticks from the price socket.
   */
  const useStrategyAnalysis = (body: StrategyAnalysisRequest | null, options?: Omit<UseQueryOptions<StrategyAnalysis, ApiError>, "queryKey" | "queryFn">) => {
    return useQuery({
      queryKey: queryKeys.optionChain.analysis(body as StrategyAnalysisRequest),
      queryFn: () => client.post<StrategyAnalysis>("/v1/strategy-analysis", body),
      enabled: !!body,
      staleTime: 30 * 1000,
      refetchInterval: false,
      ...options,
    });
  };

  /**
   * What the exchange would need in the margin account for this leg set, from the published margin
   * parameters. Like the analysis above it is our own arithmetic on the legs it was sent, so it re-reads
   * when the legs change and not on a clock.
   */
  const usePlanningMargin = (body: MarginRequest | null, options?: UseQueryOptions<MarginEstimate, ApiError>) => {
    return useQuery({
      queryKey: queryKeys.optionChain.margin(body as MarginRequest),
      queryFn: () => client.post<MarginEstimate>("/v1/planning-margin", body),
      enabled: !!body,
      staleTime: 30 * 1000,
      refetchInterval: false,
      ...options,
    });
  };

  // ===== ORDERS =====
  const useOrderIntents = (params?: QueryParams, options?: UseQueryOptions<OrderIntent[], ApiError>) => {
    return useQuery({
      queryKey: queryKeys.orders.intents(params),
      queryFn: async () => {
        const response = await client.get<{ intents: OrderIntent[] }>("/v1/orders", { params });
        return response.intents;
      },
      staleTime: 5 * 1000,
      refetchInterval: false, // Disabled: unconsumed poller (M13)
      ...options,
    });
  };

  const useBrokerLiveOrders = (options?: UseQueryOptions<BrokerLiveOrder[], ApiError>) => {
    return useQuery({
      queryKey: queryKeys.orders.live,
      queryFn: async () => {
        const response = await client.get<{ orders: BrokerLiveOrder[] }>("/v1/orders/broker-live");
        return response.orders;
      },
      staleTime: 5 * 1000,
      refetchInterval: false, // Disabled: endpoint does not exist (M13)
      ...options,
    });
  };

  const usePlaceOrder = (options?: UseMutationOptions<OrderResponse, ApiError, PlaceOrderRequest>) => {
    return useMutation({
      mutationFn: (body) => client.post<OrderResponse>("/v1/orders", body),
      onSuccess: () => {
        qc.invalidateQueries({ queryKey: queryKeys.orders.intents() });
        qc.invalidateQueries({ queryKey: queryKeys.positions.open() });
      },
      ...options,
    });
  };

  /**
   * Ask prod to stop the unfilled half of one instruction this app placed.
   *
   * The command is the server's own: it journals a cancel per leg that has not settled, the execution worker
   * sends each one to the broker and verifies the outcome, and a fill is never reversed - an order that is
   * half done leaves half of it in the positions book. The body is empty because the active, MFA-verified
   * session is the authorisation, and prod answers with the instruction's projection, which is what the row
   * is re-painted from. A request that never answered is not proof nothing was sent, so the caller keeps the
   * row and the broker's own book stays the last word.
   *
   * Caches are invalidated inside `mutationFn` rather than `onSuccess`, so a screen's own handler cannot
   * replace them by spreading its options over the mutation.
   */
  const useCancelOrder = (options?: UseMutationOptions<OrderSnapshot, ApiError, string>) => {
    return useMutation({
      mutationFn: async (clientId: string) => {
        const snapshot = await client.post<OrderSnapshot>(`/v1/orders/${encodeURIComponent(clientId)}/cancel`, {});
        qc.invalidateQueries({ queryKey: queryKeys.orders.intents() });
        qc.invalidateQueries({ queryKey: queryKeys.orders.snapshot(clientId) });
        return snapshot;
      },
      ...options,
    });
  };

  /**
   * Take back a GTT this app created. Prod either cancels it in its own journal, when the trigger was never
   * sent, or queues the delete for the broker and answers `cancel_requested` until the pump confirms it -
   * which is why the caller reads the reply as a request, never as a closed order.
   */
  const useCancelGtt = (options?: UseMutationOptions<GttOrder, ApiError, string>) => {
    return useMutation({
      mutationFn: async (id: string) => {
        const row = await client.post<GttOrder>(`/v1/orders/gtt/${encodeURIComponent(id)}/cancel`, {});
        qc.invalidateQueries({ queryKey: queryKeys.orders.gtt() });
        return row;
      },
      ...options,
    });
  };

  /**
   * Modify or cancel one working order in ICICI's book, by the id the exchange stamped.
   *
   * The 202 from the command route only means the change is journalled: the execution worker is the one
   * process allowed to write to a broker, and it sends the command once. So this waits for ICICI's answer
   * rather than reading an acceptance as one, and it waits cheaply — the worker turns a row inside about a
   * second, and the loop stops the moment the state settles. Nothing is retried: a reply that never arrived
   * is left as `unknown`, because the app cannot tell a lost answer from one ICICI already acted on.
   *
   * The book is re-read from inside the mutation, so a screen's own options cannot spread over the refresh
   * and leave a row showing the price ICICI no longer has.
   */
  const useBrokerOrderCommand = (options?: UseMutationOptions<BrokerCommand, ApiError, CommandIn>) => {
    return useMutation({
      mutationFn: async (body: CommandIn) => {
        let command = await client.post<BrokerCommand>("/v1/broker-orders/commands", body);
        for (let i = 0; i < COMMAND_WAIT_TRIES && !SETTLED_STATES.includes(command.state); i++) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          command = await client.get<BrokerCommand>(`/v1/broker-orders/commands/${encodeURIComponent(command.id)}`);
        }
        void readFreshOrders();
        qc.invalidateQueries({ queryKey: queryKeys.orders.intents() });
        return command;
      },
      ...options,
    });
  };

  /**
   * Prod's contract resolver for a staged basket: it turns 1-8 legs of expiry/strike/right/side/lots
   * into the six-key lines `/v1/orders` takes, and refuses a leg whose contract, lot or expiry does not
   * exist. It creates nothing, so building a strategy costs sends only when the trader presses execute.
   */
  const useOptionDrafts = (options?: UseMutationOptions<OptionDraftsResponse, ApiError, OptionDraftsRequest>) => {
    return useMutation({
      mutationFn: (body) => client.post<OptionDraftsResponse>("/v1/orders/option-drafts", body),
      ...options,
    });
  };

  /**
   * Where one instruction got to. Admission answers before the broker does, so this is the only honest
   * source for a leg after the send. It asks again while any leg is still moving and stops by itself
   * once the basket has landed, so a finished trade never keeps the phone polling prod.
   */
  const useOrderSnapshot = (clientId: string, wanted: boolean) => {
    // The frame names the instruction by the `client_id` it was sent with and carries each leg's execution
    // row, so the ticket is repainted from the frame itself. Re-reading `/v1/orders/{clientId}` on every
    // frame asked the server for the rows it had just sent, and a phone whose stream was up still waited
    // 15 s for the poll when a frame was missed.
    useOrderStream((event, payload) => {
      if (!wanted || event !== "order") return;
      const intent = orderFrameIntents(payload).find(i => (i.client_id ?? i.clientId) === clientId);
      if (!intent) return;
      const key = queryKeys.orders.snapshot(clientId);
      const cached = queryClient.getQueryData<OrderSnapshot>(key);
      // The first body still comes from REST: the frame carries the legs, not the basket name, the phase or
      // the cancel flag, so there is nothing honest to write into a cache that has never been filled.
      if (cached) queryClient.setQueryData(key, applyOrderFrame(cached, intent));
    }, wanted && clientId.length > 0);

    return useQuery({
      queryKey: queryKeys.orders.snapshot(clientId),
      // The read always goes to the server. The frame is the execution row — it names each leg and the
      // intent's status — while the ticket also carries the basket's phase and whether a cancel was
      // requested, and only this route returns those. Skipping the read because the stream is up would keep
      // a live order's phase frozen and hide a cancel pressed on another device, so here the frames buy the
      // instant repaint of the legs and the timer keeps the parts no frame names true.
      queryFn: () => client.get<OrderSnapshot>(`/v1/orders/${clientId}`),
      enabled: wanted && clientId.length > 0,
      staleTime: 0,
      // One read a minute while the order still moves, for the state the frames do not name; it stops by
      // itself once every leg has settled.
      refetchInterval: ({ state }) => {
        if (state.data === undefined) return ORDER_POLL_MS;
        return state.data.orders.some(leg => UNSETTLED_LEG_STATES.has(leg.state)) ? ORDER_POLL_MS : false;
      },
    });
  };

  // The one symbol-level read that carries bid and ask. Prod serves it from the same broker
  // evidence the web's stock dialog uses, and reuses five seconds of it, so a ticket opened from
  // the watchlist gets the touch price without a second route.
  const useEquityQuote = (
    exchange: string,
    symbol: string,
    enabled: boolean,
    options?: Omit<UseQueryOptions<EquityQuote, ApiError>, "queryKey" | "queryFn">,
  ) => {
    return useQuery({
      queryKey: queryKeys.orders.quote(exchange, symbol),
      queryFn: () => client.get<EquityQuote>("/v1/equities/quote", { params: { exchange, symbol } }),
      enabled: enabled && symbol.length > 0,
      staleTime: 2 * 1000,
      refetchInterval: enabled ? 15 * 1000 : false,
      ...options,
    });
  };

  // Which broker account the signed-in user's orders would actually go to. A ticket cannot send
  // without it: prod refuses an instruction whose account does not match the live session.
  const useOrderDestinations = (enabled = true, options?: UseQueryOptions<OrderDestinations, ApiError>) => {
    return useQuery({
      queryKey: queryKeys.orders.destinations(),
      queryFn: () => client.get<OrderDestinations>("/v1/orders/destinations"),
      enabled,
      staleTime: 5 * 60 * 1000,
      ...options,
    });
  };

  const useGttOrders = (options?: UseQueryOptions<GttOrder[], ApiError>) => {
    // The order stream also carries the GTT rows, so a trigger that fires or gets filled repaints this list
    // the moment the server notices, and the first frame arrives on connect rather than after a poll. The
    // stream is held open only while the list is actually subscribed, so a screen that moved to another tab
    // does not keep a fourth connection running for a list nobody is reading.
    useOrderStream((event, payload) => {
      if (event !== "gtt") return;
      const rows = orderFrameGtts<GttOrder>(payload);
      if (rows) qc.setQueryData(queryKeys.orders.gtt(), rows);
    }, options?.subscribed !== false);
    return useQuery({
      queryKey: queryKeys.orders.gtt(),
      queryFn: async () => {
        // Same rule as the ticket: the frames are the source only once they actually arrive, so a minute
        // timer stays armed and only the read inside it is skipped. A server that answers the connection
        // with keepalives and no `gtt` frame — every build before the GTT event — is exactly the case that
        // must keep reading, or a trigger that fires never reaches the screen.
        const cached = orderStreamCarries("gtt") ? qc.getQueryData<GttOrder[]>(queryKeys.orders.gtt()) : undefined;
        if (cached) return cached;
        const response = await client.get<{ gtts: GttOrder[] }>("/v1/orders/gtt");
        return response.gtts;
      },
      staleTime: 5 * 1000,
      // The screen still reads on focus and on pull-to-refresh; this is the net under both.
      refetchInterval: ORDER_POLL_MS,
      ...options,
    });
  };

  // ===== ORDER NOTICES =====
  // The inbox prod builds from committed order evidence (`services/order_notifications`, one pass every five
  // seconds). Reading it is one indexed SELECT on prod's own database and costs the broker nothing, which is
  // what makes a notice surface affordable on an ICICI-metered deployment.
  const useOrderInbox = (options?: Omit<UseQueryOptions<OrderNotice[], ApiError>, "queryKey" | "queryFn">) => {
    useEffect(() => {
      alertStreamUsers += 1;
      if (!alertStream) {
        // The stream's `changed` event is the only invalidation this route answers to. It is worth taking,
        // because a stream that opens or reconnects sends one immediately, but it is not the clock: nothing
        // in prod notifies `nraialgo_alert_updates` when the projector writes an order row, so the write
        // itself stays silent and the timed read below is what carries a fill to the phone.
        alertStream = subscribeSSEEvents(`${Constants.API.BASE_URL}/v1/alerts/stream`, (event) => {
          if (event === "changed") void queryClient.invalidateQueries({ queryKey: queryKeys.alerts.orderInbox(), exact: true });
        });
      }
      return () => {
        alertStreamUsers -= 1;
        if (alertStreamUsers === 0 && alertStream) {
          alertStream.close();
          alertStream = null;
        }
      };
    }, []);

    return useQuery({
      queryKey: queryKeys.alerts.orderInbox(),
      // Live rows only. The server lists paper notices for a workspace that has paper alerts switched on,
      // and this app is a live-trading app, so the phone drops them instead of relabelling them.
      queryFn: async () => liveNotices(await client.get<OrderInboxBody>("/v1/alerts/orders")),
      staleTime: 10 * 1000,
      // The web desk's own fallback base. Backgrounding the app stops it: TanStack does not run
      // `refetchInterval` off-screen, and an in-app notice is not a promise about the app being closed.
      refetchInterval: 30 * 1000,
      ...options,
    });
  };

  /**
   * Read one notice. Prod answers 204 with no body, so the cached row is marked here rather than fetched
   * back: a whole inbox GET to confirm a tap the server already took would cost more than the tap is worth.
   */
  const useOrderNoticeRead = (options?: UseMutationOptions<void, ApiError, number>) => {
    return useMutation({
      mutationFn: (id: number) => client.post<void>(`/v1/alerts/orders/${id}/read`, {}),
      onSuccess: (_none, id) => {
        queryClient.setQueryData<OrderNotice[]>(queryKeys.alerts.orderInbox(), (rows) =>
          rows?.map((row) => (row.id === id ? { ...row, read_at: new Date().toISOString() } : row)));
      },
      ...options,
    });
  };

  // ===== MARKET DATA =====
  const useMarketQuotes = (symbols: string[], options?: UseQueryOptions<MarketQuote[], ApiError>) => {
    return useQuery({
      queryKey: queryKeys.market.quotes(symbols),
      queryFn: () => client.get<MarketQuote[]>("/v1/quotes", { params: { symbols: symbols.join(",") } }),
      enabled: symbols.length > 0,
      staleTime: 500,
      refetchInterval: false, // Disabled: unconsumed 1s poller (M10)
      ...options,
    });
  };

  // Prod's headline ticker is /v1/index-strip; the /v1/indices route this used to call does not exist.
  // overview=true asks for prices alone, because option lot sizes belong to the chain desk, not a strip.
  const useIndices = (options?: UseQueryOptions<IndexStrip, ApiError>, streamed?: StreamedIds) => {
    return useQuery({
      queryKey: queryKeys.market.indices(),
      queryFn: async () =>
        indexStripRows(await client.get<StripPayload>("/v1/index-strip", { params: { overview: true } })),
      staleTime: 5 * 1000,
      refetchInterval: () => (quoteStreamCarries(streamed?.()) ? STREAM_SAFETY_POLL_MS : 60 * 1000),
      ...options,
    });
  };

  const useMarketDepth = (symbol: string, options?: UseQueryOptions<MarketDepth, ApiError>) => {
    return useQuery({
      queryKey: queryKeys.market.depth(symbol),
      queryFn: () => client.get<MarketDepth>(`/v1/depth/${symbol}`),
      enabled: !!symbol,
      staleTime: 500,
      refetchInterval: false, // Disabled: unconsumed 1s poller (M10)
      ...options,
    });
  };

  // ===== SCANNER =====
  const useAutomations = (options?: UseQueryOptions<Automation[], ApiError>) => {
    return useQuery({
      queryKey: queryKeys.scanner.automations(),
      queryFn: () => client.get<Automation[]>("/v1/scanner-automations"),
      staleTime: 30 * 1000,
      ...options,
    });
  };

  const useLiveTrades = (options?: UseQueryOptions<LiveTrade[], ApiError>) => {
    // An algo entry or exit is an execution intent, so it is on the order stream before it appears in this
    // list. The stream sends one frame per change and a basket is several changes at once, so the re-read is
    // held to one per second.
    const reread = useMemo(
      () => throttleReread(() => void qc.invalidateQueries({ queryKey: queryKeys.scanner.liveTrades() }), LIVE_TRADES_DEBOUNCE_MS),
      [],
    );
    useOrderStream((event, payload) => {
      if (event === "order" && orderFrameIntents(payload).length > 0) reread.request();
    });
    useEffect(() => () => reread.cancel(), [reread]);
    return useQuery({
      queryKey: queryKeys.scanner.liveTrades(),
      queryFn: () => client.get<LiveTrade[]>("/v1/scanner-automations/live-trades"),
      staleTime: 5 * 1000,
      // What still moves here is each leg's P&L, and that already ticks from the price socket.
      refetchInterval: 60 * 1000,
      ...options,
    });
  };

  // ===== TECHNICAL EVENTS (SCANNER) =====
  const useTechnicalEvents = (options?: Omit<UseQueryOptions<TechnicalEventsResponse, ApiError>, "queryKey" | "queryFn">) => {
    return useQuery({
      queryKey: queryKeys.scanner.technicalEvents(),
      queryFn: () => client.get<TechnicalEventsResponse>("/v1/technical-events"),
      staleTime: 30 * 1000,
      refetchInterval: 60 * 1000,
      ...options,
    });
  };

  /**
   * The stored sector-rotation body: every period's sector rows, their constituents and the regime.
   *
   * Prod builds this from archived NSE and F&O files, so it changes once a session, not once a tick — and the
   * read walks the archive rather than the broker, which is why it is allowed on the phone at all. Ten minutes
   * of freshness is generous for data that is a day old, and a period switch inside that window is a lookup in
   * the body already held.
   */
  const useSectorRotation = (options?: Omit<UseQueryOptions<SectorRotationBody, ApiError>, "queryKey" | "queryFn">) => {
    return useQuery({
      queryKey: queryKeys.sectorRotation.body(),
      queryFn: () => client.get<SectorRotationBody>("/v1/sector-rotation"),
      staleTime: 10 * 60 * 1000,
      ...options,
    });
  };

  /**
   * The candles, levels and studies behind one saved scan — the same read the web scanner makes when a row
   * is clicked. `timeframe` has exactly the server's own words; anything else is asked as `1d` rather than
   * sent and rejected, because the route answers 422 to a period it cannot store a scan under.
   */
  const useScannerEvidence = (identity: ScannerEvidenceIdentity, options?: UseQueryOptions<ScannerEvidence, ApiError>) => {
    const { path, timeframe } = evidenceRequest(identity);
    return useQuery({
      queryKey: queryKeys.scanner.evidence({ ...identity, timeframe }),
      queryFn: () => client.get<ScannerEvidence>(path),
      enabled: Boolean(identity.instrument && identity.session),
      staleTime: 5 * 60 * 1000,
      ...options,
    });
  };

  // ===== ALGO LAB =====
  const useFleet = (options?: UseQueryOptions<FleetItem[], ApiError>) => {
    return useQuery({
      queryKey: queryKeys.algoLab.fleet(),
      queryFn: () => client.get<FleetItem[]>("/v1/algo-lab/fleet"),
      staleTime: 10 * 1000,
      ...options,
    });
  };

  const useDrafts = (options?: UseQueryOptions<Draft[], ApiError>) => {
    return useQuery({
      queryKey: queryKeys.algoLab.drafts(),
      queryFn: () => client.get<Draft[]>("/v1/algo-lab/drafts"),
      staleTime: 30 * 1000,
      ...options,
    });
  };

  /**
   * What the engine is managing right now. `/v1/algo-lab/engine` is the run ledger; each row names its
   * own mode, so the caller filters to live. Reads the same workspace the web running-algos desk shows.
   */
  const useManagedRuns = (options?: Omit<UseQueryOptions<ManagedRunsResponse, ApiError>, "queryKey" | "queryFn">) => {
    return useQuery({
      queryKey: queryKeys.algoLab.engine(),
      queryFn: () => client.get<ManagedRunsResponse>("/v1/algo-lab/engine"),
      staleTime: 10 * 1000,
      ...options,
    });
  };

  /** The signed-in workspace's saved strategies. Only rows carrying `strategySetup` are startable copies. */
  const useStrategyDrafts = (options?: Omit<UseQueryOptions<{ drafts: StrategyDraftSummary[] }, ApiError>, "queryKey" | "queryFn">) => {
    return useQuery({
      queryKey: queryKeys.algoLab.strategyDrafts(),
      queryFn: () => client.get<{ drafts: StrategyDraftSummary[] }>("/v1/strategy-drafts"),
      staleTime: 20 * 1000,
      ...options,
    });
  };

  /**
   * The broker gates for live execution. `available` answers only the broker selection/connection;
   * `executionReady` is the dispatch worker's own health. A live start needs both true and a provider +
   * account, so a caller must never treat `available` alone as permission to send.
   */
  const useLiveReadiness = (options?: Omit<UseQueryOptions<LiveReadiness, ApiError>, "queryKey" | "queryFn">) => {
    return useQuery({
      queryKey: queryKeys.algoLab.liveReadiness(),
      queryFn: () => client.get<LiveReadiness>("/v1/scanner-automations/live-readiness"),
      staleTime: 15 * 1000,
      ...options,
    });
  };

  /**
   * One saved strategy's full plan (legs + reference spot), for the detail screen's payoff and editable
   * rules. A foreign/archived id is 404, so a null id disables the read rather than asking for `/null`.
   */
  const useDraftDetail = (id: string | null, options?: Omit<UseQueryOptions<DraftDetail, ApiError>, "queryKey" | "queryFn">) => {
    return useQuery({
      queryKey: queryKeys.algoLab.draftDetail(id ?? ""),
      queryFn: () => client.get<DraftDetail>(`/v1/strategy-drafts/${encodeURIComponent(id as string)}`),
      enabled: !!id,
      staleTime: 15 * 1000,
      ...options,
    });
  };

  /**
   * Start one saved strategy copy live, exactly as the web desk does: an idempotent request reference,
   * the copy version it was reviewed against, and an explicit acknowledgement. Requires the X-Algo-Lab
   * header or prod refuses the write. Nothing here places an order the owner has not acknowledged.
   */
  const useStartLiveCopy = (options?: UseMutationOptions<LiveStartResult, ApiError, { copyId: string; body: LiveStartRequest }>) => {
    return useMutation({
      mutationFn: ({ copyId, body }) =>
        client.post<LiveStartResult>(`/v1/strategy-copies/${encodeURIComponent(copyId)}/start`, body, { headers: { "X-Algo-Lab": "1" } }),
      onSuccess: () => {
        qc.invalidateQueries({ queryKey: queryKeys.algoLab.engine() });
        qc.invalidateQueries({ queryKey: queryKeys.positions.open() });
      },
      ...options,
    });
  };

  /** Ask the engine to stop managing a run and close every remaining leg on fresh quotes. */
  const useCloseRun = (options?: UseMutationOptions<{ status: string }, ApiError, string>) => {
    return useMutation({
      mutationFn: (runId) =>
        client.post<{ status: string }>(`/v1/algo-lab/engine/${encodeURIComponent(runId)}/close`, {}, { headers: { "X-Algo-Lab": "1" } }),
      onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.algoLab.engine() }),
      ...options,
    });
  };

  /**
   * Save an editable settings change back to a saved strategy copy. Mirrors the web desk exactly:
   * `PUT /v1/strategy-copies/{id}` with the version it was loaded at, the full merged config, and an
   * optional name — all under X-Algo-Lab or prod refuses the write. A version that no longer matches is a
   * 409 (someone edited it meanwhile); the caller refetches rather than forcing the save.
   */
  const useUpdateCopy = (options?: UseMutationOptions<StrategyDraftSummary, ApiError, { copyId: string; body: { draftVersion: string; config: Record<string, unknown>; name?: string } }>) => {
    return useMutation({
      mutationFn: ({ copyId, body }) =>
        client.put<StrategyDraftSummary>(`/v1/strategy-copies/${encodeURIComponent(copyId)}`, body, { headers: { "X-Algo-Lab": "1" } }),
      onSuccess: (_result, { copyId }) => {
        qc.invalidateQueries({ queryKey: queryKeys.algoLab.draftDetail(copyId) });
        qc.invalidateQueries({ queryKey: queryKeys.algoLab.strategyDrafts() });
      },
      ...options,
    });
  };

  // ===== TERMINAL =====
  /**
   * Candles for one chart key at one interval. `name` may be a bare symbol; it is prefixed for the route.
   * `day` is a recorded session of the intraday route — see chartRequest.
   */
  const useTerminalChart = (
    name: string,
    interval: string,
    options?: Omit<UseQueryOptions<ChartData, ApiError>, "queryKey" | "queryFn">,
    day?: string | null,
  ) => {
    const instrument = chartInstrument(name);
    const request = chartRequest(instrument, interval, day);
    return useQuery({
      queryKey: queryKeys.terminal.chart(instrument, interval, day ?? null),
      queryFn: () => client.get<ChartData>(request.path, { params: request.params }),
      enabled: !!instrument && !!interval,
      staleTime: DAILY_INTERVALS.has(interval) ? 10 * 60 * 1000 : 30 * 1000,
      ...options,
    });
  };

  // Terminal chart scroll-back (Manjeet, 27 Nov 2026): the page of sessions behind the left edge of the chart.
  // Imperative rather than a query — the canvas prepends it in front of the bars it already holds, and the
  // same page must not be fetched twice while one is in flight. Keyed by the exact page, so switching the
  // symbol or interval mid-scroll cannot hand the old instrument's bars to the new chart.
  const olderCandlesReads = new Map<string, Promise<ChartData>>();
  const readOlderCandles = (name: string, interval: string, before: number): Promise<ChartData> => {
    const request = chartRequest(chartInstrument(name), interval, null, before);
    const key = `${request.params.instrument}|${interval}|${before}`;
    const running = olderCandlesReads.get(key);
    if (running) return running;
    const page = client.get<ChartData>(request.path, { params: request.params });
    olderCandlesReads.set(key, page);
    page.finally(() => olderCandlesReads.delete(key)).catch(() => {});
    return page;
  };

  // ===== HISTORY =====
  const useHistory = (params?: QueryParams, options?: UseQueryOptions<HistoryResponse, ApiError>) => {
    return useQuery({
      queryKey: queryKeys.history.all(params),
      queryFn: () => client.get<HistoryResponse>("/v1/history", { params }),
      staleTime: 30 * 1000,
      ...options,
    });
  };

  return {
    // Auth
    useMe,
    useBrokerConnection,
    useMfa,
    useLogin,
    useLogout,
    useLogoutAll,
    // Baskets
    useBaskets,
    useExitLeg,
    useRecordExitPrice,
    useRemoveLeg,
    useCloseBasket,
    useDeleteBasket,
    useBackfillExits,
    // Positions
    useOpenPositions,
    useClosedPositions,
    useIciciAccount,
    readFreshOrders,
    // Paper book
    usePaperTrades,
    // Watchlist
    useWatchlist,
    useBuiltinWatchlist,
    useEquitySearch,
    useAddToWatchlist,
    useRemoveFromWatchlist,
    useCreateWatchlist,
    useRenameWatchlist,
    // Option Chain
    useOptionChain,
    useOptionChains,
    useChainUnderlyings,
    useContractUnderlyings,
    useStrategyAnalysis,
    usePlanningMargin,
    // Orders
    useOrderIntents,
    useBrokerLiveOrders,
    usePlaceOrder,
    useCancelOrder,
    useCancelGtt,
    useBrokerOrderCommand,
    useOptionDrafts,
    useOrderSnapshot,
    useEquityQuote,
    useOrderDestinations,
    useGttOrders,
    useOrderInbox,
    useOrderNoticeRead,
    // Market
    useMarketQuotes,
    useIndices,
    useMarketDepth,
    // Scanner
    useAutomations,
    useLiveTrades,
    useTechnicalEvents,
    useScannerEvidence,
    // Sector rotation
    useSectorRotation,
    // Algo Lab
    useFleet,
    useDrafts,
    useManagedRuns,
    useStrategyDrafts,
    useDraftDetail,
    useLiveReadiness,
    useStartLiveCopy,
    useCloseRun,
    useUpdateCopy,
    // Terminal
    useTerminalChart,
    readOlderCandles,
    // History
    useHistory,
  };
}

// Type for the API hooks object returned by createApiHooks
export type ApiHooks = ReturnType<typeof createApiHooks>;

// Type definitions (mirror backend schemas)
/**
 * Exactly what `/v1/auth/me` answers in prod. A screen can only show what the server sends, so the shape
 * carries the two flags the desks gate on instead of a plan or a broker list the route never returns.
 */
export interface User {
  id: string;
  email: string;
  /** Only for a phone-registered account, whose email is a placeholder nobody reads. */
  displayName?: string;
  mfaRequired?: boolean;
  adminRole?: string | null;
  /** Broker credentials saved on the server - not proof that a broker session is still alive. */
  hasBroker?: boolean;
  visualDirection?: string;
}

export interface BrokerStatus {
  provider: string;
  connected: boolean;
  accountId?: string;
  accountName?: string;
  expiresAt?: string;
}

export interface LoginRequest {
  email: string;
  password: string;
  otp?: string;
  remember?: boolean;
}

/** `mfaRequired: true` is the password-accepted step; the other shape proves a session exists. */
export type LoginResponse =
  | { mfaRequired: true }
  | { mfaRequired?: false; email: string; mfaEnrollmentRequired: boolean };

export interface BasketListResponse {
  baskets: Basket[];
  /** Prod's own sentence about where these rows came from and which source failed to load. */
  basis: string;
  /** Prod leaves this empty: an ungrouped position is worked out by the desk from the broker book. */
  unattributed: UnattributedLeg[];
}

/** One leg of a recorded basket, exactly as the server's BasketOut sends it. */
export interface BasketLeg {
  instrumentId: string;
  symbol: string;
  exchange: string;
  product: string;
  side: "BUY" | "SELL";
  quantity: number;
  entryPrice: number;
  exitPrice?: number | null;
  markPrice?: number | null;
  lots: number;
  lotSize: number;
  role?: string | null;
  exited: number;
  bookedPnl?: number | null;
  pending: boolean;
  /** Where an exit price came from when it was not this app's own order: the broker trade book or a price the trader typed. */
  exitSource?: string | null;
  exitAt?: string | null;
  exitNote?: string | null;
  bookedBasis?: string | null;
}

/** The open option legs, as the payoff chart reads them. Empty when the contracts are not exactly known. */
export interface PayoffLeg {
  instrumentId: string;
  underlying: string;
  symbol: string;
  expiry: string;
  strike: string;
  right: "CE" | "PE";
  /** Lowercase here, unlike BasketLeg.side. */
  action: "buy" | "sell";
  lots: number;
  lotSize: number;
  entryPrice: string;
}

/** What a basket still has working at the broker, when the basket came from one live order ticket. */
export interface BasketWorking {
  label: string;
  filled: number;
  total: number;
}

/** An estimated close's cost, or the reason this app cannot estimate it yet. Money arrives as strings. */
export interface BasketCharges {
  available: boolean;
  uncountedLots: number;
  total?: string | null;
  turnover?: string;
  fills?: number;
  lines?: Record<string, string>;
  reason?: string;
  basis?: string;
}

/** BasketOut. `kind` is 'order' | 'run' | 'manual' | 'paper'; a 'run' is live unless the provider says paper. */
export interface Basket {
  id: string;
  name: string;
  kind: string;
  sourceRef?: string | null;
  underlying: string;
  expiry: string;
  spot: number;
  tau: number;
  legs: BasketLeg[];
  margin: number;
  account: string;
  provider: string;
  attribution: string;
  realized: number;
  status: string;
  working?: BasketWorking | null;
  tags: string[];
  openedAt?: string | null;
  closedAt?: string | null;
  payoffLegs: PayoffLeg[];
  warnings: string[];
  charges?: BasketCharges | null;
}

/** A broker position the desk could not tie to any basket. */
export interface UnattributedLeg {
  instrumentId: string;
  symbol: string;
  exchange: string;
  product: string;
  side: "BUY" | "SELL";
  quantity: number;
  entryPrice: number;
  markPrice?: number | null;
  lots: number;
  lotSize: number;
}

export interface ExitLegRequest {
  basketId: string;
  instrumentId: string;
  lots: number;
  price: number;
}

export interface ExitLegResult {
  success: boolean;
  booked_pnl: number;
  exit_price: number;
  charges: number;
  remaining_qty: number;
}

export interface CloseBasketRequest {
  basketId: string;
  prices?: Record<string, number>;
}

export interface CloseBasketResult {
  success: boolean;
  closed?: boolean;
  realized?: number;
}

export interface RecordExitPriceRequest {
  basketId: string;
  symbol: string;
  price: number;
  quantity?: number;
}

export interface RemoveLegRequest {
  basketId: string;
  symbol: string;
  instrumentId?: string;
}

export interface BackfillRequest {
  since?: string;
  until?: string;
  symbols?: string[];
}

export interface BackfillResponse {
  provider: string;
  accountId: string;
  since: string;
  until: string;
  coveredFrom?: string;
  complete: boolean;
  executions: number;
  stored: number;
  orders: number;
  wanted: number;
  detailReads: number;
  failedReads: number;
  unpricedFills: number;
  deferredOrders: number;
  failure?: string;
}

export interface OpenPosition {
  symbol: string;
  side: "BUY" | "SELL" | "OTHER";
  quantity: number;
  // ICICI returns no average for MCX option legs, so a missing figure stays null rather than a fabricated 0.
  entryPrice: number | null;
  markPrice: number | null;
  unrealizedPnl: number | null;
  // The session's opening reference, sent beside the mark. A day figure is only ever measured from it, so a row
  // without one has no day figure rather than one measured from the entry price.
  previousClose: number | null;
  // Today's own fills, when the broker's day book proves them: the signed quantity filled today and the average
  // it was filled at. A day figure measured from the previous close is only honest for the part of the exposure
  // that predates the session, so these two let the row be split the way the web desk splits it. Null when prod
  // sent no evidence, which leaves the row unsplit rather than guessed.
  intradayQuantity: number | null;
  intradayAveragePrice: number | null;
  broker: string;
  account: string;
  product: string;
  exchange: string;
  expiry: string | null;
  // The two halves of a derivative's identity the broker sends beside its code. Together with the underlying
  // name they are what a canonical stream subscription is built from; a cash row carries neither.
  strike: string | null;
  right: string | null;
  // Prod's resolved contract identity, preferred over rebuilding one from the parts above. Null when the
  // server could not name the row, which is the only case the phone still has to assemble an id itself.
  instrumentId: string | null;
}

interface IciciPositionRow {
  stock_code?: string | null;
  exchange_code?: string | null;
  product_type?: string | null;
  expiry_date?: string | null;
  strike_price?: string | number | null;
  right?: string | null;
  action?: string | null;
  quantity?: string | number | null;
  average_price?: string | number | null;
  ltp?: string | number | null;
  marked_pnl_paise?: string | number | null;
  previous_close?: string | number | null;
  pnl?: string | number | null;
  // While the vendor feed is healthy and the market is open, prod moves the broker's own price out of `ltp`
  // and `previous_close` and leaves nulls there, because a broker snapshot must not read as market data. The
  // web desk reads these names; a screen that only reads `ltp` sees no price at all.
  broker_reported_ltp?: string | number | null;
  broker_reported_previous_close?: string | number | null;
  // The part of this position the broker's own day book proves was filled today, and the average it was filled
  // at. `services/portfolio.py::annotate_intraday_openings` writes both only when the day book was read whole,
  // so their absence is "no evidence", never "nothing opened today". `intraday_quantity` carries the position's
  // own sign: negative for a SELL.
  intraday_quantity?: string | number | null;
  intraday_average_price?: string | number | null;
  // The canonical contract prod resolved from the broker's code, and the only id the quote stream accepts.
  instrument_id?: string | null;
}

/** One section of the account response. Prod names its own state and its own reason, so a screen
 *  never has to guess why a list is empty. */
export interface IciciSection<T> {
  status?: "available" | "degraded" | "unavailable" | string | null;
  rows?: T[] | null;
  asOf?: string | null;
  reason?: string | null;
}

interface IciciHoldingRow {
  stock_code?: string | null;
  stock_name?: string | null;
  exchange_code?: string | null;
  quantity?: string | number | null;
  average_price?: string | number | null;
  current_market_price?: string | number | null;
  change_percentage?: string | number | null;
  booked_profit_loss?: string | number | null;
  investment_value?: string | number | null;
  market_value?: string | number | null;
  today_holding_pnl_estimate?: string | number | null;
  unrealized_holding_pnl?: string | number | null;
  quote_as_of?: string | null;
  instrument_id?: string | null;
}

export interface IciciAccountPayload {
  accountId?: string | null;
  asOf?: string | null;
  stale?: boolean | null;
  staleReason?: string | null;
  refreshing?: boolean | null;
  // A cold account is answered with HTTP 202 and this body, and 2xx is not an error to the client,
  // so a screen that only looks at rows would report an empty book while prod is still reading it.
  detail?: string | null;
  sections?: {
    portfoliopositions?: IciciSection<IciciPositionRow> | null;
    portfolioholdings?: IciciSection<IciciHoldingRow> | null;
    dematholdings?: IciciSection<Record<string, unknown>> | null;
    order?: IciciSection<IciciOrderRow> | null;
    orders_NSE?: IciciSection<IciciOrderRow> | null;
    orders_NFO?: IciciSection<IciciOrderRow> | null;
  } | null;
}

/** Keep the order list a direct read returned when the incoming poll's copy is older. */
export function keepNewerOrders(previous: IciciAccountPayload | undefined, incoming: IciciAccountPayload): IciciAccountPayload {
  const kept = previous?.sections?.order;
  if (!kept?.asOf || kept.status !== "available" || previous?.accountId !== incoming.accountId) return incoming;
  const next = incoming.sections?.order?.asOf;
  if (next && Date.parse(next) >= Date.parse(kept.asOf)) return incoming;
  return { ...incoming, sections: { ...incoming.sections, order: kept } };
}

export interface IciciOrderRow {
  order_id?: string | number | null;
  exchange_code?: string | null;
  stock_code?: string | null;
  product_type?: string | null;
  action?: string | null;
  order_type?: string | null;
  price?: string | number | null;
  quantity?: string | number | null;
  pending_quantity?: string | number | null;
  cancelled_quantity?: string | number | null;
  filled_quantity?: string | number | null;
  average_price?: string | number | null;
  status?: string | null;
  order_datetime?: string | null;
  order_time?: string | null;
  exchange_time?: string | null;
  message?: string | null;
  remark?: string | null;
  validity?: string | null;
  user_remark?: string | null;
}

/** Prod sends some figures as numbers and others as text, so every figure is read the same way.
 *  A value the server left blank stays null: Number("") is 0, which would report a price the
 *  broker never gave. */
const toNumber = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (text === "") return null;
  const n = Number(text.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};

/** Marks the way the web desk does: the broker reports no price as null, and 0 is not a price. */
const iciciPrice = (value: unknown): number | null => {
  const n = toNumber(value);
  return n !== null && n > 0 ? n : null;
};

/** The owner's open positions, from the broker rows the Positions desk on the web reads.
 *  A flat row (quantity 0) is not a position, matching the web filter. */
export function iciciOpenPositions(payload: IciciAccountPayload): OpenPosition[] {
  const account = payload.accountId ?? "unknown";
  const rows = payload.sections?.portfoliopositions?.rows ?? [];
  return rows
    .filter(row => {
      const quantity = toNumber(row.quantity);
      return quantity !== null && quantity !== 0;
    })
    .map(row => {
      const action = String(row.action ?? "").trim().toUpperCase();
      const side: OpenPosition["side"] = action.startsWith("B") ? "BUY" : action.startsWith("S") ? "SELL" : "OTHER";
      const quantity = Math.abs(toNumber(row.quantity) ?? 0);
      // ICICI's own code already names the strike and the side, and it is the token /v1/orders places,
      // so a row keeps exactly what the broker sent. Appending strike and right again produced a label
      // with spaces in it, which is the one form the order ticket's contract refuses.
      const symbol = String(row.stock_code ?? "").trim();
      const markedPaise = toNumber(row.marked_pnl_paise);
      return {
        symbol: symbol || "Unavailable",
        side,
        quantity,
        entryPrice: iciciPrice(row.average_price),
        // The broker's own mark is still the price of the row when prod quarantines it from the REST copy, so
        // it is read from where the server left it. A row with neither shows no figure rather than a zero.
        markPrice: iciciPrice(row.ltp) ?? iciciPrice(row.broker_reported_ltp),
        // Prod's mark wins when it wrote one; otherwise the broker's own rupee figure is the reported P&L, which
        // is what the web desk reads (overview/icici-model.ts) and this screen used to drop.
        unrealizedPnl: markedPaise === null ? toNumber(row.pnl) : markedPaise / 100,
        previousClose: iciciPrice(row.previous_close) ?? iciciPrice(row.broker_reported_previous_close),
        // Kept signed exactly as the server wrote it: `annotate_intraday_openings` signs the quantity to the
        // position's own side and refuses to annotate a day book that ran against it, so the sign is the second
        // half of that proof. Dropping it here would let a sell-down read as a fresh buy.
        intradayQuantity: toNumber(row.intraday_quantity) || null,
        intradayAveragePrice: iciciPrice(row.intraday_average_price),
        broker: "icici",
        account,
        product: String(row.product_type ?? "Unavailable"),
        exchange: String(row.exchange_code ?? "Unavailable"),
        expiry: row.expiry_date == null ? null : String(row.expiry_date),
        strike: row.strike_price == null ? null : String(row.strike_price),
        right: row.right == null ? null : String(row.right),
        instrumentId: typeof row.instrument_id === "string" ? row.instrument_id.trim() || null : null,
      };
    });
}

/** One delivery holding, in plain words. ICICI's own holding rows carry the figures; nothing here
 *  is computed on the client, so a number on the screen is a number the broker reported. */
export interface Holding {
  symbol: string;
  name: string | null;
  exchange: string;
  // Prod's resolved contract identity; a cash row's is the same one the phone would build, and the stream's key.
  instrumentId: string | null;
  quantity: number;
  averagePrice: number | null;
  currentPrice: number | null;
  changePercent: number | null;
  investedValue: number | null;
  marketValue: number | null;
  unrealizedPnl: number | null;
  todayPnl: number | null;
  bookedPnl: number | null;
  accountId: string;
  asOf: string | null;
}

/** The owner's delivery holdings, from the section the web's cash-holdings desk reads. Demat rows are
 *  identity evidence only and never feed this list. A flat row is not a holding, matching the
 *  positions filter above. */
export function iciciHoldings(payload: IciciAccountPayload): Holding[] {
  const account = payload.accountId ?? "unknown";
  const section = payload.sections?.portfolioholdings;
  const rows = section?.rows ?? [];
  return rows
    .filter(row => {
      const quantity = toNumber(row.quantity);
      return quantity !== null && quantity !== 0;
    })
    .map(row => {
      const quantity = Math.abs(toNumber(row.quantity) ?? 0);
      return {
        symbol: String(row.stock_code ?? "Unavailable"),
        name: row.stock_name == null || String(row.stock_name).trim() === "" ? null : String(row.stock_name),
        exchange: String(row.exchange_code ?? "Unavailable"),
        instrumentId: typeof row.instrument_id === "string" ? row.instrument_id.trim() || null : null,
        quantity,
        averagePrice: iciciPrice(row.average_price),
        currentPrice: iciciPrice(row.current_market_price),
        changePercent: toNumber(row.change_percentage),
        // Prod already turned these paise figures into rupees, so dividing again would shrink every
        // holding a hundredfold. They stay null when the broker had no price to value against.
        investedValue: toNumber(row.investment_value),
        marketValue: toNumber(row.market_value),
        unrealizedPnl: toNumber(row.unrealized_holding_pnl),
        todayPnl: toNumber(row.today_holding_pnl_estimate),
        bookedPnl: toNumber(row.booked_profit_loss),
        accountId: account,
        asOf: row.quote_as_of ?? section?.asOf ?? payload.asOf ?? null,
      };
    });
}

/** One broker order, normalized from ICICI's native row shape. */
export interface BrokerOrder {
  orderId: string;
  provider: string;
  exchange: string;
  symbol: string | null;
  side: "BUY" | "SELL" | null;
  product: string | null;
  orderType: string | null;
  quantity: number;
  price: number | null;
  filledQuantity: number | null;
  pendingQuantity: number | null;
  status: string;
  timestamp: string | null;
  message: string | null;
}

/** All orders from the ICICI account snapshot — the single source of truth for broker orders.
 *  Prod merges orders_NSE + orders_NFO into a single `order` section, so we only read that. */
export function iciciOrders(payload: IciciAccountPayload): BrokerOrder[] {
  const account = payload.accountId ?? "unknown";
  const section = payload.sections?.order;
  if (!section?.rows?.length) return [];

  const orders: BrokerOrder[] = [];
  for (const row of section.rows) {
    const qty = toNumber(row.quantity) ?? 0;
    const filled = toNumber(row.filled_quantity) ?? toNumber(row.quantity) ?? 0;
    const pending = toNumber(row.pending_quantity) ?? 0;
    const action = String(row.action ?? "").trim().toUpperCase();
    orders.push({
      orderId: String(row.order_id ?? ""),
      provider: "icici",
      exchange: String(row.exchange_code ?? ""),
      symbol: row.stock_code ? String(row.stock_code) : null,
      side: action === "BUY" ? "BUY" : action === "SELL" ? "SELL" : null,
      product: row.product_type ? String(row.product_type) : null,
      orderType: row.order_type ? String(row.order_type) : null,
      quantity: Math.abs(qty),
      price: iciciPrice(row.price),
      filledQuantity: Math.abs(filled),
      pendingQuantity: Math.abs(pending),
      status: String(row.status ?? "UNKNOWN"),
      timestamp: row.order_datetime ?? row.order_time ?? row.exchange_time ?? null,
      message: row.message ?? row.remark ?? null,
    });
  }
  return orders;
}

export type AccountSectionKind = "cold" | "ready" | "stale" | "degraded" | "unavailable";

/** Which of prod's five answers this list is in, with the server's own words for why. A screen uses
 *  this instead of treating "no rows" as "nothing to show", which during a cold snapshot is a lie. */
export function iciciAccountSection(
  payload: IciciAccountPayload | undefined | null,
  name: "portfolioholdings" | "portfoliopositions" | "order",
): { kind: AccountSectionKind; reason: string | null } {
  if (!payload) return { kind: "unavailable", reason: null };
  if (!payload.sections && typeof payload.detail === "string" && payload.detail !== "") {
    return { kind: "cold", reason: payload.detail };
  }
  const section = payload.sections?.[name];
  // An answer that names sections but omits this one never carried the list at all. Calling that `ready`
  // let the desk render an empty book, which is the one reading a trader cannot act on.
  const word = name === "portfolioholdings" ? "holdings" : name === "portfoliopositions" ? "positions" : "orders";
  if (!section) return { kind: "unavailable", reason: `The broker's answer did not include ${word}.` };
  const status = String(section?.status ?? "");
  if (status === "unavailable") return { kind: "unavailable", reason: section?.reason ?? payload.staleReason ?? null };
  if (status === "degraded") return { kind: "degraded", reason: section?.reason ?? payload.staleReason ?? null };
  if (payload.stale === true) {
    return { kind: "stale", reason: payload.staleReason ?? "Showing last saved broker data." };
  }
  return { kind: "ready", reason: null };
}

export interface ClosedPosition {
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  entryPrice: number;
  exitPrice: number | null;
  realizedPnl: number | null;
  closedAt: string | null;
  provider: string;
  account: string;
  basket: string | null;
  source: string;
}

/** One watchlist row as prod prices it. A symbol the server could not price stays null. */
export interface WatchlistRow {
  exchange: string;
  symbol: string;
  name: string;
  ltp: number | null;
  close: number | null;
  change: number | null;
  changePct: number | null;
}

export interface WatchlistInfo {
  number: number;
  count: number;
  name?: string;
}

/** The envelope shared by GET /v1/watchlist?list=N and GET /v1/watchlist/builtin/{name}. */
export interface WatchlistPage {
  asOf: string;
  list: number;
  limit: number;
  maxLists: number;
  lists: WatchlistInfo[];
  pricesAvailable: boolean;
  pricesPending: boolean;
  items: WatchlistRow[];
  name?: string;
  readOnly?: boolean;
  total?: number;
  page?: number;
  pageSize?: number;
  membershipSource?: string;
  /** Every member of a built-in list as canonical instrument ids (page 0 carries the whole list). */
  instruments?: (string | null)[];
}

export type BuiltinListName = "nifty_50" | "nifty_bank" | "nifty_midcap_150" | "fo";

/** The read-only lists prod builds from published index membership, in tab order. */
export const BUILTIN_LISTS: { name: BuiltinListName; label: string }[] = [
  { name: "nifty_50", label: "Nifty 50" },
  { name: "nifty_bank", label: "Bank Nifty" },
  { name: "nifty_midcap_150", label: "Midcap 150" },
  { name: "fo", label: "F&O stocks" },
];

export interface WatchlistAdd {
  exchange: string;
  symbol: string;
  list: number;
}

export interface SecuritySearch {
  results: { exchange: string; symbol: string; name: string }[];
  verified: boolean;
  catalogueTotal: number;
  source: string;
}

/** What the server knows about one quoted price. A chain never fabricates a change figure. */
export type QuoteQuality = "live" | "delayed" | "stale" | "eod" | "manual" | "unavailable";

/** Prod names its quote states in code; every screen says the same words for what they mean. */
export const QUALITY_WORD: Record<string, string> = {
  live: "live price",
  delayed: "delayed price",
  stale: "old price",
  eod: "last close",
  manual: "a hand-entered price",
  unavailable: "no price from the broker",
};

export interface OptionChainData {
  underlying: string;
  /** The expiry these rows belong to; chosen by the server when the caller asked for none. */
  expiry: string;
  /** Every expiry currently listed for this underlying, oldest first — the picker's own choices. */
  expiries: string[];
  lotSize: number;
  spot: SpotQuote;
  atTheMoneyStrike: string;
  rows: OptionRow[];
  marketOpen: boolean;
  /** How these prices were arrived at, in the server's own words. */
  basis: string;
  provider: string;
  /** Present only when the live source could not answer and another one supplied these prices. */
  fallback?: { from: string; to: string; reason: string } | null;
  /**
   * Set when these prices are the last complete frame the server kept rather than a read of this moment.
   * The server answers with it twice: after the session closes, and while a cold ladder read finishes behind
   * the response — the second case leaves `marketOpen` true, so a screen cannot tell the two apart from it.
   */
  displaySnapshot?: boolean;
  /** Set with `displaySnapshot` while the read that will replace these prices is still running. */
  refreshing?: boolean;
  asOf: string;
}

export interface SpotQuote {
  price: string | null;
  quality: QuoteQuality;
  at: string | null;
  source?: string;
}

export interface OptionRow {
  strike: string;
  isAtTheMoney: boolean;
  call: OptionQuote | null;
  put: OptionQuote | null;
}

export interface OptionQuote {
  symbol: string;
  /**
   * The identity the broker's own master binds this row to, or null when the provider has none to give.
   * This is what a press sends: a ladder quotes an option under one label and the broker orders it under
   * another, so the row's own `symbol` is not always placeable. Reference for aiming only - prod still
   * re-checks it against the master at send time.
   */
  order: { exchange: string; tradingsymbol: string } | null;
  instrumentId: string;
  ltp: string | null;
  bid: string | null;
  ask: string | null;
  iv: number | null;
  delta: number | null;
  oi: number | null;
  /** Percent change in open interest since the previous session, null when the source has none. */
  oiChangePct: number | null;
  volume: number | null;
  ltpAt?: string | null;
  quote: { at: string | null; quality: QuoteQuality };
}

export interface UnderlyingInfo {
  name: string;
  lotSize: number;
  /** True for an index (NIFTY, BANKNIFTY, SENSEX); false for an F&O stock. */
  index: boolean;
}

export interface UnderlyingList {
  asOf: string;
  provider: string;
  underlyings: UnderlyingInfo[];
}

/** One leg of the POST body. The server model forbids unknown keys, so this list is the whole contract. */
export interface StrategyAnalysisLeg {
  action: "buy" | "sell";
  right: "CE" | "PE";
  exchange: "NSE" | "BSE";
  strike: string;
  expiry: string;
  lots: number;
  lotSize: number;
  price: string;
  entryPrice?: string;
  /** The underlying price this option price was seen against. Without it there is no T+0 estimate. */
  entrySpot?: string;
  /** When that price was seen, with its offset. */
  pricedAt?: string;
}

export interface StrategyAnalysisRequest {
  spot: string;
  rate: number;
  dividend: number;
  spotShockPct?: number;
  ivShiftPoints?: number;
  legs: StrategyAnalysisLeg[];
}

export interface MarginRequestLeg {
  underlying: string;
  exchange: "NSE" | "BSE" | "UNKNOWN";
  action: "buy" | "sell";
  right: "CE" | "PE";
  strike: string;
  expiry: string;
  lots: number;
  lotSize: number;
  price?: string;
  spot?: string;
  previousClose?: string;
}

export interface MarginRequest {
  legs: MarginRequestLeg[];
}

/** Prod's StrategyAnalysis, field for field. Money and strikes are decimal strings; curve values are rupees. */
export interface StrategyAnalysis {
  spot: string;
  assumptions: { ratePct: number; dividendPct: number };
  curve: {
    spots: number[];
    /** The payoff at expiry, one value per `spots`. */
    expiry: number[] | null;
    /** The T+0 estimate, one value per `spots`. Null when the model could not calibrate the basket. */
    today: number[] | null;
    /** Expiry payoff less the entry charges. */
    postTax?: number[];
  };
  expiry: {
    available: boolean;
    reason?: string;
    /** Set when the legs expire on different dates: the curve is drawn at this, the earliest, date. */
    basis?: "front-expiry";
    settlement?: string;
    maxProfit?: string | null;
    maxProfitUnbounded?: boolean;
    maxLoss?: string | null;
    maxLossUnbounded?: boolean;
    breakevens?: string[];
    netDebit?: string;
  };
  /** Single-expiry strategies only. */
  friction?: {
    available: boolean;
    turnover?: string;
    lines?: Record<string, string>;
    total?: string;
    basis?: string;
    postTax?: { maxProfit: string | null; maxLoss: string | null; breakevenShiftPoints: string | null; breakevens?: string[] };
  };
  greeks:
    | { available: true; delta: number; gamma: number; theta: number; vega: number; rho?: number;
        ivPct: number; basis: string; legs: { delta: number; theta: number; ivPct?: number }[] }
    | { available: false; reason: string };
  pop: { available: true; value: number; basis: string } | { available: false; reason: string };
  scenario:
    | { available: true; spot: number; spotShockPct: number; ivShiftPoints: number; pnlToday: number; pnlAtExpiry: number | null }
    | { available: false; reason: string };
}

/**
 * What /v1/planning-margin answers: the estimate, or the reason there is none. Every money value is a
 * decimal string, and the endpoint takes at most eight legs.
 */
export interface MarginEstimate {
  available: boolean;
  amount?: string | null;
  span?: string | null;
  reason?: string | null;
  stale?: boolean;
  parameterDate?: string | null;
  parameterFile?: string | null;
  breakdown?: { riskRequirement?: string; exposure?: string; premium?: string };
  label?: string;
  method?: string;
  brokerVerified?: boolean;
  notes?: string[];
  asOf?: string | null;
  feedStatus?: string | null;
}

export interface OrderIntent {
  clientId: string;
  provider: string;
  brokerAccountId?: string;
  accountId?: string;
  basketName?: string;
  createdAt: string;
  updatedAt?: string | null;
  orders: OrderLine[];
  /**
   * Prod's own words for what became of the instruction. `needs_manual` is the worker parking a row it can
   * no longer settle and `blocked` an instruction that was never sent; both are states the phone has to name
   * and refuse an action on, so the union lists them rather than narrowing what the server can answer with.
   */
  status: "queued" | "working" | "unknown" | "filled" | "partial" | "cancelled" | "failed" | "blocked" | "needs_manual";
  /** Prod's own flag once a cancellation has been asked for; a repeat request is a no-op, so a screen
   *  that offers the button again would be showing a dead control. Other states the server tracks -
   *  `needs_manual`, where automatic cancellation has stopped - arrive as this same string. */
  cancelRequested?: boolean;
  message?: string | null;
}

export interface OrderLine {
  index?: number;
  tradingsymbol: string;
  symbol?: string;
  side: "BUY" | "SELL";
  exchange: string;
  product: string;
  quantity: number;
  price?: string | number;
  filledQuantity: number;
  averagePrice: string | null;
  state: string;
  message?: string | null;
  orderId?: string;
}

export interface BrokerLiveOrder {
  order_id: string;
  provider: string;
  exchange: string;
  tradingsymbol: string | null;
  product: string | null;
  transaction_type: "BUY" | "SELL";
  order_type: string;
  quantity: number;
  price: number | null;
  filled_quantity: number | null;
  pending_quantity: number | null;
  status: string;
  order_timestamp: string | null;
  tag?: string | null;
  message?: string | null;
}

export interface GttOrder {
  id: string;
  draft_id: string | null;
  provider: string;
  account_id: string;
  order_spec: Record<string, unknown>;
  trigger_price: string;
  state: "requested" | "placing" | "active" | "failed" | "cancelled" | "cancel_requested" | "cancelling" | "unknown";
  broker_gtt_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * One instruction handed to prod. `clientId` is the idempotency reference the server fences on, so
 * a retry of the same ticket must reuse it instead of generating a new one, and an unanswered
 * request is never proof that nothing was placed.
 */
export interface PlaceOrderRequest {
  clientId: string;
  provider: string;
  accountId: string;
  basketName?: string;
  orders: PlaceOrderLine[];
}

/**
 * Prod accepts exactly these six keys and nothing else: its model forbids extras, and a price is
 * mandatory because every instruction leaves as a limit. `price` is a two-decimal string, the same
 * form the web ticket freezes into its retry journal.
 */
export interface PlaceOrderLine {
  tradingsymbol: string;
  exchange: "NSE" | "BSE" | "NFO" | "BFO";
  side: "BUY" | "SELL";
  quantity: number;
  product: "CNC" | "MIS" | "NRML";
  price: string;
}

export interface OrderDestination {
  provider: string;
  accountId: string;
}

export interface OrderDestinations {
  accounts: OrderDestination[];
}

/**
 * The single-symbol read behind the buy popup. Prod omits a side of the book it has no evidence
 * for, so `bid`/`ask` stay optional and `depthMessage` carries the reason the screen can show.
 */
export interface EquityQuote {
  exchange: string;
  symbol: string;
  name?: string | null;
  ltp?: number | null;
  close?: number | null;
  change?: number | null;
  changePct?: number | null;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  volume?: number | null;
  bid?: number | null;
  ask?: number | null;
  bidQuantity?: number | null;
  askQuantity?: number | null;
  at?: string | null;
  source?: string | null;
  depthMessage?: string | null;
  // Prod sends these on the same read whenever the paced broker read has them, and omits a key it
  // has no evidence for, so each one is optional rather than a zero the screen would have to hide.
  high52?: number | null;
  low52?: number | null;
  averagePrice?: number | null;
  quality?: QuoteQuality | null;
  priceDate?: string | null;
  depthAt?: string | null;
  /** The five-level book the account's socket accepted, kept beside the price it was read with. */
  depth?: { buy: DepthLevel[]; sell: DepthLevel[] } | null;
}

/**
 * Prod's receipt for one instruction. Admission is asynchronous, so a leg's `orderId` is absent
 * until the broker acknowledges it and `state` is what the screen is allowed to describe.
 */
export interface OrderResponse {
  clientId: string;
  provider?: string;
  status: string;
  message?: string | null;
  repeat?: boolean;
  admissionMs?: number;
  orders: Array<{
    orderId?: string | null;
    tradingsymbol: string;
    state: string;
    message?: string | null;
    filledQuantity?: number;
    averagePrice?: string | null;
  }>;
}

/** One leg as the builder holds it: what the trader chose, before prod names the contract. */
export interface OptionDraftLeg {
  expiry: string;
  strike: string;
  right: "CE" | "PE";
  side: "BUY" | "SELL";
  lots: number;
  lotSize: number;
  /** The limit price this leg leaves at, two decimals, because prod has no market order. */
  price: string;
}

/**
 * The basket handed to prod's resolver. `accountId` is left out unless the trader picked one, and the
 * server then binds its own live broker session and answers with the account it used.
 */
export interface OptionDraftsRequest {
  provider: string;
  accountId?: string;
  underlying: string;
  legs: OptionDraftLeg[];
}

/** The resolved lines, in the order they were staged, ready for `/v1/orders` without further edits. */
export interface OptionDraftsResponse {
  provider: string;
  accountId: string;
  orders: PlaceOrderLine[];
}

/**
 * What became of one instruction. `status` is the basket's, `phase` how far prod got with it, and each
 * leg carries the broker's own answer once there is one — so this is the screen's only evidence of a
 * fill, since the send itself is admission and never a fill.
 */
export interface OrderSnapshot {
  clientId: string;
  provider?: string;
  basketName?: string | null;
  status: string;
  phase?: string | null;
  message?: string | null;
  createdAt?: string;
  cancelRequested?: boolean;
  orders: Array<{
    index: number;
    exchange: string;
    tradingsymbol: string;
    side: "BUY" | "SELL";
    quantity: number;
    price: string;
    state: string;
    filledQuantity?: number | null;
    averagePrice?: string | null;
    orderId?: string | null;
    message?: string | null;
  }>;
}

export interface MarketQuote {
  symbol: string;
  ltp: number | null;
  close: number | null;
  change: number | null;
  changePct: number | null;
  high: number | null;
  low: number | null;
  open: number | null;
  volume: number | null;
  bid: number | null;
  ask: number | null;
  bidQty: number | null;
  askQty: number | null;
  at: string;
  quality: "live" | "stale" | "fallback";
}

/** One headline index, as the screen needs it: figures parsed, a missing price kept null. */
export interface IndexQuote {
  name: string;
  label: string;
  price: number | null;
  change: number | null;
  changePct: number | null;
  /** What prod says about the figure itself: live, delayed, stale, official-close or unavailable. */
  status: string;
  at: string | null;
}

export interface IndexStrip {
  asOf: string;
  provider: string;
  marketOpen: boolean;
  indices: IndexQuote[];
}

interface StripIndexRow {
  name?: string | null;
  price?: string | number | null;
  change?: string | number | null;
  changePct?: string | number | null;
  priceStatus?: string | null;
  dataStatus?: string | null;
  quote?: { at?: string | null } | null;
}

interface StripPayload {
  asOf?: string | null;
  provider?: string | null;
  marketOpen?: boolean | null;
  indices?: StripIndexRow[] | null;
}

/** Prod's index codes are not what a trader reads on a screen, so each gets its published name. */
const INDEX_LABELS: Record<string, string> = {
  NIFTY: "NIFTY 50",
  BANKNIFTY: "NIFTY BANK",
  FINNIFTY: "NIFTY FIN SERVICE",
  MIDCPNIFTY: "NIFTY MID SELECT",
  NIFTYMIDCAP100: "NIFTY MIDCAP 100",
  NIFTYSMALLCAP100: "NIFTY SMALLCAP 100",
  SENSEX: "SENSEX",
  BANKEX: "BSE BANKEX",
  INDIAVIX: "INDIA VIX",
};

export function indexStripRows(payload: StripPayload): IndexStrip {
  return {
    asOf: payload.asOf ?? "",
    provider: payload.provider ?? "unavailable",
    marketOpen: payload.marketOpen === true,
    indices: (payload.indices ?? []).map(row => ({
      name: String(row.name ?? "Unavailable"),
      label: INDEX_LABELS[String(row.name ?? "")] ?? String(row.name ?? "Unavailable"),
      price: toNumber(row.price),
      change: toNumber(row.change),
      changePct: toNumber(row.changePct),
      status: String(row.dataStatus ?? row.priceStatus ?? "unavailable"),
      at: row.quote?.at ?? null,
    })),
  };
}

export interface MarketDepth {
  symbol: string;
  bids: DepthLevel[];
  asks: DepthLevel[];
  at: string;
}

export interface DepthLevel {
  price: number;
  quantity: number;
  orders: number;
}

export interface Automation {
  id: string;
  name: string;
  status: "running" | "stopped" | "error";
  config: Record<string, unknown>;
  lastRun?: string;
  nextRun?: string;
}

export interface LiveTrade {
  id: string;
  automationId: string;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  entryPrice: number;
  markPrice: number;
  unrealizedPnl: number;
  openedAt: string;
  status: "open" | "closing" | "closed";
}

export interface FleetItem {
  id: string;
  name: string;
  status: "running" | "stopped" | "pending";
  capital: number;
  deployed: number;
  pnl: number;
  strategy: string;
}

/** The engine's own recovery label for a run: waiting, actively monitoring, or needs a human review. */
export interface RunHealth {
  state: "waiting" | "monitoring" | "review";
  label: string;
  detail: string;
}

/**
 * One managed run as the engine stores it. Field names are the server's snake_case and are kept verbatim
 * because they are read straight off the rows; only the parts the running list renders are typed here.
 * `mode` separates paper from live and `status` is open / entry-pending / exit-pending / attention / closed.
 */
export interface ManagedRun {
  id: string;
  name: string;
  mode: string;
  status: string;
  strategy?: string;
  strategy_copy_id?: string | null;
  provider?: string | null;
  account_id?: string | null;
  expires_at?: string | null;
  pnl?: string | null;
  last_error?: string | null;
  mark_at?: string | null;
  mark_quality?: string | null;
  unresolved?: boolean;
  management_mode?: "manual" | "automated" | null;
  created_at?: string | null;
  health?: RunHealth | null;
  pending_order_states?: string[] | null;
  /** The engine's frozen plan: `underlying` picks the ladder, `legs` are the priced contracts it entered. */
  basket?: { underlying?: string; legs?: ManagedBasketLeg[] } | null;
  /** The saved rules the engine manages this run by (targets, exits, wings) — read on the detail screen. */
  rules?: Record<string, unknown> | null;
  positions?: {
    instrumentId: string;
    action: string;
    strike: string;
    right: string;
    expiry: string;
    openQuantity: number;
    entryPrice?: string | null;
    markPrice?: string | null;
  }[];
}

/** One leg of a running basket: the exact contract plus its saved lots, lot size and reference prices. */
export interface ManagedBasketLeg {
  instrumentId: string;
  action: string;
  right: string;
  strike: string;
  expiry: string;
  lots: number;
  lotSize?: number | null;
  entryPrice?: string | null;
  price?: string | null;
}

export interface ManagedRunsResponse {
  runs: ManagedRun[];
  events?: unknown[];
}

/** The saved configuration that turns a draft into a startable strategy copy. `config` holds the rules. */
export interface StrategySetup {
  template: string;
  version: number;
  config: Record<string, unknown>;
  preview?: unknown;
}

/** One row of `/v1/strategy-drafts`. `updatedAt` is the optimistic-lock version a live start must echo. */
export interface StrategyDraftSummary {
  id: string;
  name: string;
  underlying: string;
  status: string;
  legCount: number;
  createdAt: string;
  updatedAt: string;
  strategySetup?: StrategySetup | null;
}

/**
 * `GET /v1/strategy-drafts/{id}` — the same summary plus the ordered legs the plan was priced against and
 * the reference spot each was seen at. `updatedAt` stays the optimistic-lock version for a settings save.
 */
export interface DraftDetail extends StrategyDraftSummary {
  legs?: {
    instrumentId: string;
    action: string;
    right: string;
    strike: string;
    expiry: string;
    lots: number;
    lotSize?: number | null;
    reference?: { price?: string | null; spot?: string | null; quality?: string | null; pricedAt?: string | null };
  }[];
}

export interface LiveReadiness {
  available: boolean;
  executionReady: boolean | null;
  provider: string | null;
  accountId: string | null;
  reason: string | null;
}

/** Body of `/v1/strategy-copies/{id}/start` for live mode. `acknowledge` must be literally true. */
export interface LiveStartRequest {
  requestId: string;
  draftVersion: string;
  mode: "live";
  provider: string;
  accountId: string;
  acknowledge: true;
  ownerRiskConsent?: boolean;
}

export interface LiveStartResult {
  id: string;
  status: string;
  created: boolean;
  queued?: boolean;
}

export interface Draft {
  id: string;
  name: string;
  legs: DraftLeg[];
  createdAt: string;
  updatedAt: string;
}

export interface DraftLeg {
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  strike: number;
  expiry: string;
  right: "CE" | "PE";
  underlying: string;
}

export interface ChartData {
  candles: Candle[];
  hasMore: boolean;
  source: string;
  /** The bar the live recorder is still building. Only the intraday route sends one; it is the candle ticks extend. */
  forming?: Candle | null;
  /** The server's own freshness label for this record (LIVE, STALE, FALLBACK, NO_DATA, ...). */
  dataStatus?: string | null;
  /** True when the record came from the live session rather than a stored archive. */
  live?: boolean;
  asOf?: string | null;
  /** The session the intraday route read. A past day is served from the recorded archive, not the broker. */
  day?: string | null;
  /** Every session the server holds candles for, newest first. The intraday route's own list. */
  availableDays?: string[];
  /** The oldest bar in this page — the stamp the next page backwards starts from. */
  olderThan?: number | null;
  /** False once the archive has no session older than `olderThan`, so the chart stops asking. */
  moreHistory?: boolean;
}

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface HistoryResponse {
  closedBaskets: ClosedBasketView[];
  automatedRuns: ClosedAutomatedRun[];
  singleTrades: ClosedSingleTrade[];
  closedCount: number | null;
}

export interface ClosedBasketView {
  id: string;
  name: string;
  expiry: string;
  account: string;
  provider: string;
  realized: number;
  status: string;
  closedAt: string | null;
  legs: ClosedBasketLeg[];
}

export interface ClosedBasketLeg {
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  entryPrice: number;
  exitPrice?: number | null;
  bookedPnl: number | null;
  exitSource?: string | null;
  exitAt?: string | null;
  exitNote?: string | null;
}

export interface ClosedAutomatedRun {
  id: string;
  name: string;
  realized: number;
  closedAt: string | null;
  legs: ClosedRunLeg[];
}

export interface ClosedRunLeg {
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  entryPrice: number;
  exitPrice: number | null;
  realizedPnl: number | null;
}

export interface ClosedSingleTrade {
  symbol: string;
  exchange: string;
  product: string;
  side: "BUY" | "SELL";
  quantity: number;
  entryPrice: number | null;
  exitPrice: number | null;
  realizedPnl: number | null;
  closedAt: string | null;
  provider: string;
  account: string;
  basket: string | null;
  source: string;
}