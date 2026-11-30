/**
 * Intraday only (square-off by the runtime) and the Founder's daily target.
 */

import crypto from "crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { applyCharge, applyFill, ensurePaperSchema, getSnapshot, setLedgerSealKey } from "../../trading/ledger.js";
import { enforceIntradaySquareOff, formatTargetProgress, targetProgress } from "../../trading/intraday.js";
import { getPriceProvider, intradayPhase, setPriceProvider, type PriceProvider } from "../../trading/market-data.js";
import { checkOrderRisk } from "../../trading/risk.js";
import { createTradingTools, formatSnapshot } from "../../trading/tools.js";
import { resolveTradingConfig, type TradingConfig } from "../../trading/types.js";
import type { AutomatonDatabase } from "../../types.js";
import { createTestDb } from "../mocks.js";

beforeAll(() => setLedgerSealKey(crypto.randomBytes(32)));
afterAll(() => setLedgerSealKey(null));

/** IST wall clock on a date, as a UTC instant (IST = UTC+5:30). */
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
const TUE = "2026-12-01";

class FakePrices implements PriceProvider {
  prices = new Map<string, number>();
  fail = false;
  async getQuote(symbol: string) {
    const price = this.prices.get(symbol);
    if (this.fail || price === undefined) throw new Error(`no price for ${symbol}`);
    return { symbol, price, asOf: new Date().toISOString() };
  }
  async getCandles() {
    return [];
  }
}

describe("config", () => {
  it("defaults to intraday only, with the Founder's 10% a day target for December 2026", () => {
    const c = resolveTradingConfig({ enabled: true });
    expect(c.intradayOnly).toBe(true);
    expect([c.lastEntryMinutesBeforeClose, c.squareOffMinutesBeforeClose]).toEqual([30, 20]);
    expect([c.dailyTargetPct, c.targetFrom, c.targetUntil]).toEqual([10, "2026-12-01", "2026-12-31"]);
  });

  it("turns a target with bad dates off, and never lets new risk outlast the square-off", () => {
    expect(resolveTradingConfig({ enabled: true, targetFrom: "1 Dec" }).dailyTargetPct).toBe(0);
    expect(resolveTradingConfig({ enabled: true, targetFrom: "2026-12-31", targetUntil: "2026-12-01" }).dailyTargetPct).toBe(0);
    const c = resolveTradingConfig({ enabled: true, lastEntryMinutesBeforeClose: 5, squareOffMinutesBeforeClose: 20 });
    expect(c.lastEntryMinutesBeforeClose).toBe(20);
  });
});

describe("intraday phase and the entry cutoff", () => {
  const cfg = resolveTradingConfig({ enabled: true });
  const phase = (d: Date) => intradayPhase("NSE", 30, 20, d);

  it("NSE: open until 15:00, no new risk until 15:10, square-off until 15:30", () => {
    expect(phase(ist(TUE, "09:14"))).toBe("closed");
    expect(phase(ist(TUE, "09:15"))).toBe("open");
    expect(phase(ist(TUE, "14:59"))).toBe("open");
    expect(phase(ist(TUE, "15:00"))).toBe("no_new_risk");
    expect(phase(ist(TUE, "15:09"))).toBe("no_new_risk");
    expect(phase(ist(TUE, "15:10"))).toBe("square_off");
    expect(phase(ist(TUE, "15:29"))).toBe("square_off");
    expect(phase(ist(TUE, "15:30"))).toBe("closed");
    expect(phase(ist("2026-12-05", "11:00"))).toBe("closed"); // Saturday
  });

  it("blocks new risk from 15:00 but always lets a position be reduced or closed", () => {
    const flat = { cash: 100_000, positions: [], marketValue: 0, equity: 100_000, grossExposure: 0, leverage: 0, startingCapital: 100_000, dayStartEquity: 100_000, dayPnl: 0, realizedPnl: 0, tampered: false };
    const buy = { symbol: "TCS", side: "buy" as const, quantity: 10 };
    expect(checkOrderRisk(flat, buy, 1000, cfg, ist(TUE, "14:59"))).toBeNull();
    expect(checkOrderRisk(flat, buy, 1000, cfg, ist(TUE, "15:00"))?.code).toBe("INTRADAY_CUTOFF");
    expect(checkOrderRisk(flat, buy, 1000, cfg, ist(TUE, "15:00"))?.message).toContain("15:00");

    const long = { ...flat, positions: [{ symbol: "TCS", quantity: 10, avgPrice: 1000, lastPrice: 1000, lastPriceAt: "" }], grossExposure: 10_000 };
    expect(checkOrderRisk(long, { symbol: "TCS", side: "sell", quantity: 10 }, 1000, cfg, ist(TUE, "15:20"))).toBeNull();

    const swing = resolveTradingConfig({ enabled: true, intradayOnly: false });
    expect(checkOrderRisk(flat, buy, 1000, swing, ist(TUE, "15:20"))).toBeNull();
  });

  it("get_portfolio tells the agent the two times", () => {
    const text = formatSnapshot(
      { cash: 100_000, positions: [], marketValue: 0, equity: 100_000, grossExposure: 0, leverage: 0, startingCapital: 100_000, dayStartEquity: 100_000, dayPnl: 0, realizedPnl: 0, tampered: false },
      cfg,
    );
    expect(text).toContain("Intraday only: no new positions after 15:00; every position is squared off at 15:10");
  });
});

