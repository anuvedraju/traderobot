# Telegram signals and fully automated trading

This plugin reads calls from up to 20 verified Telegram channels/supergroups, parses them, resolves the configured expiry against the existing Angel One instrument master, and prepares a BUY form. **Automation is disabled by default.** With automation disabled, nothing is placed on receipt and manual approval is unchanged. With automation enabled and reconciliation complete, the separate automation module evaluates each new proposal and submits eligible entries through the shared order controller.


## Architecture and automation implementation

The original system already separated REST routes/controllers, the broker feed,
trade store/strategy, Telegram parsing and manual proposal approval. Its SQLite
unique-message records, persistent state transitions, exact instrument resolver
and order controller are reused. Identified gaps were unattended-entry controls,
verified cancellation ownership, fresh exchange quote timestamps, durable restart
recovery and partial-fill accounting. The installed feed SDK recovery issues were
addressed in the earlier realtime refactor; that transport is retained.

Four modules communicate through explicit services/events:

- Manual trading: existing search and `/api/order/*` controller routes. Untagged
  manual requests never load the optional Telegram runtime.
- Telegram manual approval: `signalParser`, `SignalManager`, `SignalStore`,
  instrument resolver and authenticated Telegram socket room. A manual approval
  and automatic entry compete for the same SQLite proposal transition.
- Live trade management: `src/modules/trading`, shared trade store, feed and order
  reconciliation. Generic `entryIntent` events associate requested risk with a
  fast fill before its HTTP response. This layer imports no Telegram parser or
  automation switch. Stops, targets and trailing remain here.
- Fully automated trading: `src/liveTrading/automation/automatedTrading.js` serializes
  entry decisions; `entryDecision.js` holds price rules; `runtime.js` injects the
  existing broker session, quote service, order controller and recovery gate.
  Faults are contained to the proposal. A failed automation runtime does not
  prevent Telegram manual approval or the core trading modules from starting.

Every newly placed entry carries `execution_source`: `MANUAL`,
`TELEGRAM_APPROVED` or `TELEGRAM_AUTO`, separate from the legacy `order_source`
Traderobot/angelone attribution. Automatic broker entries have an exact unique
execution tag stored with their signal; cancellation requires tag, order ID,
BUY side, token and exchange to match. It never selects arbitrary pending orders.

### Backend-authoritative settings

Both clients have a dedicated **Fully Automated Trading** section. Existing
instrument expiry selectors and stop-loss amount are shared. `PUT /settings`
validates and persists these additional fields in the same SQLite database:

- `autoTradingEnabled`: false by default. The switch sends only this field and
  waits for backend confirmation. No Telegram restart is needed.
- `cancelPreviousAutoOrders`: false by default.
- `niftyMaxLateEntryPoints`, `bankniftyMaxLateEntryPoints`, and `sensexMaxLateEntryPoints`: independent finite 0–1000 option-premium points. Existing configurations inherit the previous shared `maxLateEntryPoints` value (default 2) for each instrument until saved separately. Zero is supported. These limits apply only to ABOVE entries, never ranges.
- `autoMaxSignalAgeSeconds`: defaults to 60; whole seconds 1–3600. The effective
  automatic age limit is the smaller of this value and the existing receiving
  freshness setting `maxSignalAgeSeconds`.
- `instrumentLots`: NIFTY/BANKNIFTY/SENSEX whole lots 1–1000, default 1 each.
  Quantity is these lots multiplied by the exact broker master lot size.
- `autoPriceProtection`: false by default; immediate eligible entries use a
  tick-aligned LIMIT ceiling when true, rather than an unprotected MARKET order.

Shared `niftyExpiry`, `bankniftyExpiry`, `sensexExpiry` and
`defaultStopLossAmount` retain their existing meaning. Expiries must be currently
available exact contracts. Missing settings/storage/readiness fail closed. A save
that awaits instrument lookup merges the latest persisted enable flag again,
so it cannot undo a concurrent disable. Settings/status events synchronize
sessions; the UI does not optimistically enable trading.

