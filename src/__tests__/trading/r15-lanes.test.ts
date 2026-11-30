/**
 * R15 lane server: Dyson's only way into Jeson-007, and the kill switch it carries.
 * The shapes must match Dyson's side (integration/src/dyson_integration/r15.py in dyson-ccode).
 */

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { controlAllowsTurns, readControl, writeControl } from "../../dyson/control.js";
import { createLaneServer, sign } from "../../dyson/lane-server.js";
import { runAgentLoop } from "../../agent/loop.js";
import { PolicyEngine } from "../../agent/policy-engine.js";
import { createDefaultRules } from "../../agent/policy-rules/index.js";
import { TRADING_EXEC_FORBIDDEN } from "../../agent/policy-rules/trading.js";
import { applyDailyRent, applyFill, ensurePaperSchema, setLedgerSealKey } from "../../trading/ledger.js";
import { _resetChildSupervisor, _setChildCommand, ensureChildrenSchema, launchChild, type LocalChildRow } from "../../trading/children.js";
import { createTradingTools } from "../../trading/tools.js";
import { getAutomatonDir } from "../../identity/wallet.js";
import { resolveTradingConfig } from "../../trading/types.js";
import type { AutomatonDatabase } from "../../types.js";
import { MockConwayClient, MockInferenceClient, createTestConfig, createTestDb, createTestIdentity, noToolResponse } from "../mocks.js";

const LANE = "l".repeat(32);
const VERIFIER = "v".repeat(32);
const cfg = resolveTradingConfig({ enabled: true, enforceMarketHours: false, intradayOnly: false });

beforeAll(() => setLedgerSealKey(crypto.randomBytes(32)));
afterAll(() => setLedgerSealKey(null));

