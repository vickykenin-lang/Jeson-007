# Paper Trading Mode

Trading mode turns the automaton into a paper stock trader. The agent loop,
memory, soul, heartbeat and policy engine work as before. What changes is
where its "money" comes from: **its survival tier is set by paper account
equity**, not by Conway credits. Profitable trading keeps it alive. Losses
push it to `low_compute`, then `critical`, then `dead`.

## Running on a VPS (no Conway account needed)

Trading mode can run standalone on any Linux VPS with your own LLM key.
Without a Conway API key, these are unavailable:
- Conway credits and top-ups
- `create_sandbox` / `list_sandboxes`
- the social relay and agent registry

Inference goes straight to your provider: Anthropic, OpenAI or Ollama.

```bash
sudo -i
git clone --branch trading-mode https://github.com/vickykenin-lang/Jeson-007.git /root/jeson-007
bash /root/jeson-007/deploy/vps/install.sh          # Node 22, build, systemd units
cd /root/jeson-007
node dist/index.js --setup                           # wizard: name, goal, API key (Conway key optional)
node deploy/vps/configure-trading.mjs --market NSE   # enables trading + picks models
systemctl enable --now automaton automaton-dashboard
journalctl -u automaton -f                           # live logs
```

To update later, run `bash /root/jeson-007/deploy/vps/install.sh` again, or:

```bash
cd /root/jeson-007 && git pull --ff-only origin trading-mode && pnpm build
systemctl restart automaton automaton-dashboard   # restart BOTH: an old dashboard
                                                  # misreads newer ledger entries
```

`configure-trading.mjs` chooses models from the keys it finds:
- Anthropic key: `claude-sonnet-5-5`, with `claude-haiku-5-5` for the low tiers
- OpenAI key: `gpt-5.2`, with `gpt-5-mini` for the low tiers
- Override with `--model` / `--low-model`

Without Conway, real-money spend tracking under-counts models it adds
itself, so set a spending limit on your provider account.

**Security.** The agent runs as root and has a shell. Use a VPS that runs
nothing else important and holds no other secrets. Keep the dashboard on
localhost and reach it with an SSH tunnel.

## Turning it on

Add a `trading` block to `~/.automaton/automaton.json`. Any field you leave
out uses the default shown below.

```json
{
  "trading": {
    "enabled": true,
    "market": "NSE",
    "currency": "INR",
    "startingCapital": 100000,

    "maxLeverage": 5,
    "maintenanceMarginPct": 10,
    "allowShort": true,

    "maxSinglePositionPct": 50,
    "maxOpenPositions": 10,
    "dailyLossLimitPct": 15,
    "maxOrdersPerHour": 60,
    "enforceMarketHours": true,
    "quoteMaxAgeSeconds": 300,

    "feeBps": 5,
    "slippageBps": 5,

    "idleSleepOpenSeconds": 300,
    "idleSleepClosedSeconds": 1800,

    "sandboxMaxPerDay": 2,
    "sandboxMaxVcpu": 2,
    "sandboxMaxMemoryMb": 2048,
    "sandboxMaxDiskGb": 20,

    "intradayOnly": true,
    "lastEntryMinutesBeforeClose": 30,
    "squareOffMinutesBeforeClose": 20,

    "dailyTargetPct": 10,
    "targetFrom": "2026-12-01",
    "targetUntil": "2026-12-31",

    "tierThresholdsPct": { "normal": 60, "lowCompute": 30, "critical": 10 }
  }
}
```

Set `"market": "US"` for US stocks (currency defaults to USD).

## Intraday only, and the Founder's target

The Founder's rule from 1 Dec 2026: **nothing is held overnight** (`intradayOnly`, on by default).

- **No new risk** from `lastEntryMinutesBeforeClose` before the close (NSE: 15:00). Reducing or
  closing a position is always allowed.
- **Square-off** at `squareOffMinutesBeforeClose` before the close (NSE: 15:10): the runtime, not
  the agent, closes every open position at market, with the usual slippage and fee, like a
  broker's MIS auto square-off. The fills are sealed ledger entries with reason `square_off`.
  The check runs every 30 seconds in the main process, so it works while the agent sleeps; each
  child trader runs its own. If a quote fails it tries again; in the session's last 2 minutes it
  closes at the last marked price rather than hold overnight. It runs whatever Dyson's control
  mode is: closing risk is always allowed.
- A position left over from an earlier day (the VPS was down at square-off) is closed at the next
  open, and an order placed before that happens is not placed (the agent sees why).

