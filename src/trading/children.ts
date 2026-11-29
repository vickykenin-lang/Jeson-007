/**
 * Local replication for standalone paper trading.
 *
 * Upstream spawns children in new Conway sandboxes funded with credits. A
 * standalone trader has no Conway key, so a child here is a second runtime
 * process on the same machine:
 *   - its own HOME (~/automaton-children/<name>), so its own config, wallet,
 *     state.db, paper ledger + seal key, memory and soul;
 *   - capital taken from the parent's paper cash (a sealed ledger charge);
 *   - the parent's models and keys, its own genesis prompt (strategy);
 *   - trading.maxChildren = 0, so children cannot spawn their own.
 * Children run inside the parent's service (same cgroup): stopping the
 * parent's service stops the whole family, and the parent relaunches living
 * children when it starts. A child whose equity dies exits and is not
 * restarted.
 */

import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import readline from "readline";
import Database from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import { getAutomatonDir } from "../identity/wallet.js";
import { CONTROL_FILE_ENV, controlFilePath } from "../dyson/control.js";
import { createLogger } from "../observability/logger.js";
import { applyCharge, getSnapshot } from "./ledger.js";
import { marketDate } from "./market-data.js";
import { getTradingSurvivalTier } from "./risk.js";
import { resolveTradingConfig, type TradingConfig } from "./types.js";

type DB = BetterSqlite3.Database;

const logger = createLogger("children");

export const CHILD_NAME_RE = /^[a-z][a-z0-9-]{2,31}$/;
const MAX_GENESIS_CHARS = 4000;
/** Restarts allowed per child per hour after crashes. */
const MAX_RESTARTS_PER_HOUR = 5;
const RESTART_DELAY_MS = 60_000;
/**
 * Available RAM (not swap) needed before another runtime process (~150 MB) is
 * started. On a 1 GB VM, counting swap would let children push everything into
 * swap and slow the parent's trading.
 */
const MIN_FREE_MEMORY_MB = 250;
/** Children are the first candidates for the kernel's OOM killer, before the parent or an SSH/Claude session. */
const CHILD_OOM_SCORE_ADJ = "500";

export type LocalChildStatus = "running" | "dead" | "failed" | "stopped";

export interface LocalChildRow {
  name: string;
  home: string;
  capital: number;
  genesis: string;
  status: LocalChildStatus;
  created_at: string;
  updated_at: string;
  restarts: number;
  last_error: string | null;
}

export interface ChildStatus {
  name: string;
  status: LocalChildStatus;
  capital: number;
  createdAt: string;
  agentState: string | null;
  equity: number | null;
  startingCapital: number | null;
  tier: string | null;
  lastTurnAt: string | null;
  turnCount: number;
  lastError: string | null;
}

export function childrenRoot(): string {
  return path.join(process.env.HOME || "/root", "automaton-children");
}

