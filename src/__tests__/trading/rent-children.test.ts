/**
 * Daily rent (living cost) and local replication (child traders).
 */

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import {
  applyDailyRent,
  ensurePaperSchema,
  getSnapshot,
  setLedgerSealKey,
  trustCurrentLedgerState,
} from "../../trading/ledger.js";
import {
  _resetChildSupervisor,
  _setChildCommand,
  launchChild,
  listChildRows,
  spawnLocalChild,
  type LocalChildRow,
} from "../../trading/children.js";
import { formatSnapshot } from "../../trading/tools.js";
import { resolveTradingConfig } from "../../trading/types.js";
import type { AutomatonDatabase } from "../../types.js";
import { createTestDb } from "../mocks.js";

beforeAll(() => setLedgerSealKey(crypto.randomBytes(32)));
afterAll(() => setLedgerSealKey(null));

const DAY = 86_400_000;
const T0 = new Date("2026-11-30T06:00:00Z"); // Monday, 11:30 IST

describe("daily rent", () => {
  let db: AutomatonDatabase;
  const cfg = resolveTradingConfig({ enabled: true });
  beforeEach(() => {
    db = createTestDb();
    ensurePaperSchema(db.raw, cfg);
  });
  afterEach(() => db.close());

  it("charges 0.1% of starting capital once per day, catching up missed days, and keeps the seal", () => {
    expect(applyDailyRent(db.raw, cfg, T0)).toBeCloseTo(100);
    expect(applyDailyRent(db.raw, cfg, new Date(T0.getTime() + 3_600_000))).toBe(0); // same day
    expect(applyDailyRent(db.raw, cfg, new Date(T0.getTime() + 3 * DAY))).toBeCloseTo(300); // slept 3 days
    const snap = getSnapshot(db.raw, cfg, new Date(T0.getTime() + 3 * DAY));
    expect(snap.tampered).toBe(false);
    expect(snap.dayPnl).toBeCloseTo(0); // rent is not a trading loss
    expect(snap.cash).toBeCloseTo(100_000 - 400);
    expect(snap.rentPaid).toBeCloseTo(400);
  });

  it("is off when dailyRentPct is 0", () => {
    expect(applyDailyRent(db.raw, resolveTradingConfig({ enabled: true, dailyRentPct: 0 }), T0)).toBe(0);
    expect(getSnapshot(db.raw, cfg).cash).toBe(100_000);
  });

  it("a ledger sealed before rent existed is not marked tampered when the charges table appears", () => {
    db.raw.exec("DROP TABLE paper_charges");
    trustCurrentLedgerState(db.raw); // sealed without the table, like the live VPS ledger
    ensurePaperSchema(db.raw, cfg); // upgrade creates the empty table
    expect(getSnapshot(db.raw, cfg).tampered).toBe(false);
  });

  it("deleting rent rows outside the runtime breaks the seal", () => {
    applyDailyRent(db.raw, cfg, T0);
    db.raw.exec("DELETE FROM paper_charges");
    expect(getSnapshot(db.raw, cfg).tampered).toBe(true);
  });
});

describe("living cost in get_portfolio output", () => {
  it("formatSnapshot shows daily rent and child funding", () => {
    const cfg = resolveTradingConfig({ enabled: true });
    const text = formatSnapshot(
      { cash: 79_900, positions: [], marketValue: 0, equity: 79_900, grossExposure: 0, leverage: 0, startingCapital: 100_000,
        dayStartEquity: 79_900, dayPnl: 0, realizedPnl: 0, tampered: false, rentPaid: 100, childFunding: 20_000 },
      cfg,
    );
    expect(text).toContain("Living cost: rent INR 100.00 per day");
    expect(text).toContain("paid so far: INR 100.00");
    expect(text).toContain("Capital given to child traders: INR 20,000.00");
  });
});