`GET /automation/status` returns enabled, ready and blockReason. The corresponding
socket event is `telegram:automationStatus`. `GET /automation/executions` exposes
recorded decisions. These routes are under `/api/plugins/telegram` with the same
API-key middleware and bounded request window as the existing plugin routes.

### Automated entry rules

After resolving the exact contract and verifying any required cancellation, the
worker fetches one FULL quote for its LTP and exchange feed timestamp. A missing,
invalid, future or older-than-two-second exchange timestamp blocks execution;
HTTP receipt time is not substituted for exchange freshness. Quote timeout is
1.5 seconds and the existing shared quote rate bound remains in effect.

ABOVE 150 with tolerance 2 uses the existing STOPLOSS_LIMIT mechanism at/below 150,
uses an immediate order at 151 or 152, and skips at 153 or above. Late tolerance
never applies to ranges. A range 400–410 uses an immediate order inside its inclusive
bounds, a STOPLOSS_LIMIT trigger at its lower valid tick when below the range,
and a LIMIT at its upper valid tick when above it. A below-range BUY LIMIT at the
upper bound would be marketable, so it is deliberately not used for automation.
Above-range limits wait for a pullback and never chase at market. Broker tick
rounding and rejections still apply. Price eligibility cannot guarantee market
fill price; protected limits can remain unfilled.

If cancellation is enabled, only prior unfilled auto BUY entries are candidates.
The broker order book is checked before cancellation and fetched again afterward.
Only an exact owned cancelled entry with confirmed zero fills permits replacement.
Partial/completed fills or unknown cancellation/ownership block that attempt;
protective exits and unrelated manual/approved orders are untouched. If disabled,
pending entries remain as they are. An unresolved prior submission blocks further
automatic entries even when cancellation is off.

The enabled switch, source membership, current configured expiry, proposal state,
signal age, settings snapshot, quote freshness, process lease and broker/feed
readiness are checked again immediately before the broker call. SQLite records
ORDER_SUBMITTING before the network call. There is no await between the last
switch check and invoking order placement. Requests already in flight continue
to be tracked when the switch is turned off. Edited/withdrawn queued signals are
invalidated before submission.

### Recovery, fills and observability

Startup restores saved trades only through broker order-book/position verification.
The automation gate stays closed until this succeeds. Interrupted automatic
submissions are reconciled by exact broker ID/tag; they are never blindly retried.
Unmatched outcomes remain unknown and block new entries. Old queued intentions
are not replayed. A tagged entry missing from the trade snapshot is adopted with
its persisted risk/source into the normal live-management store. Adoption and
late responses preserve tighter and manual stops.

Partial BUY/SELL counters are cumulative/idempotent. Only filled inventory is
managed; partial exits leave residual inventory running. Closing a partial entry
first cancels and verifies its remaining BUY. Close intents are flushed to the
snapshot before broker submission. Unowned or ambiguous broker exposure is visible
read-only with a reconciliation warning, without inventing a stop-loss policy.
Known attributable remaining quantities retain their existing stop management.

SQLite transition/audit records contain source message/parsed signal, proposal,
received/processed/submitted times, quote, decision, broker result and failure
reason. Fill updates record actual average price/quantity and slippage from the
eligibility LTP. Submission is never labelled a confirmed fill. Existing explicit
proposal deletion retains its earlier retention semantics and may remove detailed
proposal audit after terminal states; active/unknown records cannot be deleted.

### Files and verification

New backend files: `src/modules/automation/{settings,entryDecision,brokerState,
quoteTime,automatedTrading,runtime}.js`, `src/liveTrading/services/tradingRecovery.js` and tests
`test-automated-trading.cjs`, `test-automation-adoption.cjs`, `test-entry-intent.cjs`,
`test-trading-recovery.cjs`, `test-partial-fills.cjs`, `test-close-durability.cjs`.
Modified backend files: plugin config/validator/parser/manager/store/routes/socket/
index/quote service; orderController; tradeManager; trading lifecycle/actions/close
executor; shared trade store; orderReconciliation; server startup; existing quote
and startup-isolation tests. The existing public REST paths remain valid.