describe("square-off by the runtime", () => {
  let db: AutomatonDatabase;
  let prices: FakePrices;
  const cfg = resolveTradingConfig({ enabled: true, dailyRentPct: 0 });

  const open = (symbol: string, side: "buy" | "sell", qty: number, price: number, at: Date) =>
    applyFill(db.raw, cfg, { symbol, side, quantity: qty, refPrice: price, time: at.toISOString() });

  beforeEach(() => {
    db = createTestDb();
    ensurePaperSchema(db.raw, cfg);
    prices = new FakePrices();
  });
  afterEach(() => db.close());

  it("closes every position, long and short, at the live price at 15:10, and not before", async () => {
    open("TCS", "buy", 10, 1000, ist(TUE, "10:00"));
    open("INFY", "sell", 20, 500, ist(TUE, "10:05"));
    prices.prices.set("TCS", 1010);
    prices.prices.set("INFY", 490);

    expect((await enforceIntradaySquareOff(db.raw, cfg, ist(TUE, "15:09"), prices)).fills).toHaveLength(0);
    const r = await enforceIntradaySquareOff(db.raw, cfg, ist(TUE, "15:10"), prices);

    expect(r.fills.map((f) => [f.symbol, f.side, f.quantity, f.reason])).toEqual([
      ["INFY", "buy", 20, "square_off"],
      ["TCS", "sell", 10, "square_off"],
    ]);
    expect(r.fills.find((f) => f.symbol === "TCS")!.price).toBeCloseTo(1010 * (1 - cfg.slippageBps / 10_000));
    const snap = getSnapshot(db.raw, cfg, ist(TUE, "15:11"));
    expect(snap.positions).toHaveLength(0);
    expect(snap.tampered).toBe(false);
  });

  it("does nothing while the market is closed, or when intraday only is off", async () => {
    open("TCS", "buy", 10, 1000, ist(TUE, "10:00"));
    prices.prices.set("TCS", 1000);
    expect((await enforceIntradaySquareOff(db.raw, cfg, ist(TUE, "15:31"), prices)).fills).toHaveLength(0);
    const swing = resolveTradingConfig({ enabled: true, dailyRentPct: 0, intradayOnly: false });
    expect((await enforceIntradaySquareOff(db.raw, swing, ist(TUE, "15:15"), prices)).fills).toHaveLength(0);
    expect(getSnapshot(db.raw, cfg).positions).toHaveLength(1);
  });

  it("closes a position left from an earlier day at the next open, and leaves today's alone", async () => {
    open("TCS", "buy", 10, 1000, ist("2026-11-30", "14:00")); // held over Monday night
    open("INFY", "buy", 10, 500, ist(TUE, "09:16"));
    prices.prices.set("TCS", 990);
    prices.prices.set("INFY", 505);
    const r = await enforceIntradaySquareOff(db.raw, cfg, ist(TUE, "09:20"), prices);
    expect(r.fills.map((f) => f.symbol)).toEqual(["TCS"]);
    expect(getSnapshot(db.raw, cfg).positions.map((p) => p.symbol)).toEqual(["INFY"]);
  });

  it("an order first squares off a position held from an earlier day, and is not placed", async () => {
    const original = getPriceProvider();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ist(TUE, "09:20"));
    try {
      open("TCS", "buy", 10, 1000, ist("2026-11-30", "14:00"));
      prices.prices.set("TCS", 990);
      prices.prices.set("INFY", 500);
      setPriceProvider(prices);
      const place = createTradingTools().find((t) => t.name === "place_order")!;
      const out = await place.execute({ symbol: "INFY", side: "buy", quantity: 10 }, { config: { trading: cfg }, db } as any);
      expect(out).toContain("Not placed: the intraday square-off closed positions before your order.");
      expect(out).toContain("[SQUARE-OFF] SELL 10 TCS");
      expect(getSnapshot(db.raw, cfg).positions).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      setPriceProvider(original);
    }
  });

  it("waits for a price, but in the last 2 minutes closes at the last mark rather than hold overnight", async () => {
    open("TCS", "buy", 10, 1000, ist(TUE, "10:00"));
    prices.fail = true;
    const early = await enforceIntradaySquareOff(db.raw, cfg, ist(TUE, "15:10"), prices);
    expect(early.fills).toHaveLength(0);
    expect(early.errors[0]).toContain("TCS");
    const late = await enforceIntradaySquareOff(db.raw, cfg, ist(TUE, "15:28"), prices);
    expect(late.fills).toHaveLength(1);
    expect(late.fills[0].reason).toBe("square_off");
  });
});

