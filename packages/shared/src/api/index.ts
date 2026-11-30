/**
 * API Layer - Shared between web and mobile
 *
 * Exports:
 * - createApiClient: Factory for creating configured API clients
 * - createApiHooks: Factory for creating TanStack Query hooks
 * - api: Pre-configured hooks using default client (for convenience)
 * - queryKeys: Consistent cache key factory
 * - useQuotesStream: WebSocket hook for real-time quotes
 * - Types: All request/response types
 */

export {
  createApiClient,
  type ApiClient,
  type ApiConfig,
  type ApiError,
  type RequestOptions,
  type HttpMethod,
  type PaginatedResponse,
} from "./client";

import { createApiHooks, type ApiHooks } from "./hooks";
import type { ApiClient } from "./client";
import type { QueryClient } from "@tanstack/react-query";

export {
  createApiHooks,
  queryKeys,
  BUILTIN_LISTS,
  QUALITY_WORD,
  indexStripRows,
  nearestMonthlyExpiry,
  todayIST,
  chainRequest,
  chainWarmTargets,
  CHAIN_WARM_LIMIT,
  iciciHoldings,
  iciciOpenPositions,
  iciciOrders,
  iciciAccountSection,
  chartInstrument,
  chartRequest,
  chartFailureReason,
  chartPickerSections,
  mergeOlderCandles,
  olderAhead,
  type User,
  type BrokerStatus,
  type LoginRequest,
  type LoginResponse,
  type BasketListResponse,
  type Basket,
  type BasketLeg,
  type PayoffLeg,
  type UnattributedLeg,
  type BasketWorking,
  type BasketCharges,
  type ExitLegRequest,
  type ExitLegResult,
  type CloseBasketRequest,
  type CloseBasketResult,
  type RecordExitPriceRequest,
  type RemoveLegRequest,
  type BackfillRequest,
  type BackfillResponse,
  type OpenPosition,
  type Holding,
  type AccountSectionKind,
  type IciciAccountPayload,
  type IciciSection,
  type ClosedPosition,
  type WatchlistRow,
  type WatchlistInfo,
  type WatchlistPage,
  type WatchlistAdd,
  type BuiltinListName,
  type SecuritySearch,
  type OptionChainData,
  type SpotQuote,
  type OptionRow,
  type OptionQuote,
  type QuoteQuality,
  type UnderlyingInfo,
  type UnderlyingList,
  type StrategyAnalysis,
  type StrategyAnalysisRequest,
  type StrategyAnalysisLeg,
  type MarginRequest,
  type MarginRequestLeg,
  type MarginEstimate,
  type OrderIntent,
  type OrderLine,
  type BrokerLiveOrder,
  type BrokerOrder,
  type GttOrder,
  type PlaceOrderRequest,
  type PlaceOrderLine,
  type OptionDraftLeg,
  type OptionDraftsRequest,
  type OptionDraftsResponse,
  type OrderSnapshot,
  type EquityQuote,
  type OrderDestination,
  type OrderDestinations,
  type OrderResponse,
  type MarketQuote,
  type IndexQuote,
  type IndexStrip,
  type MarketDepth,
  type DepthLevel,
  type Automation,
  type LiveTrade,
  type ScannerSignal,
  type ScannerSignalType,
  type ScannerEvent,
  type ScannerEvidence,
  type ScannerEvidenceEvent,
  type ScannerEvidenceIdentity,
  type ScannerIndicatorRow,
  type ScannerHmRow,
  type ScannerHmSignal,
  type ScannerPivot,
  type TechnicalEventsResponse,
  type FleetItem,
  type RunHealth,
  type ManagedRun,
  type ManagedRunsResponse,
  type ManagedBasketLeg,
  type StrategySetup,
  type StrategyDraftSummary,
  type DraftDetail,
  type LiveReadiness,
  type LiveStartRequest,
  type LiveStartResult,
  type Draft,
  type DraftLeg,
  type ChartData,
  type Candle,
  type HistoryResponse,
  type ClosedBasketView,
  type ClosedBasketLeg,
  type ClosedAutomatedRun,
  type ClosedRunLeg,
  type ClosedSingleTrade,
} from "./hooks";