Web changes are in `src/plugins/telegramSignals`: FullyAutomatedSettings and tests,
API/hook/SignalCard/TelegramSignals and documentation. Mobile adds AutomationSettings
and validation plus plugin types/API/store/settings/proposal card changes, Dashboard
status, automation tests/runner. Both positions screens show read-only recovery
exposure and known partial-fill details. See each repository diff for exact lines.

From the parent workspace run `node scripts/verify.cjs`: backend regressions,
shared client contract fixtures, web tests and production build, mobile tests and
TypeScript checking. Automation tests use mocked broker responses and in-memory or
temporary databases. They cover enable/disable races, ABOVE and range boundaries,
source edits/removal, expiry changes, stale quotes, concurrent manual/auto claims,
cancellation/fill uncertainty, broker timeouts, durable dedup/restart, fast-fill
risk adoption, recovery and existing live-management characterization.

### Enabling and testing

1. Run the offline verification command above; do not use live credentials in a
   test runner. Keep the automation switch disabled while reviewing settings.
2. Deploy backend/web/mobile together with persistent database/snapshot storage.
   Configure Telegram receiving, membership, per-instrument expiry/lots, shared
   stop-loss and freshness. Check the displayed effective enabled flag and readiness.
3. Exercise broker-specific acceptance, partial fills, recovery and mobile behavior
   in a separate paper/mock environment before live use. This application does not
   add a paper/live account selector or claim that a test flag redirects SmartAPI.
4. Only after those checks, explicitly enable the frontend switch. Its confirmed
   state persists across restart; future eligible signals run without a frontend.
   Disable sends an immediate flag-only update; existing positions continue.

Remaining limits: no live broker, exchange or installed-device certification was
performed. Broker order-type restrictions, liquidity, network outages and gaps can
prevent desired fills; optional limit ceilings can prevent fills entirely. Existing
stops remain application-side; no new broker-protective orders were added because
coordinating them with the existing exit engine requires separate broker-specific
execution policy. Unknown outcomes/ambiguous aggregate inventory require operator
review. One SQLite lease protects Telegram execution; this does not make separate
backend databases or multi-process manual-order execution exactly-once. Preserve
backups and do not erase uncertain execution records to force retries.

## Manual workflow (automation disabled)

1. Configure the Telegram account, verified numeric source IDs and separate NIFTY/BANKNIFTY/SENSEX expiry selectors. Enable receiving and save settings.
2. A fresh call appears with the exact contract, symbol token, exchange, lot size, tick size and existing Traderobot order fields already filled.
3. View live LTP ticks on the proposal and edit **lots** and **stop-loss amount** (default ₹2,000 total rupees per trade). The SL in the Telegram message is ignored. Zero stop-loss is accepted as in the existing app.
4. Click **Place BUY order** for the signal-based order, or explicitly click **Buy at market** for immediate MARKET placement. The browser posts the exact body to **`POST /api/order/place`**, using the shared API client and existing API-key authentication.
5. Traderobot's existing `orderController.placeOrder`, SmartAPI client, `addTrade`, order WebSocket/reconciliation and trade manager handle the placed order and its risk/SL/trailing/P&L lifecycle.

The manual approval path does not add quote, margin or price-eligibility checks. The separate automated path below requires a fresh quote and validates its own lot/validity settings. Neither adds a second live position-management strategy. Retired plugin risk settings and kill-switch values are ignored/removed when reading settings. The previous execution-adapter gate and separate approval endpoint have been removed. The existing Traderobot broker/order restrictions still apply naturally through its normal placement path.

## Exact order format

Example generated request (illustrative contract values; real tokens/lots/ticks always come from the broker master):

```json
{
  "tradingsymbol": "<verified broker symbol>",
  "symboltoken": "<verified broker token>",
  "exchange": "NFO",
  "transactiontype": "BUY",
  "ordertype": "STOPLOSS_LIMIT",
  "producttype": "INTRADAY",
  "variety": "STOPLOSS",
  "duration": "DAY",
  "quantity": 25,
  "price": 150.05,
  "triggerprice": 150,
  "stoploss": 2000
}
```

