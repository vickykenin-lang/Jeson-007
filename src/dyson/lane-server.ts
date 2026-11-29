#!/usr/bin/env node
/**
 * R15 lane server: Dyson's only way into Jeson-007 (docs/receptors/R15_DESIGN.md in
 * vickykenin-lang/dyson-ccode; Dyson's side is integration/src/dyson_integration/r15.py there).
 *
 *   node dist/dyson/lane-server.js [--port 4748] [--host 127.0.0.1]
 *   keys: R15_LANE_KEY and R15_VERIFIER_KEY in the environment (systemd EnvironmentFile)
 *
 * Three routes, nothing else:
 *   GET  /lanes/health   R15's status (lane key)              -> Dyson's E watches it
 *   POST /lanes/control  Dyson's control state (lane key)     -> writes the kill-switch file
 *   GET  /ledger/fills   the whole paper ledger (verifier key) -> Dyson's F checks it
 *
 * Every request carries X-R15-Timestamp and X-R15-Signature = HMAC-SHA256(key,
 * "<timestamp>\n<METHOD>\n<path with query>\n" + body), the same rule as R14. A request is
 * refused when the timestamp is more than 300 s from this machine's clock, when the signature is
 * wrong, or when a key is used outside its own paths (the lane key cannot read the ledger as F,
 * F's key cannot stop R15). The database is opened read-only; the only thing this server writes
 * is the control file. It cannot trade, change a strategy or touch any other file.
 */

import crypto from "crypto";
import http from "http";
import { pathToFileURL } from "url";
import Database from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import { loadConfig, resolvePath } from "../config.js";
import { buildDashboardState } from "../dashboard/state.js";
import { marketDate } from "../trading/market-data.js";
import { freeMemoryMb, listChildRows } from "../trading/children.js";
import { resolveTradingConfig, type TradingConfig } from "../trading/types.js";
import { controlFilePath, readControl, writeControl, type ControlMode } from "./control.js";

type DB = BetterSqlite3.Database;

export const RECEPTOR_ID = "R15";
export const MAX_CLOCK_SKEW_S = 300;
const MAX_BODY_BYTES = 16 * 1024;
const MIN_KEY_LENGTH = 32;

export interface LaneServerOptions {
  port: number;
  host: string;
  laneKey: string;
  verifierKey: string;
  dbPath?: string;
  controlFile?: string;
  now?: () => number; // ms; tests pin the clock
  trading?: TradingConfig; // tests; otherwise read from automaton.json
}