export function ensureChildrenSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_children (
      name TEXT PRIMARY KEY,
      home TEXT NOT NULL,
      capital REAL NOT NULL,
      genesis TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      restarts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );
  `);
}

export function listChildRows(db: DB): LocalChildRow[] {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'local_children'").get();
  if (!exists) return [];
  return db.prepare("SELECT * FROM local_children ORDER BY created_at").all() as LocalChildRow[];
}

function setStatus(db: DB, name: string, status: LocalChildStatus, lastError?: string): void {
  db.prepare("UPDATE local_children SET status = ?, updated_at = ?, last_error = COALESCE(?, last_error) WHERE name = ?").run(
    status,
    new Date().toISOString(),
    lastError ?? null,
    name,
  );
}

/** MemAvailable (RAM only) in MB (Linux), or null when unknown. */
export function freeMemoryMb(): number | null {
  try {
    const info = fs.readFileSync("/proc/meminfo", "utf-8");
    const kb = (key: string) => Number(info.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"))?.[1] ?? 0);
    return Math.round(kb("MemAvailable") / 1024);
  } catch {
    return null;
  }
}

// ─── Reading a child's own state (read-only) ─────────────────────

export function readChildStatus(row: LocalChildRow): ChildStatus {
  const base: ChildStatus = {
    name: row.name,
    status: row.status,
    capital: row.capital,
    createdAt: row.created_at,
    agentState: null,
    equity: null,
    startingCapital: null,
    tier: null,
    lastTurnAt: null,
    turnCount: 0,
    lastError: row.last_error,
  };
  const dbPath = path.join(row.home, ".automaton", "state.db");
  if (!fs.existsSync(dbPath)) return base;
  let cdb: DB | undefined;
  try {
    cdb = new Database(dbPath, { readonly: true, fileMustExist: true });
    const kv = cdb.prepare("SELECT value FROM kv WHERE key = 'agent_state'").get() as { value: string } | undefined;
    base.agentState = kv?.value ?? null;
    const turns = cdb.prepare("SELECT COUNT(*) AS n, MAX(timestamp) AS last FROM turns").get() as { n: number; last: string | null };
    base.turnCount = turns?.n ?? 0;
    base.lastTurnAt = turns?.last ?? null;
    const hasLedger = cdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'paper_account'").get();
    if (hasLedger) {
      const acct = cdb.prepare("SELECT cash, starting_capital FROM paper_account WHERE id = 1").get() as
        | { cash: number; starting_capital: number }
        | undefined;
      if (acct) {
        const mv = cdb.prepare("SELECT COALESCE(SUM(quantity * last_price), 0) AS mv FROM paper_positions").get() as { mv: number };
        base.equity = acct.cash + (mv?.mv ?? 0);
        base.startingCapital = acct.starting_capital;
        const seal = cdb.prepare("SELECT tampered FROM paper_seal WHERE id = 1").get() as { tampered: number } | undefined;
        base.tier = getTradingSurvivalTier(
          base.equity,
          acct.starting_capital,
          resolveTradingConfig(readChildTradingConfig(row.home)),
          seal?.tampered === 1,
        );
      }
    }
  } catch {
    // Child DB busy or not created yet: report what the parent knows.
  } finally {
    cdb?.close();
  }
  return base;
}

function readChildTradingConfig(home: string): Partial<TradingConfig> | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, ".automaton", "automaton.json"), "utf-8"));
    return raw.trading;
  } catch {
    return undefined;
  }
}

// ─── Process supervision ─────────────────────────────────────────

const running = new Map<string, ChildProcess>();
const restartLog = new Map<string, number[]>();
let shuttingDown = false;

/** Entry script of this runtime (dist/index.js), reused for children. */
function entryScript(): string {
  return process.argv[1];
}

function pipeOutput(name: string, stream: NodeJS.ReadableStream | null): void {
  if (!stream) return;
  const rl = readline.createInterface({ input: stream });
  rl.on("line", (line) => process.stdout.write(`[child:${name}] ${line}\n`));
}

/** Command used to start a child (tests swap in a stub script). */
let childCommand: { command: string; args: string[] } | null = null;
export function _setChildCommand(cmd: { command: string; args: string[] } | null): void {
  childCommand = cmd;
}

/** Start (or restart) a child's runtime process. */
export function launchChild(db: DB, row: LocalChildRow): void {
  if (shuttingDown || running.has(row.name)) return;
  const cmd = childCommand ?? { command: process.execPath, args: [entryScript(), "--run"] };
  const proc = spawn(cmd.command, cmd.args, {
    cwd: process.cwd(),
    // One STOP halts the whole family: children read the parent's control file.
    env: { ...process.env, HOME: row.home, [CONTROL_FILE_ENV]: controlFilePath() },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.set(row.name, proc);
  if (proc.pid) {
    try {
      fs.writeFileSync(`/proc/${proc.pid}/oom_score_adj`, CHILD_OOM_SCORE_ADJ);
    } catch {
      // Not Linux or not permitted: the default OOM scoring applies.
    }
  }
  pipeOutput(row.name, proc.stdout);
  pipeOutput(row.name, proc.stderr);
  logger.info(`[CHILD] ${row.name} started (pid ${proc.pid}).`);

  proc.on("error", (err) => {
    logger.error(`[CHILD] ${row.name} failed to start: ${err.message}`);
  });
  proc.on("exit", (code, signal) => {
    running.delete(row.name);
    if (shuttingDown) return;
    const status = readChildStatus(row);
    if (status.agentState === "dead" || status.tier === "dead") {
      setStatus(db, row.name, "dead");
      logger.info(`[CHILD] ${row.name} died (equity ${status.equity?.toFixed(2) ?? "?"}). Not restarting.`);
      return;
    }
    const current = db.prepare("SELECT status FROM local_children WHERE name = ?").get(row.name) as { status: string } | undefined;
    if (current?.status !== "running") return;
    const now = Date.now();
    const recent = (restartLog.get(row.name) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= MAX_RESTARTS_PER_HOUR) {
      setStatus(db, row.name, "failed", `exited ${recent.length} times within an hour (last: code ${code}, signal ${signal})`);
      logger.error(`[CHILD] ${row.name} keeps crashing; marked failed.`);
      return;
    }
    recent.push(now);
    restartLog.set(row.name, recent);
    db.prepare("UPDATE local_children SET restarts = restarts + 1, updated_at = ? WHERE name = ?").run(new Date().toISOString(), row.name);
    logger.warn(`[CHILD] ${row.name} exited (code ${code}, signal ${signal}); restarting in ${RESTART_DELAY_MS / 1000}s.`);
    const timer = setTimeout(() => {
      const fresh = db.prepare("SELECT * FROM local_children WHERE name = ?").get(row.name) as LocalChildRow | undefined;
      if (fresh?.status === "running") launchChild(db, fresh);
    }, RESTART_DELAY_MS);
    timer.unref();
  });
}

/** Relaunch every living child (parent start-up). */
export function resumeLocalChildren(db: DB): number {
  const rows = listChildRows(db).filter((r) => r.status === "running");
  for (const row of rows) launchChild(db, row);
  return rows.length;
}

/** Stop all child processes (parent shutdown). They are relaunched on next start. */
export function stopAllChildren(): void {
  shuttingDown = true;
  for (const [name, proc] of running) {
    try {
      proc.kill("SIGTERM");
    } catch (err: any) {
      logger.warn(`[CHILD] could not stop ${name}: ${err?.message ?? err}`);
    }
  }
}

/** Test hook: forget process state between tests. */
export function _resetChildSupervisor(): void {
  for (const proc of running.values()) {
    try {
      proc.kill("SIGKILL");
    } catch {}
  }
  running.clear();
  restartLog.clear();
  shuttingDown = false;
}

export function isChildProcessRunning(name: string): boolean {
  return running.has(name);
}

// ─── Spawning ────────────────────────────────────────────────────

export interface SpawnChildParams {
  name: string;
  genesisPrompt: string;
  capital: number;
  parentAddress: string;
  parentName: string;
}

export interface SpawnChildOptions {
  /** Start the process (false in tests). */
  launch?: boolean;
  /** Override the free-memory probe (tests). */
  freeMemoryMb?: number | null;
  now?: Date;
  /** Parent's ~/.automaton (tests). */
  parentDir?: string;
  /** Where child homes are created (tests). */
  childrenRoot?: string;
}

/**
 * Validate, fund (sealed ledger charge) and create a child trader, then start it.
 * Returns a message for the agent; throws only on unexpected failures.
 */
export function spawnLocalChild(
  db: DB,
  cfg: TradingConfig,
  params: SpawnChildParams,
  opts: SpawnChildOptions = {},
): string {
  ensureChildrenSchema(db);
  const name = params.name.trim().toLowerCase();
  if (!CHILD_NAME_RE.test(name)) {
    return "Blocked: name must be 3-32 characters: lowercase letters, digits and dashes, starting with a letter.";
  }
  if (cfg.maxChildren <= 0) {
    return "Blocked: this automaton may not spawn children (child traders cannot replicate).";
  }
  const genesis = params.genesisPrompt.trim();
  if (genesis.length < 20) return "Blocked: genesis_prompt must describe the child's strategy and mission (at least 20 characters).";
  if (genesis.length > MAX_GENESIS_CHARS) return `Blocked: genesis_prompt is too long (max ${MAX_GENESIS_CHARS} characters).`;

  const rows = listChildRows(db);
  if (rows.some((r) => r.name === name)) return `Blocked: a child named "${name}" already exists.`;
  const alive = rows.filter((r) => r.status === "running");
  if (alive.length >= cfg.maxChildren) {
    return `Blocked: already ${alive.length} living children (max ${cfg.maxChildren}).`;
  }

  const freeMb = opts.freeMemoryMb !== undefined ? opts.freeMemoryMb : freeMemoryMb();
  if (freeMb !== null && freeMb < MIN_FREE_MEMORY_MB) {
    return `Blocked: not enough free RAM on this machine for another trader (${freeMb} MB available, need ${MIN_FREE_MEMORY_MB} MB). Try again later, or trade with the capital yourself.`;
  }

  const snap = getSnapshot(db, cfg, opts.now);
  if (snap.tampered) return "Blocked: the paper ledger is tampered; the account is dead.";
  const capital = Number(params.capital);
  const minCapital = (snap.startingCapital * cfg.minChildCapitalPct) / 100;
  const maxCapital = (Math.max(0, snap.equity) * cfg.maxChildCapitalPct) / 100;
  if (!Number.isFinite(capital) || capital < minCapital) {
    return `Blocked: capital must be at least ${cfg.currency} ${minCapital.toFixed(2)} (${cfg.minChildCapitalPct}% of your starting capital).`;
  }
  if (capital > maxCapital) {
    return `Blocked: capital may be at most ${cfg.currency} ${maxCapital.toFixed(2)} (${cfg.maxChildCapitalPct}% of your equity ${snap.equity.toFixed(2)}).`;
  }
  const equityAfter = snap.equity - capital;
  if (snap.grossExposure > 0 && snap.grossExposure / equityAfter > cfg.maxLeverage) {
    return `Blocked: after funding, your leverage would be ${(snap.grossExposure / equityAfter).toFixed(2)}x (max ${cfg.maxLeverage}x). Reduce positions first.`;
  }

  // 1. Child home, config and constitution (fallible file work first).
  const home = path.join(opts.childrenRoot ?? childrenRoot(), name);
  const childDir = path.join(home, ".automaton");
  if (fs.existsSync(childDir)) return `Blocked: ${childDir} already exists.`;
  const parentDir = opts.parentDir ?? getAutomatonDir();
  const parentConfigPath = path.join(parentDir, "automaton.json");
  let parentConfig: Record<string, any>;
  try {
    parentConfig = JSON.parse(fs.readFileSync(parentConfigPath, "utf-8"));
  } catch (err: any) {
    return `Blocked: could not read this automaton's config to copy its models (${err?.message ?? err}).`;
  }
  const childConfig = buildChildConfig(parentConfig, { name, genesis, capital, parentAddress: params.parentAddress });
  fs.mkdirSync(childDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(childDir, "automaton.json"), JSON.stringify(childConfig, null, 2), { mode: 0o600 });
  for (const file of ["constitution.md", "heartbeat.yml"]) {
    const src = path.join(parentDir, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(childDir, file));
  }

  // 2. Fund it (sealed; reduces the parent's cash and equity).
  const now = opts.now ?? new Date();
  applyCharge(db, {
    kind: "child_funding",
    amount: capital,
    note: `child trader ${name}`,
    day: marketDate(cfg.market, now),
    time: now.toISOString(),
  });

  // 3. Register and start.
  const ts = now.toISOString();
  db.prepare(
    "INSERT INTO local_children (name, home, capital, genesis, status, created_at, updated_at, restarts) VALUES (?, ?, ?, ?, 'running', ?, ?, 0)",
  ).run(name, home, capital, genesis, ts, ts);
  const row = db.prepare("SELECT * FROM local_children WHERE name = ?").get(name) as LocalChildRow;
  if (opts.launch !== false) launchChild(db, row);

  return [
    `Spawned child trader "${name}" with ${cfg.currency} ${capital.toFixed(2)} (taken from your cash).`,
    `Your equity is now about ${cfg.currency} ${equityAfter.toFixed(2)}.`,
    `It runs on this machine with its own account, wallet and memory, and the strategy you gave it. Check it with list_children.`,
  ].join("\n");
}

/** Child config: the parent's models and keys, the child's own identity, strategy and capital. */
export function buildChildConfig(
  parent: Record<string, any>,
  child: { name: string; genesis: string; capital: number; parentAddress: string },
): Record<string, any> {
  const { conwayApiKey: _conway, sandboxId: _sandbox, ...rest } = parent;
  return {
    ...rest,
    name: child.name,
    genesisPrompt: child.genesis,
    parentAddress: child.parentAddress,
    sandboxId: "",
    dbPath: "~/.automaton/state.db",
    heartbeatConfigPath: "~/.automaton/heartbeat.yml",
    skillsDir: "~/.automaton/skills",
    maxChildren: 0,
    trading: {
      ...(parent.trading ?? {}),
      enabled: true,
      startingCapital: child.capital,
      maxChildren: 0,
    },
  };
}