`BUY ABOVE 150` uses the existing order form's `STOPLOSS_LIMIT`/`STOPLOSS` convention: trigger at the next valid broker tick at/above 150, buy limit one broker tick higher. The order is submitted on the click and the broker handles its trigger; the plugin does not wait for a local price crossing. If the broker rejects a trigger/contract/order type, the existing API returns that rejection. It does not silently convert the order to market.

`BUY 280-290` uses `LIMIT`/`NORMAL`, trigger 0 and the highest valid tick at/below 290. This is a normal buy limit request, exactly as in the main order form. It **does not enforce 280 as a lower execution bound**: a broker BUY limit may fill at any better price. The plugin does not monitor the range or change existing broker semantics.

`stoploss` is Traderobot's total rupee management amount; it is not the option's premium stop price and is not sent as a new broker-protected exit order by the plugin. Only quantity (lots × verified lot size) and this amount are editable inputs. The explicit **Buy at market** button switches the request to `ordertype: MARKET`, `variety: NORMAL`, `price: 0`, `triggerprice: 0`. The backend accepts only the complete canonical market variant, never a partly converted stop/limit request. Contract, BUY side, product and duration must still match the prepared form. The browser attaches `x-telegram-signal-id` and `x-telegram-proposal-id` headers for persistent duplicate-click protection; these are not added to the body.

## Live ticks and optional market BUY

Each unsubmitted proposal subscribes to its verified symbol token/exchange on the existing shared frontend socket, using the existing `subscribe`, `unsubscribe` and `tick` events. SmartAPI paise values are converted to rupees using the same convention as the main order form. Incoming token/exchange must match. The card shows LTP, last local tick-receipt time, and Waiting/Live/Disconnected/Stale status. A tick is marked stale after ten seconds without an update. Reconnect restores the subscription. Filled/submitted/rejected/unmounted cards release only their own consumer subscription; other proposals, main panels and existing live trades retain their feeds.

Ticks are display-only: they do not switch the signal order type or add any plugin price/risk gating. **Buy at market** works through the same `/api/order/place` path and the same persistent duplicate-click claim as normal placement. It submits immediately on the user's click, with current lots/SL, MARKET/NORMAL and both price fields zero. The displayed tick is a reference, not a guaranteed execution price. Existing already-submitted orders continue to be managed through Traderobot's normal order controls; this button is for unsubmitted proposals.

## Placement reliability and existing app boundary

The existing `/api/order/place` route dispatches ordinary untagged manual orders directly to the original controller. For a tagged Telegram form it checks the current proposal, configured source, original expiry snapshot, exact current contract, integer lots, nonnegative SL, freshness and matching order fields. It atomically records `APPROVED` then `ORDER_SUBMITTING` **before calling the same original controller once**. This validation is form integrity/deduplication, not a second trading risk system.

A successful broker order ID is recorded as `ORDER_SUBMITTED`; the main trade store is observed for later fill/rejection/cancellation status. The manual form never manages positions or submits a second order after timeout. Automated recovery may adopt an exactly matched tagged broker entry into the same shared trade store; it never resubmits that request. Ambiguous outcomes remain `EXECUTION_UNKNOWN`; inspect Traderobot's order book before attempting any separate manual order. A restart never resubmits an old request. Existing submitted orders/trades continue when Telegram is disabled or fails.

Reject hides the proposal immediately and on reconnect; its record/audit remains for duplicate prevention. **Delete proposal** additionally removes its database row and detailed audit history through authenticated `DELETE /api/plugins/telegram/signals/:id`. Only a minimal deleted-message marker and deletion audit entry remain, so the same Telegram chat/message ID cannot recreate the deleted call after a restart. Deletion is idempotent and broadcasts `telegram:signalDeleted` to other clients. It is permitted for unsubmitted proposals and known terminal states (including FILLED); active/submitting/partial/uncertain order records are protected. Deleting a filled proposal leaves the separate Traderobot trade record and position management untouched. Old proposals using the previous local-entry/risk model require **Refresh order details** to obtain the new version-2 Traderobot body. Send a new call if the old message is stale. No expiry is silently retargeted. Edited/deleted pending calls are invalidated.