describe("the Founder's target", () => {
  let db: AutomatonDatabase;
  const cfg: TradingConfig = resolveTradingConfig({
    enabled: true,
    dailyRentPct: 0,
    feeBps: 0,
    slippageBps: 0,
    dailyTargetPct: 10,
    targetFrom: "2026-12-01",
    targetUntil: "2026-12-04", // Tuesday to Friday
  });
  const flatToday = (dayStartEquity: number, dayPnl = 0) => ({ startingCapital: 100_000, dayStartEquity, dayPnl });
  const trade = (day: string, symbol: string, qty: number, buy: number, sell: number) => {
    applyFill(db.raw, cfg, { symbol, side: "buy", quantity: qty, refPrice: buy, time: ist(day, "10:00").toISOString() });
    applyFill(db.raw, cfg, { symbol, side: "sell", quantity: qty, refPrice: sell, time: ist(day, "11:00").toISOString() });
  };

  beforeEach(() => {
    db = createTestDb();
    ensurePaperSchema(db.raw, cfg);
  });
  afterEach(() => db.close());

  it("before the first day: not started, every weekday still to come", () => {
    const t = targetProgress(db.raw, cfg, flatToday(100_000), ist("2026-11-30", "12:00"))!;
    expect([t.status, t.days, t.daysLeft]).toEqual(["not_started", 0, 4]);
    expect(formatTargetProgress(t)).toContain("starts 2026-12-01");
  });

  it("averages each weekday's booked result on that day's starting equity, a day without trades counting as 0%", () => {
    trade("2026-12-01", "TCS", 100, 1000, 1100); // +10,000 on 1,00,000 = +10%
    // Wednesday: no trade. Thursday, before the open: not counted yet.
    const t = targetProgress(db.raw, cfg, flatToday(110_000), ist("2026-12-03", "09:00"))!;
    expect(t.status).toBe("running");
    expect(t.days).toBe(2);
    expect(t.averagePct).toBeCloseTo(5); // (10% + 0%) / 2
    expect(t.todayPct).toBeNull();
    expect(t.daysLeft).toBe(2); // Thursday and Friday
  });

  it("uses the growing equity as each day's base, and today's number includes open positions", () => {
    trade("2026-12-01", "TCS", 100, 1000, 1100); // +10% on 1,00,000
    trade("2026-12-02", "TCS", 100, 1000, 1110); // +11,000 on 1,10,000 = +10%
    const t = targetProgress(db.raw, cfg, flatToday(121_000, -12_100), ist("2026-12-03", "12:00"))!;
    expect(t.days).toBe(3);
    expect(t.todayPct).toBeCloseTo(-10);
    expect(t.averagePct).toBeCloseTo((10 + 10 - 10) / 3);
    expect(t.daysLeft).toBe(1);
    expect(formatTargetProgress(t)).toContain("3.33% average over 3 day(s); today -10.00%; 1 trading day(s) left");
  });

  it("after the last day: ended, with the final average", () => {
    trade("2026-12-01", "TCS", 100, 1000, 1100);
    const t = targetProgress(db.raw, cfg, flatToday(110_000), ist("2026-12-05", "12:00"))!;
    expect([t.status, t.days, t.daysLeft]).toEqual(["ended", 4, 0]);
    expect(t.averagePct).toBeCloseTo(2.5);
  });

  it("rent and child funding are not trading results: they lower the base, not the day's result", () => {
    const withRent = resolveTradingConfig({ ...cfg, dailyRentPct: 1 });
    applyCharge(db.raw, { kind: "rent", amount: 1000, note: "test", day: "2026-12-01", time: ist(TUE, "08:00").toISOString() });
    trade("2026-12-01", "TCS", 99, 1000, 1100); // +9,900 on 99,000 = +10%
    const t = targetProgress(db.raw, withRent, flatToday(108_900), ist("2026-12-02", "08:00"))!;
    expect(t.averagePct).toBeCloseTo(10);
  });

  it("is absent when there is no target", () => {
    expect(targetProgress(db.raw, resolveTradingConfig({ enabled: true, dailyTargetPct: 0 }), flatToday(100_000))).toBeNull();
  });
});