describe("spawn_child (local child traders)", () => {
  let db: AutomatonDatabase;
  let tmp: string;
  let parentDir: string;
  let childrenRoot: string;
  const cfg = resolveTradingConfig({ enabled: true });

  beforeEach(() => {
    db = createTestDb();
    ensurePaperSchema(db.raw, cfg);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "children-test-"));
    parentDir = path.join(tmp, "parent", ".automaton");
    childrenRoot = path.join(tmp, "kids");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.writeFileSync(
      path.join(parentDir, "automaton.json"),
      JSON.stringify({
        name: "jeson-007",
        conwayApiKey: "conway-secret",
        openaiApiKey: "llm-key",
        openaiBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        inferenceModel: "gemini-x-flash",
        dbPath: "/root/.automaton/state.db",
        trading: { enabled: true, market: "NSE", startingCapital: 100000, maxLeverage: 5 },
      }),
    );
    fs.writeFileSync(path.join(parentDir, "constitution.md"), "# Constitution\n");
  });
  afterEach(() => {
    _resetChildSupervisor();
    _setChildCommand(null);
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const spawnIt = (over: Partial<{ name: string; capital: number; genesisPrompt: string }> = {}, c = cfg, mem: number | null = 2048) =>
    spawnLocalChild(
      db.raw,
      c,
      {
        name: over.name ?? "momentum-1",
        genesisPrompt: over.genesisPrompt ?? "Trade NSE large caps with a 20/50 day momentum strategy and tight stops.",
        capital: over.capital ?? 20_000,
        parentAddress: "0xparent",
        parentName: "jeson-007",
      },
      { launch: false, freeMemoryMb: mem, parentDir, childrenRoot, now: T0 },
    );

  it("funds the child from the parent's cash (sealed) and writes its own config", () => {
    const out = spawnIt();
    expect(out).toContain('Spawned child trader "momentum-1"');
    const snap = getSnapshot(db.raw, cfg, T0);
    expect(snap.tampered).toBe(false);
    expect(snap.cash).toBeCloseTo(80_000);
    expect(snap.childFunding).toBeCloseTo(20_000);
    // a transfer, not a trading loss: today's P&L (and the daily loss limit) is unaffected
    expect(snap.dayPnl).toBeCloseTo(0);

    const childCfg = JSON.parse(fs.readFileSync(path.join(childrenRoot, "momentum-1", ".automaton", "automaton.json"), "utf-8"));
    expect(childCfg.name).toBe("momentum-1");
    expect(childCfg.parentAddress).toBe("0xparent");
    expect(childCfg.genesisPrompt).toContain("momentum");
    expect(childCfg.conwayApiKey).toBeUndefined();
    expect(childCfg.openaiApiKey).toBe("llm-key"); // same models as the parent
    expect(childCfg.dbPath).toBe("~/.automaton/state.db"); // its own DB, not the parent's
    expect(childCfg.trading.startingCapital).toBe(20_000);
    expect(childCfg.trading.maxChildren).toBe(0); // children cannot spawn
    expect(fs.existsSync(path.join(childrenRoot, "momentum-1", ".automaton", "constitution.md"))).toBe(true);
    const mode = fs.statSync(path.join(childrenRoot, "momentum-1", ".automaton", "automaton.json")).mode & 0o777;
    expect(mode).toBe(0o600);

    expect(listChildRows(db.raw).map((r) => [r.name, r.status, r.capital])).toEqual([["momentum-1", "running", 20_000]]);
  });

  it("enforces capital bounds, names, the child limit, memory and the no-grandchildren rule", () => {
    expect(spawnIt({ capital: 5_000 })).toMatch(/at least INR 10000/);
    expect(spawnIt({ capital: 40_000 })).toMatch(/at most INR 30000/);
    expect(spawnIt({ name: "Bad Name" })).toMatch(/name must be/);
    expect(spawnIt({ genesisPrompt: "short" })).toMatch(/genesis_prompt/);
    expect(spawnIt({}, resolveTradingConfig({ enabled: true, maxChildren: 0 }))).toMatch(/may not spawn/);
    expect(spawnIt({}, cfg, 200)).toMatch(/not enough free RAM/);
    // nothing was charged by the blocked attempts
    expect(getSnapshot(db.raw, cfg, T0).cash).toBe(100_000);

    const one = resolveTradingConfig({ enabled: true, maxChildren: 1 });
    expect(spawnIt({ name: "first" }, one)).toContain("Spawned");
    expect(spawnIt({ name: "second" }, one)).toMatch(/max 1/);
    expect(spawnIt({ name: "first" })).toMatch(/already exists/);
  });

  describe("supervisor", () => {
    function childRow(name: string, agentState: string): LocalChildRow {
      const home = path.join(childrenRoot, name);
      fs.mkdirSync(path.join(home, ".automaton"), { recursive: true });
      const cdb = new Database(path.join(home, ".automaton", "state.db"));
      cdb.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT); CREATE TABLE turns (id TEXT, timestamp TEXT)");
      cdb.prepare("INSERT INTO kv (key, value) VALUES ('agent_state', ?)").run(agentState);
      cdb.close();
      const ts = T0.toISOString();
      db.raw.exec(
        "CREATE TABLE IF NOT EXISTS local_children (name TEXT PRIMARY KEY, home TEXT NOT NULL, capital REAL NOT NULL, genesis TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, restarts INTEGER NOT NULL DEFAULT 0, last_error TEXT)",
      );
      db.raw
        .prepare("INSERT INTO local_children (name, home, capital, genesis, status, created_at, updated_at) VALUES (?, ?, 20000, 'g', 'running', ?, ?)")
        .run(name, home, ts, ts);
      return db.raw.prepare("SELECT * FROM local_children WHERE name = ?").get(name) as LocalChildRow;
    }
    async function waitFor(cond: () => boolean, ms = 8000): Promise<void> {
      const end = Date.now() + ms;
      while (!cond()) {
        if (Date.now() > end) throw new Error("timeout");
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    const statusOf = (name: string) => listChildRows(db.raw).find((r) => r.name === name);

    it("a child that exits dead is marked dead and not restarted", async () => {
      _setChildCommand({ command: process.execPath, args: ["-e", "process.exit(0)"] });
      launchChild(db.raw, childRow("dead-kid", "dead"));
      await waitFor(() => statusOf("dead-kid")?.status === "dead");
      expect(statusOf("dead-kid")?.restarts).toBe(0);
    });

    it("a child that crashes while alive is scheduled for a restart", async () => {
      _setChildCommand({ command: process.execPath, args: ["-e", "process.exit(3)"] });
      launchChild(db.raw, childRow("crashy", "running"));
      await waitFor(() => (statusOf("crashy")?.restarts ?? 0) === 1);
      expect(statusOf("crashy")?.status).toBe("running");
    });
  });
});