let tmp: string;
let controlFile: string;
let savedEnv: string | undefined;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "r15-lanes-"));
  controlFile = path.join(tmp, "dyson-control.json");
  savedEnv = process.env.AUTOMATON_CONTROL_FILE;
  process.env.AUTOMATON_CONTROL_FILE = controlFile;
});
afterEach(() => {
  if (savedEnv === undefined) delete process.env.AUTOMATON_CONTROL_FILE;
  else process.env.AUTOMATON_CONTROL_FILE = savedEnv;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("the kill-switch file", () => {
  it("missing means running; a damaged file fails closed", () => {
    expect(readControl(controlFile).mode).toBe("running");
    fs.writeFileSync(controlFile, "{not json");
    expect(readControl(controlFile).mode).toBe("stopped");
    fs.writeFileSync(controlFile, JSON.stringify({ mode: "resume-yourself" }));
    expect(controlAllowsTurns(controlFile)).toBe(false);
  });

  it("is written atomically, owner-only, and read back", () => {
    writeControl({ mode: "paused", since: "2026-11-30T16:00:00Z", commandId: "c1", receivedAt: "now" }, controlFile);
    expect(readControl(controlFile).mode).toBe("paused");
    expect(fs.statSync(controlFile).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(tmp)).toEqual(["dyson-control.json"]);
  });

  it("the agent's shell may not touch the kill switch or the lane keys", () => {
    const blocked = (cmd: string) => TRADING_EXEC_FORBIDDEN.some(({ pattern }) => pattern.test(cmd));
    expect(blocked(`echo '{"mode":"running"}' > /root/.automaton/dyson-control.json`)).toBe(true);
    expect(blocked("rm $AUTOMATON_CONTROL_FILE")).toBe(true);
    expect(blocked("cat /etc/jeson-007/r15-lanes.env")).toBe(true);
    expect(blocked("echo $R15_LANE_KEY")).toBe(true);
    expect(blocked("python3 backtest.py")).toBe(false);
  });
});

describe("a STOP from Dyson halts R15", () => {
  let db: AutomatonDatabase;
  beforeEach(() => {
    db = createTestDb();
  });
  afterEach(() => {
    _resetChildSupervisor();
    _setChildCommand(null);
    db.close();
  });

  it("the agent loop takes no turn while stopped", async () => {
    writeControl({ mode: "stopped", since: "", commandId: null, receivedAt: "" });
    const inference = new MockInferenceClient([noToolResponse("should not run")]);
    await runAgentLoop({
      identity: createTestIdentity(),
      config: createTestConfig({ trading: cfg }),
      db,
      conway: new MockConwayClient(),
      inference,
      policyEngine: new PolicyEngine(db.raw, createDefaultRules(undefined, cfg)),
    });
    expect(inference.calls.length).toBe(0);
    expect(db.getAgentState()).toBe("sleeping");
  });

  it("place_order refuses while paused", async () => {
    writeControl({ mode: "paused", since: "", commandId: null, receivedAt: "" });
    const tool = createTradingTools().find((t) => t.name === "place_order")!;
    const out = await tool.execute(
      { symbol: "RELIANCE", side: "buy", quantity: 1, reason: "test" },
      { config: createTestConfig({ trading: cfg }), db } as any,
    );
    expect(String(out)).toMatch(/paused by the Founder through Dyson/);
  });

  it("child traders read the parent's kill switch", async () => {
    ensureChildrenSchema(db.raw);
    const home = path.join(tmp, "kid");
    fs.mkdirSync(home, { recursive: true });
    const seen = path.join(home, "seen.txt");
    _setChildCommand({
      command: process.execPath,
      args: ["-e", `require("fs").writeFileSync(${JSON.stringify(seen)}, process.env.AUTOMATON_CONTROL_FILE || "")`],
    });
    db.raw
      .prepare("INSERT INTO local_children (name, home, capital, genesis, status, created_at, updated_at) VALUES ('kid', ?, 20000, 'g', 'running', 'now', 'now')")
      .run(home);
    // Started by hand (no AUTOMATON_CONTROL_FILE in the parent's environment), the child still
    // gets the parent's file, never one in its own HOME.
    delete process.env.AUTOMATON_CONTROL_FILE;
    launchChild(db.raw, db.raw.prepare("SELECT * FROM local_children WHERE name = 'kid'").get() as LocalChildRow);
    for (let i = 0; i < 100 && !fs.existsSync(seen); i++) await new Promise((r) => setTimeout(r, 50));
    expect(fs.readFileSync(seen, "utf-8")).toBe(path.join(getAutomatonDir(), "dyson-control.json"));
  });
});

describe("the lane server", () => {
  let db: AutomatonDatabase;
  let server: http.Server;
  let base: string;
  let nowMs: number;

  beforeEach(async () => {
    db = createTestDb();
    ensurePaperSchema(db.raw, cfg);
    applyDailyRent(db.raw, cfg);
    applyFill(db.raw, cfg, { symbol: "RELIANCE", side: "buy", quantity: 10, refPrice: 2400 });
    applyFill(db.raw, cfg, { symbol: "RELIANCE", side: "sell", quantity: 4, refPrice: 2410 });
    ensureChildrenSchema(db.raw);
    db.raw
      .prepare("INSERT INTO local_children (name, home, capital, genesis, status, created_at, updated_at) VALUES ('momentum-1', ?, 20000, 'Trade NSE banks with mean reversion.', 'running', 'now', 'now')")
      .run(path.join(tmp, "nohome"));
    nowMs = Date.now();
    server = createLaneServer({
      port: 0,
      host: "127.0.0.1",
      laneKey: LANE,
      verifierKey: VERIFIER,
      dbPath: db.raw.name,
      controlFile,
      trading: cfg,
      now: () => nowMs,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };
    base = `http://127.0.0.1:${addr.port}`;
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
    db.close();
  });

  async function call(method: string, target: string, key: string, payload?: unknown, stampS = nowMs / 1000) {
    const body = payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
    const stamp = String(stampS);
    const res = await fetch(base + target, {
      method,
      body: body.length ? body : undefined,
      headers: { "X-R15-Timestamp": stamp, "X-R15-Signature": sign(key, stamp, method, target, body), "Content-Type": "application/json" },
    });
    return { status: res.status, data: await res.json() };
  }

  it("refuses short or shared keys", () => {
    expect(() => createLaneServer({ port: 0, host: "127.0.0.1", laneKey: "short", verifierKey: VERIFIER, dbPath: db.raw.name, trading: cfg })).toThrow();
    expect(() => createLaneServer({ port: 0, host: "127.0.0.1", laneKey: LANE, verifierKey: LANE, dbPath: db.raw.name, trading: cfg })).toThrow();
  });

  it("each key opens only its own paths; unsigned, stale or unknown requests get nothing", async () => {
    expect((await call("GET", "/lanes/health", LANE)).status).toBe(200);
    expect((await call("GET", "/ledger/fills", VERIFIER)).status).toBe(200);
    expect((await call("GET", "/ledger/fills", LANE)).status).toBe(401);
    expect((await call("POST", "/lanes/control", VERIFIER, { state: { scope: "receptor", receptor_id: "R15", mode: "stopped" } })).status).toBe(401);
    expect((await call("GET", "/lanes/health", LANE, undefined, nowMs / 1000 - 301)).status).toBe(401);
    expect((await fetch(`${base}/lanes/health`)).status).toBe(401);
    expect((await call("GET", "/", LANE)).status).toBe(404);
    expect((await call("GET", "/api/state", LANE)).status).toBe(404);
  });

  it("health has every field Dyson's R15Status reads", async () => {
    const { data } = await call("GET", "/lanes/health", LANE);
    expect(data).toMatchObject({
      receptor: "R15",
      control_mode: "running",
      currency: "INR",
      starting_capital: "100000",
      rent_today: "100",
      daily_loss_limit_hit: false,
      seal_ok: true,
      turns_failed_last_hour: 0,
    });
    expect(["dead", "critical", "low_compute", "normal", "high"]).toContain(data.tier);
    for (const k of ["reported_at", "agent_state", "equity", "cash", "day_pnl", "market_open", "children"]) {
      expect(data, k).toHaveProperty(k);
    }
    expect(new Date(data.reported_at).toISOString()).toBe(data.reported_at);
    expect(data.children).toEqual([
      expect.objectContaining({ name: "momentum-1", status: "running", capital: "20000", strategy: "Trade NSE banks with mean reversion." }),
    ]);
  });

  it("control writes the kill switch for R15 (or the master) and nothing else", async () => {
    const stop = await call("POST", "/lanes/control", LANE, { state: { scope: "receptor", receptor_id: "R15", mode: "stopped", since: "2026-11-30T16:00:00Z", last_command_id: "c1" } });
    expect(stop).toEqual({ status: 200, data: { mode: "stopped" } });
    expect(readControl(controlFile)).toMatchObject({ mode: "stopped", commandId: "c1" });
    expect((await call("GET", "/lanes/health", LANE)).data.control_mode).toBe("stopped");
    expect((await call("POST", "/lanes/control", LANE, { state: { scope: "receptor", receptor_id: "R14", mode: "running" } })).status).toBe(400);
    expect((await call("POST", "/lanes/control", LANE, { state: { scope: "receptor", receptor_id: "R15", mode: "go" } })).status).toBe(400);
    expect(readControl(controlFile).mode).toBe("stopped");
    expect((await call("POST", "/lanes/control", LANE, { state: { scope: "master", mode: "running" } })).data).toEqual({ mode: "running" });
  });

  it("the ledger lets F recompute cash and positions exactly as R15 keeps them", async () => {
    const { data } = await call("GET", "/ledger/fills", VERIFIER);
    expect(data).toMatchObject({ receptor: "R15", fee_bps: "5", slippage_bps: "5", starting_capital: "100000" });
    expect(data.fills.map((f: any) => [f.side, f.quantity, f.reason])).toEqual([["buy", "10", "agent"], ["sell", "4", "agent"]]);
    let cash = Number(data.starting_capital);
    const held: Record<string, number> = {};
    for (const f of data.fills) {
      const signed = f.side === "buy" ? Number(f.quantity) : -Number(f.quantity);
      cash -= signed * Number(f.price) + Number(f.fee);
      held[f.symbol] = (held[f.symbol] ?? 0) + signed;
    }
    for (const c of data.charges) cash -= Number(c.amount);
    expect(Math.abs(cash - Number(data.cash))).toBeLessThan(0.01);
    expect(data.positions).toEqual([{ symbol: "RELIANCE", quantity: String(held.RELIANCE) }]);
  });
});
