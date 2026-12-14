# Paper trading

The web Paper trading dashboard and mobile Paper tab use only `/api/paper/*`.
Start the backend normally. Paper trading is disabled initially. Enable paper
entries in this dashboard, select an exact unexpired option contract, wait for a
fresh market tick, and submit a virtual order. Live controls continue to use their
existing routes; enabling paper never redirects a live BUY button.

## Architecture and boundaries

- `engine.js`: deterministic, synchronous ledger and virtual order matching;
  imports only the execution interface and the existing pure position strategy.
  It has no broker client, live trade store, or live execution emitter.
- `storage.js`: exclusive process lock, atomically replaced/fsynced JSON ledger.
  Orders, fills, capital, reservations, signal deduplication and logs commit
  together. A storage failure stops execution. Invalid snapshots fail closed.
- `runtime.js`: consumes Angel One SNAP_QUOTE ticks and read-only instrument
  metadata. It subscribes in mode 3, separately from live mode-1 subscriptions.
  The official market packet parser exposes best bid/ask and quantities.
- `routes.js`: API-key protected paper-only endpoints. Every read and mutation requires
  `x-execution-mode: PAPER` or body `execution_mode: PAPER`; conflicting tags are rejected. Contract metadata is resolved on the server.
- `../modules/execution/interface.js`: explicit mode-specific place/modify/cancel
  adapters. Failures cannot fall through to another execution mode.
- Live HTTP controllers/routes, live store, live socket actions and broker order
  lifecycle reject paper modes and identities. Live order, position, trade-history and Telegram signal/settings APIs require
  `x-execution-mode: LIVE` or body `execution_mode: LIVE`. Missing and conflicting
  tags are rejected before handlers run. New live state has `execution_mode: LIVE`.

Paper positions and orders have separate `PAPER-P-` and `PAPER-O-` IDs. Users
cannot change identities, contracts, side, quantity or execution mode of an
existing order. Pending entry limit/trigger prices can be modified; changing lots
requires cancellation and a new intent. Position risk controls allow manual SL,
profit pullback floor, 50%/70% trailing and first-peak auto-close selection.
Percentage trailing starts disabled, matching live entries; only an explicit
target selection enables it. Startup clears the old implicit 50% target on open
positions and pending orders, preserving explicit targets and historical rows.

## Matching and account model

Long NFO/BFO index-option and stock-option BUY entries support MARKET, LIMIT, STOPLOSS_LIMIT and
STOPLOSS_MARKET. Triggered entries remain triggered through pullbacks. Matching
waits for configured latency and a subsequent fresh tick; it never fills from
historical prices at placement or after reconnect. Prices use ask for BUY and bid
for SELL, adverse configured slippage, and adverse tick rounding. A limit price is
never violated. Displayed quantity is shared across all virtual orders on a tick,
with whole-lot partial fills. Empty displayed depth permits no fill. Without depth,
configurable synthetic spread and per-tick lot participation are used and logged
as estimates. Duplicate/out-of-order sequence updates cannot refill an order.

This is full-premium simulation, without short selling or leveraged margin.
Available cash deducts premium and estimated charges; pending BUY orders reserve
capital. Actual fill prices are checked against capital again. Charges use one
setting, `flatChargePerOrder`, defaulting to ₹38 for each executed BUY or SELL
order. The first nonzero fill incurs the fee; later partial fills incur no further
fee. Unfilled cancellations and rejections incur no charge. New orders snapshot
the configured amount. Historical fill charges are preserved on restart, and old
fee-component settings remain readable for snapshot compatibility but no longer
contribute fees. Account P&L includes charges; position strategy uses gross P&L.


Entry conditions reuse `decideEntry` and exact Telegram proposals. Position exits
reuse `createPositionStrategy` through paper-only dependency injection, including
existing total-rupee stops, peak exits, profit floors and percent trailing.
Paper trading has no stop-loss cooldown: new entries are allowed immediately
after a stop-loss, including when an older snapshot contains a cooldown deadline.
Stop-losses trigger exit intentions; fills on subsequent ticks may gap beyond the
stop. An exit cancels any unfilled entry remainder. Repeated exits share a single
pending virtual SELL. Disabling paper entries cancels pending BUY remainders while
retaining the management of existing virtual positions and pending SELL exits.

## Telegram and automation

The existing authenticated Telegram receiver supplies parsed signals, without
changing live approval states. Paper signals, deduplication keys and execution
records are persisted independently. Paper automation, lots, stop amount, expiry,
late-entry tolerance, signal age, price protection and previous-order cancellation
are independent of live automation settings. Paper entries are disabled by default.