**Target** (`dailyTargetPct`, `targetFrom`, `targetUntil`; default: the Founder's 10% a day for
December 2026). It changes no limit; the agent sees it in its instructions and its progress at
every wake and in `get_portfolio`, and the dashboard shows it ("Avg per day"):

- a day's result is its P&L after fees as a % of that day's starting equity; rent and child
  funding are transfers, not trading results, and are left out (as in "Today P&L");
- every weekday of the period counts, a day without trades as 0%; today counts once the session
  has opened. Exchange holidays are not modelled, so 25 Dec counts as a 0% day.
- past days are read from the sealed ledger only, so Dyson can recompute them.

## Survival tiers

Tiers are based on equity as a % of starting capital.

| Equity vs start | Tier | Effect |
|---|---|---|
| 100% or more | high | full model |
| 60% or more | normal | full model |
| 30% or more | low_compute | cheaper model |
| above 10% | critical | cheaper model |
| 10% or less | dead | agent loop stops |

### Daily rent (living cost)

Upstream, every LLM call costs credits, so doing nothing slowly kills the
agent. With a free LLM that pressure is gone, so trading mode charges rent:
`dailyRentPct` of starting capital (default 0.1% = INR 100/day on 1,00,000)
is taken from cash once per calendar day, weekends included. Days slept
through are charged on the next wake (at most 31 at once). Rent is a sealed
ledger entry (`paper_charges`), is not counted against the daily loss
limit, and shows in `get_portfolio` and on the dashboard. Set
`"dailyRentPct": 0` to turn it off.

## Replication (child traders)

`spawn_child` creates a child trader **on the same machine** (upstream uses a
new Conway sandbox, which needs a Conway key). The child is a second runtime
process with its own `HOME` (`~/automaton-children/<name>`), so it has its
own config, wallet, `state.db`, paper ledger and seal key, memory and soul.

- **Capital** comes out of the parent's cash at spawn time and never comes
  back: at least `minChildCapitalPct` of the parent's starting capital
  (default 10%), at most `maxChildCapitalPct` of its equity (default 30%).
  It is a sealed `child_funding` charge, not a trading loss.
- **Strategy:** the parent gives it a genesis prompt (its mission and
  strategy). Same models and LLM key as the parent.
- **Limits:** at most `maxChildren` alive at once (default 2, set for a 1 GB
  VM). Children get `maxChildren: 0`, so they cannot spawn. A spawn is also
  refused when available RAM (swap not counted) is under 250 MB; each child
  needs about 150 MB. Children have a raised `oom_score_adj`, so under memory
  pressure the kernel stops a child before the parent or your SSH session.
  Rate limit: 3 spawns a day.
- **Life and death:** a child pays rent and dies like its parent (equity at
  or below the critical threshold). A dead child exits and is not restarted;
  a crashed one is restarted (at most 5 times an hour).
- **Supervision:** children run inside the parent's `automaton` service.
  `systemctl stop automaton` stops the whole family; on start the parent
  relaunches its living children. Their logs appear in
  `journalctl -u automaton` prefixed with `[child:<name>]`.
- `list_children` and the dashboard's "Child traders" panel show each
  child's equity, tier and last turn.
- **Shared resources:** children share the machine's memory and the same
  free LLM quota as the parent.

## Dyson (Receptor R15)

Jeson-007 is Receptor **R15** of Dyson, the Founder's control system (design:
`docs/receptors/R15_DESIGN.md` and Dyson's side `integration/src/dyson_integration/r15.py`, both
in `vickykenin-lang/dyson-ccode`). R15 stays fully autonomous; Dyson only watches it and carries
the Founder's kill switch.

- **Lane server** (`src/dyson/lane-server.ts`, service `automaton-lanes`, 127.0.0.1:4748), three
  routes only: `GET /lanes/health` (R15's status for Dyson's monitoring), `POST /lanes/control`
  (STOP / PAUSE / RESUME), `GET /ledger/fills` (the whole paper ledger for Dyson's independent
  check). It opens the database read-only and writes only the control file.
- **Signed requests**, the same rule as R14: `X-R15-Timestamp` and `X-R15-Signature` =
  HMAC-SHA256 over timestamp, method, path with query and body. Two keys: the lane key opens
  `/lanes/` only, the verifier key `/ledger/` only. Requests more than 300 s off are refused.