export {
  useQuotesStream,
  useQuoteFeed,
  useQuoteSubscription,
  watchQuotes,
  pauseQuoteDispatch,
  resumeQuoteDispatch,
  recoverQuoteStream,
  quoteStreamConnected,
  quoteStreamCarries,
  type QuoteTick,
  type FeedSnapshot,
  type FeedReason,
  type UseQuotesStreamOptions,
  type UseQuotesStreamReturn,
} from "./websocket";

export { useQuoteStore, useInstrumentTick } from "./quote-store";

export {
  useLiveCandles,
  bucketStart,
  applyTick,
  foldBucket,
  streamId,
  indexStreamIds,
  symbolFromStreamId,
  tickBarInput,
  tickLabel,
  istDayStart,
  type ChartBucket,
  type LiveCandles,
} from "./live-candles";

export {
  strikeIds,
  watchBand,
  tickByInstrument,
  tickWord,
  tickBeats,
  liveSide,
  type Band,
  type LiveSide,
} from "./chain-ticks";

export {
  streamIdFor,
  optionStreamId,
  derivativeCodes,
  markPositions,
  markHoldings,
  markWatchlist,
  type RowIdentity,
  type Marked,
  type MarkedPosition,
} from "./account-quotes";

export {
  rupees,
  isLiveRun,
  isLiveMoney,
  openLiveBaskets,
  deskList,
  narrowToBook,
  basketPnl,
  sameContract,
  withBookMarks,
  withStreamMarks,
  basketStreamIds,
  canonicalLegInstrumentId,
  expiryKey,
  payoffExpiries,
  ladderUnderlying,
  buildAnalysis,
  priceProvenance,
  curves,
  valueAt,
  heldPayoff,
  payoffFigures,
  legValue,
  closedUnits,
  heldLots,
  manualPayoff,
  type AnalysisBuild,
  type HeldPayoff,
  type LegMark,
} from "./basket-desk";

export {
  watchlistTarget,
  watchlistRefusal,
  watchlistSlots,
  watchlistLabel,
  holdsInList,
  createdListCount,
  type WatchlistTarget,
} from "./watchlist-picker";

export {
  cancelDecision,
  cancelLegs,
  stoppableLegs,
  intentForOrder,
  gttCancelState,
  GTT_REFUSED_REASON,
  INTENT_WINDOW,
  type CancelDecision,
  type CancelLeg,
} from "./order-cancel";

export {
  amendTarget,
  commandIn,
  commandOutcome,
  commandTarget,
  changesOf,
  modifyProblem,
  COMMAND_WAIT_TRIES,
  SETTLED_STATES,
  type AmendTarget,
  type AmendableType,
  type BrokerCommand,
  type CommandChanges,
  type CommandIn,
  type CommandState,
  type CommandTarget,
  type ModifyDraft,
} from "./broker-command";

export {
  LAST_KNOWN,
  LAST_KNOWN_MAX_AGE_MS,
  LAST_KNOWN_PREFIX,
  chooseRows,
  lastFetchedLine,
  readLastKnown,
  writeLastKnown,
  clearLastKnown,
  type LastKnown,
  type LastKnownSurface,
  type RowSource,
  type Shown,
} from "./last-known";

export {
  QUOTE_MEMORY_CASH_MAX_AGE_MS,
  QUOTE_MEMORY_KEY,
  QUOTE_MEMORY_MAX,
  cashEntries,
  legEntries,
  paintWatchlist,
  paintable,
  readQuoteMemory,
  rememberedSide,
  rememberQuotes,
  sameIstDay,
  seenLine,
  stampMs,
  tickEntries,
  writeQuoteMemory,
  type QuoteEntry,
  type QuoteMemory,
  type Remembered,
  type RememberedQuote,
} from "./quote-memory";

export {
  filterRows,
  nextSort,
  sortRows,
  type SortColumn,
  type SortKey,
  type SortState,
} from "./table-sort";