Configure Telegram receiving/sources using the existing Telegram settings. Live
and paper share this receiver and its source universe. Paper automation does not
independently log into Telegram. Manual paper execution uses the shared live proposal card: lots, stop-loss,
LTP, contract/trigger details, Place BUY order and Buy at market. The paper-only
execute endpoint accepts `mode` (`SIGNAL` or `MARKET`), `lots`, `stoploss`, and
`proposalId`; instrument identity and trigger prices are built on the server.
Prepare, reject and delete routes are mode-tagged; deleting a proposal retains a
tombstone so receiver replay cannot resurrect it. Active orders cannot be deleted. Source edits/deletions cancel unfilled virtual entries. No quote or
resolver error can invoke live execution. Disable/settings changes racing an
asynchronous contract lookup are rechecked before committing a paper order.

## Persistence, reset and operations

Runtime state is `traderobot/var/paperTrading/state.json`, excluded by the existing
`var/` ignore rule. Back up this file while stopped. One backend process owns the
paper account; a live owner prevents another paper writer. A stale PID lock is
reclaimed only after proving the old process no longer exists. PID ambiguity or
snapshot corruption requires operator review; never silently reset data.

Paper entries support INTRADAY and CARRYFORWARD long option positions. The
paper-only default position type applies to Telegram approvals/automation and can
be overridden in the manual desktop/mobile order form. Existing untagged rows
are treated as intraday. At 15:25 IST the backend cancels unfilled intraday BUY
remainders and queues market exits for intraday inventory. Carry-forward positions
are unaffected. Intraday entries are rejected after the cutoff. If the backend or
feed is offline, no artificial fill is booked; overdue exits await fresh ticks.

Same-day PM2 restarts preserve trade history. On a later IST date's startup,
completed older history and expired pending entries are removed from the visible
ledger, while running/closing positions and their backing entry/exit orders remain.
Cash, settings, accumulated charges and replay tombstones survive cleanup. Today's
records remain visible even on an afternoon restart. Unfilled DAY orders do not
carry into another session. Quotes are discarded on restart and execution waits
for fresh market data. There is no expiry settlement or full broker account model;
expired carry-forward options require a separate settlement implementation.

Capital changes and history deletion require typing `RESET PAPER TRADING` in the
reset section. Close all virtual positions and cancel pending entries first. Reset
clears virtual order/position history and changes capital; audit records and signal
idempotency tombstones remain to prevent replay. It never touches live history.
The API exposes the latest 200 audit records; the snapshot retains the full log.

## Verification

Run with the Node version matching the installed native dependencies (Node 20 in
this workspace):

```
node scripts/test-paper-trading.cjs
node scripts/test-paper-runtime.cjs
node scripts/run-tests.cjs
```

Web: `CI=true npm test -- --watchAll=false --watchman=false --runInBand` and
`npm run build`. Mobile: `npm run typecheck` and `npm test` (includes production
paper-screen handler checks).

Remaining limits: no exchange queue-position model, full-depth sweep, exact tax
rounding, portfolio/SPAN margin, independent Telegram receiver, or distributed
paper ledger. Long index and stock options are supported; futures and short entries are excluded. Idle contract-preview subscriptions expire after five minutes; up to 100 paper
contracts may be watched concurrently. Live mode-1 subscriptions are unaffected. No real broker order
is needed for tests; real-session market-data and device visual smoke testing are
still required before relying on the simulator for comparisons with live results.

## Client synchronization and rollout

Desktop and mobile API clients tag requests using fixed endpoint ownership, never
current screen state. A foreign body/header tag aborts the request locally; the
backend independently validates the same boundary. Paper settings and virtual
account state synchronize through revisioned paper snapshots. Live Telegram
settings synchronize through confirmed saves and settings events, with stale
responses ignored. Settings are independent per mode; simultaneous edits to the
same settings remain last-save-wins. Telegram account setup and read-only market
metadata remain shared infrastructure, not execution APIs.

Deploy the updated backend, desktop bundle and mobile client together. Older
clients without mode tags receive HTTP 400 from guarded APIs; there is no legacy
fallback to live execution. This mode tag is an isolation guard, not a substitute
for API-key authentication.

Paper settings also provide Clear completed history (`POST /api/paper/history/clear`).
It removes completed trades and logs while retaining active orders, running/closing
positions and their backing records. Cash, capital, settings, accumulated charges
and replay keys remain unchanged. It does not call the full account reset.

Paper contract search/validation lives in `contracts.js` and admits NSE/BSE cash equities and unexpired
OPTIDX/OPTSTK contracts. Stock options use broker-provided lots and tick sizes.
This does not extend the index-only Telegram parser/resolver or live execution.

Cash equities use share quantities (lot size 1), broker tick sizes and NSE/BSE
mode-3 ticks. Index benchmarks (AMXIDX), futures, debt/fund series and short sells
are not treated as purchasable equities. Search computes the IST date once per
request and prioritizes exact underlying names before limiting results.

In paper manual trailing mode, the automatic ₹950 profit floor after a ₹1,500
peak and automatic stop-loss tightening are disabled. Explicit stop-loss and
take-profit amounts and selected percentage trailing remain active. Live strategy
defaults are unchanged. Switching to manual removes an inherited automatic ₹950
floor while preserving explicitly configured profit floors.
