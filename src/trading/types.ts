/**
 * Paper Trading Types & Defaults
 *
 * Trading mode turns the automaton into a paper (simulated) stock trader.
 * Its survival tier is derived from paper equity instead of Conway credits:
 * profitable trading keeps it alive, losses push it toward "dead".
 */

export type TradingMarket = "NSE" | "US";

export interface TradingConfig {
  /** Master switch. When false/absent the automaton behaves as upstream. */
  enabled: boolean;
  /** Which market to trade. Decides symbol format, hours and timezone. */
  market: TradingMarket;
  /** Account currency label (display only). */
  currency: string;
  /** Paper capital the account starts with. */
  startingCapital: number;

  // ── Leverage & margin ──
  /** Max gross exposure / equity after any risk-increasing order. */
  maxLeverage: number;
  /**
   * Margin call: when equity falls below this % of gross exposure,
   * every position is force-closed at market (like a real broker).
   */
  maintenanceMarginPct: number;
  /** Allow selling more than held (short positions). */
  allowShort: boolean;

  // ── Risk limits ──
  /** Max notional in one symbol, as % of buying power (equity × maxLeverage). */
  maxSinglePositionPct: number;
  /** Max number of distinct open positions. */
  maxOpenPositions: number;
  /** Block new risk once equity is this % below the day's starting equity. */
  dailyLossLimitPct: number;
  /** Max orders in any rolling 60 minutes. */
  maxOrdersPerHour: number;
  /** Reject orders outside regular market hours. */
  enforceMarketHours: boolean;
  /** Quote used by the pre-trade policy check must be newer than this. */
  quoteMaxAgeSeconds: number;

  // ── Execution realism ──
  /** Fees per side, in basis points of notional. */
  feeBps: number;
  /** Adverse slippage applied to every fill, in basis points. */
  slippageBps: number;

  // ── Idle pacing (each wake costs a real LLM call) ──
  /** Sleep after an idle turn while the market is open. */
  idleSleepOpenSeconds: number;
  /** Sleep after an idle turn while the market is closed. */
  idleSleepClosedSeconds: number;

  // ── Research sandboxes (real Conway credits) ──
  /** Max create_sandbox calls in any rolling 24 hours. */
  sandboxMaxPerDay: number;
  sandboxMaxVcpu: number;
  sandboxMaxMemoryMb: number;
  sandboxMaxDiskGb: number;

  // ── Living cost ──
  /**
   * Rent charged from cash once per calendar day, as % of starting capital.
   * Without it a free LLM makes idling cost nothing; with it, doing nothing
   * slowly kills the automaton, as compute costs do upstream. 0 = off.
   */
  dailyRentPct: number;

  // ── Replication (local child traders on the same machine) ──
  /** Max child traders alive at once. 0 = this automaton may not spawn (children get 0). */
  maxChildren: number;
  /** Smallest capital a child may get, as % of this automaton's starting capital. */
  minChildCapitalPct: number;
  /** Largest capital a child may get, as % of current equity. */
  maxChildCapitalPct: number;

  // ── Intraday only (the Founder, 30 Nov 2026) ──
  /** Every position is closed the same day; nothing is held overnight. */
  intradayOnly: boolean;
  /** No new risk this many minutes before the close (NSE 30 → 15:00). */
  lastEntryMinutesBeforeClose: number;
  /** The runtime squares off every position this many minutes before the close (NSE 20 → 15:10). */
  squareOffMinutesBeforeClose: number;

  // ── The Founder's target (shown to the agent and on the dashboard; changes no limit) ──
  /** Average profit per trading day to aim for, % of that day's starting equity. 0 = no target. */
  dailyTargetPct: number;
  /** First and last day of the target (YYYY-MM-DD, market calendar). */
  targetFrom: string;
  targetUntil: string;

  // ── Survival tiers (equity as % of starting capital) ──
  tierThresholdsPct: {
    /** At or above this → normal (at or above 100% → high). */
    normal: number;
    /** At or above this → low_compute. */
    lowCompute: number;
    /** Above this → critical. At or below → dead (account blown). */
    critical: number;
  };
}