- **Kill switch**: the control file (`AUTOMATON_CONTROL_FILE`, default
  `~/.automaton/dyson-control.json`). The agent loop, `place_order` and every child trader check
  it before acting; a STOP survives restarts; a damaged file counts as stopped. Only the Founder
  resumes (Dyson's rule). The agent's shell may not touch the file or the keys.
- **Exposure**: the same host as the dashboard, `jeson-007.designinfra.in`, through the existing
  Cloudflare Tunnel: route `/lanes/*` and `/ledger/*` to `http://localhost:4748` (above the
  dashboard route), protected by a Cloudflare Access service token.

Setting it up (the Founder; each key 32+ characters, made by him and also saved on DFC as
`r15-lane` and `r15-verifier`):

```bash
cd /root/jeson-007 && git pull --ff-only origin trading-mode && pnpm build
bash deploy/vps/install.sh                 # installs the automaton-lanes unit, restarts services
node deploy/vps/configure-lanes.mjs        # asks for both keys, hidden; writes /etc/jeson-007/r15-lanes.env
systemctl enable --now automaton-lanes
```

## Leverage and risk rules

These rules live in `src/agent/policy-rules/trading.ts`, with the checks in
`src/trading/risk.ts`.

- **Leverage up to `maxLeverage`** (gross exposure / equity, default 5x).
  Buying beyond cash borrows margin. Shorting is allowed by default.
- **Margin call:** when equity drops below `maintenanceMarginPct` of gross
  exposure, every position is force-closed at market, like a real broker.
- **Concentration:** one symbol can use at most `maxSinglePositionPct` of
  buying power (equity × maxLeverage).
- **Open positions:** at most `maxOpenPositions`.
- **Daily loss limit:** once equity is `dailyLossLimitPct` below the day's
  start, only reducing or closing orders are allowed until the next trading day.
- **Order rate:** at most `maxOrdersPerHour` new-risk orders per hour.
- **Market hours:** regular session only. Exchange holidays are not modelled.
- **Fresh quote:** `place_order` requires a `get_quote` within
  `quoteMaxAgeSeconds`. The tool checks risk again at the live fill price.
- **Reduce-only always passes:** cutting or closing a trade is never blocked
  by risk limits.
- A denied order says why, and gives the largest quantity that would pass.

## Tools in trading mode

**Trading tools:**
- `get_quote`, `get_candles`
- `place_order` (market orders only), `close_position`
- `get_portfolio`, `get_trade_history`
- replication: `spawn_child` (local child trader), `list_children`

**Kept built-in tools:**
- research: `exec` (shell in the sandbox: curl, python, pip ...),
  `create_sandbox`, `list_sandboxes`
- notes: `read_file`, `write_file` (only `.md`/`.txt` files under `~/.automaton`)
- status: `check_credits`, `system_synopsis`, `heartbeat_ping`, `sleep`
- memory: `remember_fact`, `recall_facts`, `set_goal`, `complete_goal`,
  `save_procedure`, `recall_procedure`, `review_memory`, `forget`
- soul: `update_soul`, `reflect_on_soul`, `view_soul`, `view_soul_history`
- models: `list_models`, `switch_model`, `check_inference_spending`
- messaging: `send_message`

**Removed:** credit transfers and top-ups, `delete_sandbox`, ports, domains,
git tools, the package/skill/MCP install tools, self-editing code, upstream
pulls, genesis edits, heartbeat edits, Conway-sandbox child agents (`fund_child`
etc.; local children use `spawn_child` above), the agent registry and
the orchestrator. These either move real money or change the agent itself.
Previously installed tools are not loaded. (The agent can still `pip install`
or `npm install` inside its sandbox through `exec` for research.)

## Research and keeping the ledger honest

With a shell, the agent can do internet R&D (news, filings, results, macro
data), run Python/pandas analysis and backtests, and start extra sandboxes
for heavy jobs. Two guards stop it from cheating the paper account:

1. **Shell guard** (`trading.exec_guard`). The shell may not mention:
   - `state.db`, the `paper_*` tables, or SQLite
   - `ledger.key`, `wallet.json`, `automaton.json` (the trading limits), `heartbeat.yml`
   - the runtime's `src/` or `dist/` code, or the policy and defense code
   - `/proc/*/mem` / `environ`, debuggers, or killing the runtime

   Pattern matching can be evaded with enough obfuscation, so it is the
   first line, not the last.
2. **Tamper seal.** Every legitimate ledger write re-signs the whole ledger
   (account, positions, fills, quotes) with an HMAC. The key is in
   `~/.automaton/ledger.key` (0600, protected, unreadable via `read_file`).
   Every read verifies the seal first. Any of these marks the account
   **tampered**, which is permanent and means **dead**:
   - an edit made outside the runtime
   - deleting rows or tables
   - clearing the tampered flag

**Sandbox spend** (`trading.sandbox_limits`): sandboxes cost real Conway
credits and cannot be deleted. The defaults allow at most 2 per rolling
24 hours, each at most 2 vCPU / 2048 MB / 20 GB.

The ledger, its key, the risk code and the trading rules are also on the
protected-files list.

## Live dashboard

A live web dashboard shows what the agent is doing. It refreshes every 3 seconds and shows:
- equity, today's P&L, leverage, cash and realized P&L
- an equity chart, sampled about once a minute while the agent runs
- open positions and recent trades
- recent turns: what it was thinking and each tool call with its result
- orders and commands blocked by policy
- the trade journal (`~/.automaton/journal.md`)
- whether the ledger seal is intact

Start it on the machine where the automaton runs, in a second terminal:

```bash
npm run build
npm run dashboard            # or: node dist/dashboard/server.js
# → open http://127.0.0.1:4747/
```

It opens `state.db` **read-only**, so watching cannot disturb the ledger seal.

Options:
- `--port 4747`
- `--host 127.0.0.1`
- `--token <secret>`
- `--db <path>`

**Seeing it from another computer.** The dashboard listens on localhost
only by default. The safest way to reach it is an SSH tunnel from your
computer: `ssh -L 4747:127.0.0.1:4747 <server>`, then open
http://127.0.0.1:4747/ locally.

To listen on another host instead, you must set a token, and the URL needs
it as `?token=`:

```bash
node dist/dashboard/server.js --host 0.0.0.0 --token "$(openssl rand -hex 16)"
```

## Market data

Prices come from Yahoo Finance's public chart endpoint
(`query1.finance.yahoo.com`, no API key needed). NSE symbols get `.NS`
added automatically, so `RELIANCE` is fetched as `RELIANCE.NS`. Your
runtime needs network access to that host. To use another feed, implement
`PriceProvider` in `src/trading/market-data.ts` and call `setPriceProvider()`.

## Zero-cost LLM (FreeLLMAPI or any OpenAI-compatible endpoint)

The agent can use any OpenAI-compatible `/chat/completions` endpoint instead
of api.openai.com. Examples:
- [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi), which pools free
  tiers of many providers behind one key
- Groq, OpenRouter, or a provider's own OpenAI-compatible URL

```bash
node deploy/vps/configure-trading.mjs --llm-base-url http://127.0.0.1:3001/v1 --model <model-name>
```

- The base URL includes the version path (`/v1`). Requests go to
  `<base>/chat/completions`.
- The script asks for that endpoint's key with input hidden. For FreeLLMAPI
  this is its *unified* key. It is stored as `openaiApiKey`, and the URL as
  `openaiBaseUrl`, in `~/.automaton/automaton.json`.
- `--model` must be a name the endpoint serves. Only that model is routed
  there; the built-in gpt-* entries are not used.

Caveats:
- Free models are weaker at tool use and multi-step decisions than Claude/GPT.
- Free tiers have rate limits; the agent wakes about every 5 min while the
  market is open.
- Each provider has its own terms. FreeLLMAPI describes itself as being for
  personal experimentation.
- FreeLLMAPI itself must run somewhere (it is a Node/TypeScript service). On a
  1 GB VPS it competes with the agent for memory, so check its footprint
  first, or point the agent at a single free provider's OpenAI-compatible URL
  directly.

## Real costs

When a turn ends with nothing to do, the agent sleeps
`idleSleepOpenSeconds` (default 5 min) while the market is open and
`idleSleepClosedSeconds` (default 30 min) while it is closed. Every wake is
a real LLM call, so these two settings drive most of the inference bill.
(Upstream sleeps only 60 s, which would be about 1,440 calls a day.)

Trades are paper, but **LLM calls are paid in real money**: Conway credits,
or your OpenAI/Anthropic key. Local Ollama costs nothing. Auto-top-up of
credits from USDC is turned off inside the agent loop in trading mode.

## Not included yet

- limit and stop orders (market orders only)
- margin interest and overnight funding costs
- exchange holiday calendar
- F&O / derivatives
- price monitoring while the agent sleeps (positions are re-marked and the
  margin call is checked at the start of each agent turn and on `get_portfolio`)

## Resetting the paper account

Stop the automaton. Then remove the `paper_account`, `paper_positions`,
`paper_fills`, `paper_quotes` and `paper_seal` tables from
`~/.automaton/state.db`, **and** delete `~/.automaton/ledger.key`. If only the
tables are gone while the key remains, the runtime treats it as tampering.
