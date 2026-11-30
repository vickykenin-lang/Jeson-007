/**
 * Intraday only, and the Founder's daily target (the Founder, 30 Nov 2026).
 *
 * Square-off: like a broker's MIS auto square-off, the runtime (not the agent)
 * closes every open position at market a fixed time before the close, with the
 * usual slippage and fee. A position left over from an earlier day (the process
 * was down at square-off time) is closed at the next open. It runs whatever
 * Dyson's control mode is: closing risk is always allowed.
 *
 * Target: the average, over every weekday of the target period so far, of the
 * day's P&L after fees as a % of that day's starting equity. Rent and child
 * funding are transfers, not trading results, and are left out (as in "Today
 * P&L"). Past days are read only from the sealed ledger, so anyone who can read
 * the ledger can recompute them. The target changes no limit.
 */

import type BetterSqlite3 from "better-sqlite3";
import { applyFill, getPosition, getSnapshot, recordQuote } from "./ledger.js";
import {
  getPriceProvider,
  intradayPhase,
  isWeekdayDate,
  marketDate,
  minutesToClose,
  sessionHasOpened,
  type PriceProvider,
} from "./market-data.js";
import type { Fill, TradingConfig } from "./types.js";

type DB = BetterSqlite3.Database;

/** In the session's last minutes a failed quote no longer delays the square-off: the last mark is used. */
export const LAST_RESORT_MINUTES = 2;

export interface SquareOffResult {
  fills: Fill[];
  errors: string[];
}

function lastFillDay(db: DB, cfg: TradingConfig, symbol: string): string | null {
  const row = db.prepare("SELECT MAX(time) AS t FROM paper_fills WHERE symbol = ?").get(symbol) as { t: string | null };
  return row?.t ? marketDate(cfg.market, new Date(row.t)) : null;
}

/**
 * Close what intraday-only rules say must not stay open: everything once the
 * square-off time is reached, and at any time in the session a position last
 * traded on an earlier day. Nothing happens while the market is closed.
 */
export async function enforceIntradaySquareOff(
  db: DB,
  cfg: TradingConfig,
  now: Date = new Date(),
  provider: PriceProvider = getPriceProvider(),
): Promise<SquareOffResult> {
  const out: SquareOffResult = { fills: [], errors: [] };
  if (!cfg.intradayOnly) return out;
  const phase = intradayPhase(cfg.market, cfg.lastEntryMinutesBeforeClose, cfg.squareOffMinutesBeforeClose, now);
  if (phase === "closed" || !hasTable(db, "paper_positions")) return out;

  const snap = getSnapshot(db, cfg, now);
  if (snap.tampered || snap.positions.length === 0) return out;
  const today = marketDate(cfg.market, now);
  const due =
    phase === "square_off" ? snap.positions : snap.positions.filter((p) => lastFillDay(db, cfg, p.symbol) !== today);

  for (const p of due) {
    let price: number;
    try {
      const quote = await provider.getQuote(p.symbol, cfg.market);
      recordQuote(db, quote);
      price = quote.price;
    } catch (err: any) {
      if (minutesToClose(cfg.market, now) > LAST_RESORT_MINUTES) {
        out.errors.push(`${p.symbol}: ${err?.message ?? String(err)} (square-off tried again shortly)`);
        continue;
      }
      price = p.lastPrice;
    }
    // The position may have changed while the quote was fetched (the agent, or another check).
    const current = getPosition(db, p.symbol);
    if (!current) continue;
    out.fills.push(
      applyFill(db, cfg, {
        symbol: current.symbol,
        side: current.quantity > 0 ? "sell" : "buy",
        quantity: Math.abs(current.quantity),
        refPrice: price,
        reason: "square_off",
        time: now.toISOString(),
      }),
    );
  }
  return out;
}

// ─── The Founder's target ───────────────────────────────────────