## Backend configuration and Telegram login

Use Node 20 and `npm ci`. Dependencies are GramJS (`telegram`, requested MTProto client) and `better-sqlite3`. API credentials come from https://my.telegram.org/apps. Keep them on the backend:

```
TELEGRAM_API_ID=<API ID>
TELEGRAM_API_HASH=<private API hash>
TELEGRAM_CHANNEL_ID=-1001234567890
TELEGRAM_SESSION_FILE=/var/lib/traderobot/telegram.session
TELEGRAM_DATABASE_FILE=/var/lib/traderobot/telegram-signals.sqlite
FRONTEND_API_AUTH_KEY=<existing app API key>
TELEGRAM_SETUP_ADMIN_KEY=<strong random setup password, at least 24 characters>
TELEGRAM_SETUP_ALLOWED_ORIGIN=https://your-dashboard.example.com
```

For local development, use a writable local session location such as `<backend>/var/telegram.session` and `TELEGRAM_SETUP_ALLOWED_ORIGIN=http://localhost:3000` (no trailing slash). The dashboard's existing `REACT_APP_BACKEND_API_KEY` must match the backend API key. Never put Telegram credentials or the setup password in a `REACT_APP_*` variable.

In **Telegram Account Setup**, enter the setup password, unlock, enter your phone with country code, then the Telegram code and optional 2FA password. Disable receiving while changing the account session. Only a confirmed login is saved to the backend, with file mode 600. Replacing a saved session requires explicit consent. A lost response is checked by challenge ID; session contents never reach the browser. Alternatively run `node src/common/telegram/setupTelegram.cjs` in a private backend terminal.

Setup endpoints require both the existing API key and a separately entered `x-telegram-setup-key`, an allowed browser origin, and HTTPS in production. Local HTTP is permitted only for local browser/backend connections. Nginx on the same host should proxy over loopback and set `X-Forwarded-Proto`. For a separate trusted TLS proxy/ALB set `TELEGRAM_SETUP_TRUST_PROXY=true` only after restricting the Node backend port to that proxy. Use the exact origin without a trailing slash. Do not log authentication request bodies or secret headers in proxy/APM tooling.

Challenges expire after five minutes; starts are limited to three per ten minutes and wrong code/password attempts to five per challenge. Setup errors are sanitized, inputs are transient browser state, and the backend file must be in a service-owned writable persistent directory. Telegram API reference: https://gram.js.org/getting-started/authorization.

## Source and parsing

Source IDs are numeric `-100…` channel/supergroup IDs, verified against account dialogs (first 500). Your account must belong to the source. Small legacy groups are unsupported because deletion events do not reliably identify their chat. Self-sent and incoming posts are both accepted, only from the configured source. No old-message backlog is fetched. Freshness defaults to 60 seconds and can be configured up to 3600 seconds.

Deterministic parser examples:

```
Buy NIFTY 26000 CE above 150
SL 135
Target 170/190+

Buy SENSEX 85000 PE
280-290
Target 320/350
```

SL and targets are optional/audit-only; the configured Traderobot stop-loss amount applies. `BUY NIFTY 24500 CE ABOVE 150` and `BUY SENSEX 82300 PE BETWEEN 400–410` are accepted. Missing or ambiguous entry, strike or option type fails parsing; fields are not guessed. Only a complete single BUY call is accepted (ABOVE price or price range, followed by SL and/or increasing slash-separated targets, with optional trailing +). Nonmatching chatter is ignored before database insertion. Previously stored nonmatching messages are hidden from proposal snapshots. Instrument lookup requires a unique exact underlying/strike/type/expiry match, NFO for NIFTY/BANKNIFTY or BFO for SENSEX, and dynamic valid lot/tick metadata. Expiry dates are selected independently from verified available instruments and snapshot into each form.