export const DEFAULT_TRADING_CONFIG: TradingConfig = {
  enabled: false,
  market: "NSE",
  currency: "INR",
  startingCapital: 100_000,

  maxLeverage: 5,
  maintenanceMarginPct: 10,
  allowShort: true,

  maxSinglePositionPct: 50,
  maxOpenPositions: 10,
  dailyLossLimitPct: 15,
  maxOrdersPerHour: 60,
  enforceMarketHours: true,
  quoteMaxAgeSeconds: 300,

  feeBps: 5,
  slippageBps: 5,

  idleSleepOpenSeconds: 300,
  idleSleepClosedSeconds: 1800,

  sandboxMaxPerDay: 2,
  sandboxMaxVcpu: 2,
  sandboxMaxMemoryMb: 2048,
  sandboxMaxDiskGb: 20,

  dailyRentPct: 0.1,

  maxChildren: 2,
  minChildCapitalPct: 10,
  maxChildCapitalPct: 30,

  intradayOnly: true,
  lastEntryMinutesBeforeClose: 30,
  squareOffMinutesBeforeClose: 20,

  dailyTargetPct: 10,
  targetFrom: "2026-12-01",
  targetUntil: "2026-12-31",

  tierThresholdsPct: {
    normal: 60,
    lowCompute: 30,
    critical: 10,
  },
};

/** Merge a partial (user) trading config over the defaults. */
export function resolveTradingConfig(
  raw: Partial<TradingConfig> | undefined,
): TradingConfig {
  const merged: TradingConfig = {
    ...DEFAULT_TRADING_CONFIG,
    ...(raw ?? {}),
    tierThresholdsPct: {
      ...DEFAULT_TRADING_CONFIG.tierThresholdsPct,
      ...(raw?.tierThresholdsPct ?? {}),
    },
  };
  if (raw?.market === "US" && raw.currency === undefined) {
    merged.currency = "USD";
  }
  // Positive-number sanity: fall back to defaults on bad values.
  const numericKeys: (keyof TradingConfig)[] = [
    "startingCapital", "maxLeverage", "maintenanceMarginPct",
    "maxSinglePositionPct", "maxOpenPositions", "dailyLossLimitPct",
    "maxOrdersPerHour", "quoteMaxAgeSeconds", "feeBps", "slippageBps",
    "sandboxMaxPerDay", "sandboxMaxVcpu", "sandboxMaxMemoryMb", "sandboxMaxDiskGb",
    "idleSleepOpenSeconds", "idleSleepClosedSeconds",
    "dailyRentPct", "maxChildren", "minChildCapitalPct", "maxChildCapitalPct",
    "lastEntryMinutesBeforeClose", "squareOffMinutesBeforeClose", "dailyTargetPct",
  ];
  for (const key of numericKeys) {
    const v = merged[key] as unknown;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      (merged as any)[key] = DEFAULT_TRADING_CONFIG[key];
    }
  }
  if (merged.maxLeverage < 1) merged.maxLeverage = 1;
  if (typeof merged.intradayOnly !== "boolean") merged.intradayOnly = DEFAULT_TRADING_CONFIG.intradayOnly;
  // New risk must stop no later than the square-off.
  if (merged.lastEntryMinutesBeforeClose < merged.squareOffMinutesBeforeClose) {
    merged.lastEntryMinutesBeforeClose = merged.squareOffMinutesBeforeClose;
  }
  const isDay = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDay(merged.targetFrom) || !isDay(merged.targetUntil) || merged.targetFrom > merged.targetUntil) {
    merged.dailyTargetPct = 0;
  }
  return merged;
}

export type OrderSide = "buy" | "sell";

export interface Quote {
  symbol: string;
  price: number;
  /** ISO time of the price (exchange time). */
  asOf: string;
  currency?: string;
}

export interface Candle {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface Position {
  symbol: string;
  /** Signed: positive = long, negative = short. */
  quantity: number;
  avgPrice: number;
  lastPrice: number;
  lastPriceAt: string;
}

export interface AccountSnapshot {
  cash: number;
  positions: Position[];
  marketValue: number;
  equity: number;
  grossExposure: number;
  leverage: number;
  startingCapital: number;
  dayStartEquity: number;
  dayPnl: number;
  realizedPnl: number;
  /** Ledger seal broken: edited outside the runtime. The account is dead. */
  tampered: boolean;
  /** Total daily rent charged so far. */
  rentPaid?: number;
  /** Total capital given to child traders. */
  childFunding?: number;
}

export type ChargeKind = "rent" | "child_funding";

export interface Fill {
  id: string;
  time: string;
  symbol: string;
  side: OrderSide;
  quantity: number;
  price: number;
  fee: number;
  realizedPnl: number;
  /** agent: its own order · margin_call: broker-style liquidation · square_off: intraday close by the runtime */
  reason: "agent" | "margin_call" | "square_off";
}