export interface TargetProgress {
  dailyTargetPct: number;
  from: string;
  until: string;
  status: "not_started" | "running" | "ended";
  /** Weekdays counted so far (today only once the session has opened). */
  days: number;
  /** Mean of the counted days' results, %. */
  averagePct: number;
  /** Today's result so far, % (null when today is not counted). */
  todayPct: number | null;
  /** Weekdays still to come, up to the last day. */
  daysLeft: number;
}

function nextDay(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function weekdaysBetween(from: string, until: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= until && out.length < 400; d = nextDay(d)) if (isWeekdayDate(d)) out.push(d);
  return out;
}

function hasTable(db: DB, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** Today's account figures the target needs (from a snapshot, or the dashboard's read-only view). */
export interface TargetAccount {
  startingCapital: number;
  dayStartEquity: number | null;
  dayPnl: number;
}

/** Reads only (plain SELECTs), so the read-only dashboard can call it too. */
export function targetProgress(
  db: DB,
  cfg: TradingConfig,
  account: TargetAccount,
  now: Date = new Date(),
): TargetProgress | null {
  if (!(cfg.dailyTargetPct > 0)) return null;
  const { targetFrom: from, targetUntil: until } = cfg;
  const today = marketDate(cfg.market, now);
  const status = today < from ? "not_started" : today > until ? "ended" : "running";

  const lastCounted = today < until ? today : until;
  const counted =
    status === "not_started"
      ? []
      : weekdaysBetween(from, lastCounted).filter((d) => d !== today || sessionHasOpened(cfg.market, now));
  // Weekdays still to come: from today (or the first day) to the last, not yet counted.
  const daysLeft = weekdaysBetween(today < from ? from : today, until).filter((d) => !counted.includes(d)).length;

  // Each day's booked P&L after fees, by market date.
  const pnlByDay = new Map<string, number>();
  const fills = (hasTable(db, "paper_fills") ? db.prepare("SELECT time, realized_pnl, fee FROM paper_fills").all() : []) as {
    time: string;
    realized_pnl: number;
    fee: number;
  }[];
  for (const f of fills) {
    const day = marketDate(cfg.market, new Date(f.time));
    pnlByDay.set(day, (pnlByDay.get(day) ?? 0) + f.realized_pnl - f.fee);
  }
  const charges = hasTable(db, "paper_charges")
    ? (db.prepare("SELECT day, amount FROM paper_charges").all() as { day: string; amount: number }[])
    : [];

  const results: number[] = [];
  let todayPct: number | null = null;
  for (const day of counted) {
    if (day === today) {
      // Today, open positions included: the same number as "Today P&L".
      const start = account.dayStartEquity ?? 0;
      todayPct = start > 0 ? (account.dayPnl / start) * 100 : 0;
      results.push(todayPct);
      continue;
    }
    // A past day started flat (intraday only): its start equity is the capital, plus every
    // earlier day's booked P&L, minus every charge up to and including that day.
    let base = account.startingCapital;
    for (const [d, pnl] of pnlByDay) if (d < day) base += pnl;
    for (const c of charges) if (c.day <= day) base -= c.amount;
    results.push(base > 0 ? ((pnlByDay.get(day) ?? 0) / base) * 100 : 0);
  }

  const averagePct = results.length > 0 ? results.reduce((a, b) => a + b, 0) / results.length : 0;
  return { dailyTargetPct: cfg.dailyTargetPct, from, until, status, days: results.length, averagePct, todayPct, daysLeft };
}

/** One line for the agent and the logs. */
export function formatTargetProgress(t: TargetProgress): string {
  if (t.status === "not_started") {
    return `Founder's target: average ${t.dailyTargetPct}% profit per trading day, ${t.from} to ${t.until} (starts ${t.from}).`;
  }
  const today = t.todayPct === null ? "" : `; today ${t.todayPct.toFixed(2)}%`;
  const left = t.status === "ended" ? "target period over" : `${t.daysLeft} trading day(s) left`;
  return (
    `Founder's target: average ${t.dailyTargetPct}% per trading day (${t.from} to ${t.until}). ` +
    `So far: ${t.averagePct.toFixed(2)}% average over ${t.days} day(s)${today}; ${left}.`
  );
}