export {
  depthBook,
  rangePosition,
  bookStamp,
  quoteProvenance,
  offersChainTab,
  type QuoteLevel,
  type OverviewQuote,
  type Rung,
  type Book,
  type Stamp,
  type Provenance,
} from "./stock-overview";

export {
  limitPlaceholder,
  typedLimit,
} from "./leg-limit";

export {
  liveNotices,
  noticeSummary,
  noticeTitle,
  unreadNotices,
  unshownNotices,
  type OrderInboxBody,
  type OrderNotice,
} from "./order-inbox";

export {
  paperCurrentPrice,
  paperDetail,
  paperEntryPrice,
  entryStamp,
  exitStamp,
  paperMoney,
  paperRows,
  paperSide,
  paperStatus,
  paperTotals,
  paperWarnings,
  priceNote,
  type PaperLeg,
  type PaperTrade,
  type PaperTradesBody,
  type PaperTotals,
} from "./paper-trades";

export {
  brokerConnections,
  connectionState,
  connectionWord,
  connectionAdvice,
  connectionTone,
  isConnected,
  brokerSummary,
  providerName,
  shortProviderName,
  clockWord,
  agoWord,
  NO_BROKER_WORD,
  type BrokerConnection,
  type ConnectionState,
  type ProviderTimestamps,
} from "./broker-connection";

export {
  readMfaStatus,
  securityLines,
  SIGN_OUT_ALL_TITLE,
  SIGN_OUT_ALL_WARNING,
  type MfaStatus,
  type SecurityLine,
} from "./security";

export {
  STATES,
  STATE_NAME,
  STATE_CODE,
  STATE_HELP,
  STATE_SHORT,
  STATE_ORDER,
  TIERS,
  TIER_NAME,
  TIER_LIMITS,
  PERIODS,
  tierOf,
  figureTone,
  isSector,
  windowOf,
  sectorBoard,
  stocksOf,
  buildupSplit,
  buildupLine,
  buildupCell,
  unscoredReason,
  smfiWord,
  signedPct,
  timesWord,
  priceWord,
  moneyWord,
  countWord,
  sessionDayWord,
  regimeLine,
  windowSpan,
  expiryCaution,
  sectorFigures,
  sectorCoverage,
  sectorStateWord,
  STOCK_COLUMNS,
  stockCell,
  sectorRotationReason,
  type State,
  type Tier,
  type PeriodKey,
  type CellTone,
  type BuildupCell,
  type StockCell,
  type SectorStock,
  type SectorCounts,
  type SectorParts,
  type Sector,
  type UnreadableSector,
  type SilentSector,
  type SectorRegime,
  type OpenWindow,
  type ClosedWindow,
  type WindowView,
  type SectorRotationBody,
} from "./sector-rotation";

// Create default client and hooks for convenience
let api: ApiHooks | null = null;

export function getApi(): ApiHooks {
  if (!api) {
    throw new Error("API not initialized. Call initializeApi() first.");
  }
  return api;
}

/** Register an already-configured client (tokens, base URL) as the shared hook source.
 *  `queryClient` must be the instance the app gives `QueryClientProvider`: these hooks clear and
 *  invalidate the cache a mutation disturbs from outside React, so a second client of their own would
 *  leave every refresh after a send landing where no screen reads. */
export function configureApi(client: ApiClient, queryClient: QueryClient): ApiHooks {
  api = createApiHooks(client, queryClient);
  return api;
}

export function initializeApi(queryClient: QueryClient, baseUrl?: string, wsUrl?: string): ApiHooks {
  // A client registered with configureApi() already carries token storage; never replace it.
  if (api) return api;

  const { createApiClient } = require("./client");
  const { Constants, deriveWsUrl } = require("../constants");
  
  const client = createApiClient({
    baseUrl: baseUrl || Constants.API.BASE_URL,
    wsUrl: wsUrl || deriveWsUrl(baseUrl || Constants.API.BASE_URL),
    getToken: async () => null,
    setToken: async () => {},
    clearToken: async () => {},
  });
  
  api = createApiHooks(client, queryClient);
  return api;
}