## Isolation, persistence and lifecycle

GramJS listener and login run in child processes. A Telegram library background exception, unhandled rejection or exit stops that worker rather than the broker process. Workers receive no broker credentials. APIs/socket callbacks/startup are guarded; the frontend has a Telegram-only error boundary. No global exception suppression is installed. Core settings/form persistence remain in the main backend; host-wide failures are outside this isolation boundary.

SQLite uses WAL, FULL synchronization, unique `(chat,message)` records, atomic state transitions and audit history. A lease allows only one backend process to run the listener for this database. Restart waits up to 32 seconds for a crashed process's 30-second lease. During startup the authenticated gateway returns retryable 503 and the frontend retries. Do not run separate database copies behind a load balancer or SQLite on NFS. Use one backend service with persistent EBS/session/database storage and private backups.

`initialize({app,io,instrumentService?,database?})`, `enable()`, `disable()`, `getStatus()` and process-final `shutdown()` reuse the single Express app and Socket.IO server. No duplicate broker client or trade manager exists. Socket notifications synchronize forms and reconnect snapshots in the private authenticated room.

REST under `/api/plugins/telegram`: GET `settings`, `status`, `expiries`, `signals`, `signals/:id`; PUT `settings`; POST `signals/:id/reject`, `revalidate`, `prepare` (optional `lots`, `stopLossAmount`). BUY submission uses `/api/order/place`, not a plugin approval endpoint. All routes use the existing frontend API-key authentication; setup adds its administrator password/origin/HTTPS requirements.

## Troubleshooting and verification

- Startup 404: restart the updated backend and check the dashboard backend URL. The gateway now reports a clear 503 for plugin startup failure; a restart lease can take about 32 seconds.
- Listener Error: verify session permissions, source ID and account membership; reconnect and refresh a fresh call. The numeric source filter is resolved before subscription, avoiding GramJS's `[object Object]` entity crash.
- Active Telegram session but login error: Telegram authorization and saving the local file are separate. Check session directory permissions; do not use an unwritable system path for local development.
- Old risk errors: refresh the old proposal or send a fresh call after updating. There are no plugin max-risk/SL-buffer checks in the new path.
- Unknown placement: check Traderobot's existing orders; do not retry blindly or delete the database.

Backend `npm test` mocks Telegram and Angel One. Tests call the real existing order controller with a mocked broker and verify exact BUY bodies, pending trade creation/SL transfer, duplicate-click exclusion, timeouts, rejection, source/expiry checks and process isolation. No real broker order is used in tests. Dashboard: `CI=true npm test -- --watchAll=false --runInBand --watchman=false`, then `npm run build`.

## Multiple sources and notification orders

Settings accept `telegramChannelIds`, an array of up to 20 distinct numeric IDs starting -100. Existing `telegramChannelId` settings migrate automatically and remain a first-source compatibility alias. `TELEGRAM_CHANNEL_IDS` supports comma-separated defaults. One Telegram connection subscribes to all verified sources, with source-scoped edit/delete invalidation. Removing a source blocks its pending forms. BANKNIFTY uses `bankniftyExpiry` and exact NFO contracts.

Mobile settings provide Add group/Remove controls; dashboard settings accept one ID per line. Each configured group must be accessible to the connected Telegram account.

Push alerts include signal entry, prepared order price, lots, quantity, stop-loss amount and a timestamped broker LTP snapshot (or LTP unavailable). Quote retrieval is bounded and does not block ingestion or change an order. Only ready version-2 forms receive the `proposal-orders` notification category. Its Place order and Buy at market buttons open the app and submit through the same authenticated `/api/order/place` endpoint after checking the latest proposal ID/status. They use the server-prepared lots and SL amount; tapping the notification body only opens review. The backend continues to enforce freshness, source membership, exact form/contract matching and the atomic submission claim. Orders are never retried automatically by the notification handler.

Install a new mobile build and open it once to register notification categories; deploy the backend changes together. Verify expanded notification actions, price snapshots, foreground/background/cold-start launches and order results on a physical device.