export function sign(secret: string, stamp: string, method: string, target: string, body: Buffer): string {
  return crypto
    .createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${stamp}\n${method}\n${target}\n`), body]))
    .digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** The key a path needs, or null for a path this server does not serve. */
function keyFor(pathname: string, opts: LaneServerOptions): string | null {
  if (pathname.startsWith("/lanes/")) return opts.laneKey;
  if (pathname.startsWith("/ledger/")) return opts.verifierKey;
  return null;
}

export function authorized(
  opts: LaneServerOptions,
  method: string,
  target: string,
  headers: http.IncomingHttpHeaders,
  body: Buffer,
): boolean {
  const pathname = target.split("?")[0];
  const key = keyFor(pathname, opts);
  if (!key) return false;
  const stamp = String(headers["x-r15-timestamp"] ?? "");
  const given = String(headers["x-r15-signature"] ?? "");
  const seconds = Number(stamp);
  if (!stamp || !Number.isFinite(seconds)) return false;
  const nowS = (opts.now ? opts.now() : Date.now()) / 1000;
  if (Math.abs(nowS - seconds) > MAX_CLOCK_SKEW_S) return false;
  return safeEqual(given, sign(key, stamp, method, target, body));
}

// ─── What R15 reports ────────────────────────────────────────────

const num = (n: unknown): string => {
  const v = Number(n);
  return Number.isFinite(v) ? String(v) : "0";
};

function hasTable(db: DB, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function recentFailures(db: DB, now: Date): number {
  try {
    const row = db.prepare("SELECT value FROM kv WHERE key = 'turn_failures'").get() as { value: string } | undefined;
    const list = JSON.parse(row?.value ?? "[]");
    if (!Array.isArray(list)) return 0;
    const cutoff = now.getTime() - 3_600_000;
    return list.filter((t) => typeof t === "string" && new Date(t).getTime() >= cutoff).length;
  } catch {
    return 0;
  }
}

/** GET /lanes/health: matches R15Status in Dyson's r15.py. */
export function buildR15Status(
  db: DB,
  cfg: TradingConfig,
  opts: { name: string; model: string; controlFile?: string; now?: Date },
): Record<string, unknown> {
  const now = opts.now ?? new Date();
  const state = buildDashboardState(db, { name: opts.name, model: opts.model, trading: cfg, now });
  const a = state.account;
  if (!a) throw new Error("no paper account yet");
  const today = marketDate(cfg.market, now);
  const rentToday = hasTable(db, "paper_charges")
    ? ((db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM paper_charges WHERE kind = 'rent' AND day = ?").get(today) as { t: number }).t ?? 0)
    : 0;
  const lossFloor = a.dayStartEquity == null ? null : a.dayStartEquity * (1 - cfg.dailyLossLimitPct / 100);
  const genesis = new Map(listChildRows(db).map((r) => [r.name, r.genesis]));
  return {
    receptor: RECEPTOR_ID,
    reported_at: now.toISOString(),
    agent_state: state.agent.state,
    control_mode: readControl(opts.controlFile).mode,
    tier: a.tier,
    currency: cfg.currency,
    starting_capital: num(a.startingCapital),
    equity: num(a.equity),
    cash: num(a.cash),
    day_pnl: num(a.dayPnl),
    rent_today: num(rentToday),
    daily_loss_limit_hit: lossFloor != null && a.equity <= lossFloor,
    seal_ok: a.seal === "ok",
    market_open: state.trading.marketOpen,
    last_turn_at: state.agent.lastTurnAt,
    turns_failed_last_hour: recentFailures(db, now),
    free_memory_mb: freeMemoryMb(),
    children: state.children.map((c) => ({
      name: c.name,
      status: c.status,
      capital: num(c.capital),
      equity: c.equity == null ? null : num(c.equity),
      tier: c.tier,
      created_at: "",
      strategy: (genesis.get(c.name) ?? "").slice(0, 500),
    })),
  };
}

/** GET /ledger/fills: matches R15Ledger in Dyson's r15.py. The whole ledger, read only. */
export function buildR15Ledger(db: DB, cfg: TradingConfig): Record<string, unknown> {
  const acct = db.prepare("SELECT cash, starting_capital FROM paper_account WHERE id = 1").get() as
    | { cash: number; starting_capital: number }
    | undefined;
  if (!acct) throw new Error("no paper account yet");
  const positions = db.prepare("SELECT symbol, quantity FROM paper_positions ORDER BY symbol").all() as any[];
  const fills = db.prepare("SELECT * FROM paper_fills ORDER BY time, rowid").all() as any[];
  const charges = hasTable(db, "paper_charges")
    ? (db.prepare("SELECT * FROM paper_charges ORDER BY time, rowid").all() as any[])
    : [];
  return {
    receptor: RECEPTOR_ID,
    currency: cfg.currency,
    starting_capital: num(acct.starting_capital),
    cash: num(acct.cash),
    fee_bps: num(cfg.feeBps),
    slippage_bps: num(cfg.slippageBps),
    positions: positions.map((p) => ({ symbol: p.symbol, quantity: num(p.quantity) })),
    fills: fills.map((f) => ({
      id: f.id,
      time: f.time,
      symbol: f.symbol,
      side: f.side,
      quantity: num(f.quantity),
      price: num(f.price),
      fee: num(f.fee),
      reason: f.reason,
    })),
    charges: charges.map((c) => ({ id: c.id, time: c.time, day: c.day, kind: c.kind, amount: num(c.amount) })),
  };
}

/** POST /lanes/control body: {"state": ControlState}. Only R15's own state or the master state. */
export function parseControl(body: Buffer): { mode: ControlMode; since: string; commandId: string | null } {
  const parsed = JSON.parse(body.toString("utf-8"));
  const state = parsed?.state;
  const mode = state?.mode;
  if (mode !== "running" && mode !== "paused" && mode !== "stopped") throw new Error("unknown mode");
  const scope = state?.scope;
  if (scope === "receptor" ? state?.receptor_id !== RECEPTOR_ID : scope !== "master") {
    throw new Error("not a control state for R15");
  }
  return { mode, since: String(state?.since ?? ""), commandId: state?.last_command_id ? String(state.last_command_id) : null };
}

// ─── The server ──────────────────────────────────────────────────

export function createLaneServer(opts: LaneServerOptions): http.Server {
  if (opts.laneKey.length < MIN_KEY_LENGTH || opts.verifierKey.length < MIN_KEY_LENGTH) {
    throw new Error(`each key must be at least ${MIN_KEY_LENGTH} characters`);
  }
  if (opts.laneKey === opts.verifierKey) throw new Error("the lane key and the verifier key must differ");
  const config = loadConfig();
  const cfg = opts.trading ?? resolveTradingConfig(config?.trading);
  const dbPath = resolvePath(opts.dbPath ?? config?.dbPath ?? "~/.automaton/state.db");
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  const controlFile = opts.controlFile ?? controlFilePath();

  const send = (res: http.ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(JSON.stringify(data));
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) req.destroy();
      else chunks.push(c);
    });
    req.on("end", () => {
      const method = req.method ?? "GET";
      const target = req.url ?? "/";
      const pathname = target.split("?")[0];
      const body = Buffer.concat(chunks);
      if (!authorized(opts, method, target, req.headers, body)) {
        send(res, keyFor(pathname, opts) ? 401 : 404, { error: keyFor(pathname, opts) ? "unauthorized" : "not found" });
        return;
      }
      try {
        if (method === "GET" && pathname === "/lanes/health") {
          send(res, 200, buildR15Status(db, cfg, { name: config?.name ?? "jeson-007", model: config?.inferenceModel ?? "", controlFile }));
        } else if (method === "POST" && pathname === "/lanes/control") {
          let state;
          try {
            state = parseControl(body);
          } catch (err: any) {
            send(res, 400, { error: err?.message ?? "bad control state" });
            return;
          }
          writeControl({ ...state, receivedAt: new Date().toISOString() }, controlFile);
          send(res, 200, { mode: readControl(controlFile).mode });
        } else if (method === "GET" && pathname === "/ledger/fills") {
          send(res, 200, buildR15Ledger(db, cfg));
        } else {
          send(res, 404, { error: "not found" });
        }
      } catch (err: any) {
        send(res, 500, { error: String(err?.message ?? err).slice(0, 200) });
      }
    });
  });
  server.on("close", () => db.close());
  return server;
}

function main(): void {
  const get = (flag: string) => {
    const i = process.argv.indexOf(flag);
    return i !== -1 ? process.argv[i + 1] : undefined;
  };
  const laneKey = process.env.R15_LANE_KEY ?? "";
  const verifierKey = process.env.R15_VERIFIER_KEY ?? "";
  if (!laneKey || !verifierKey) {
    console.error("R15_LANE_KEY and R15_VERIFIER_KEY are not set. Run: node deploy/vps/configure-lanes.mjs");
    process.exit(1);
  }
  const opts: LaneServerOptions = {
    port: Number(get("--port") ?? 4748),
    host: get("--host") ?? "127.0.0.1",
    laneKey,
    verifierKey,
  };
  let server: http.Server;
  try {
    server = createLaneServer(opts);
  } catch (err: any) {
    console.error(`R15 lane server cannot start: ${err?.message ?? err}`);
    process.exit(1);
  }
  server.listen(opts.port, opts.host, () => {
    console.log(`R15 lane server on http://${opts.host}:${opts.port} (control file ${controlFilePath()})`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
