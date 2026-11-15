# Telegram Trade Signals — prefilled Traderobot BUY forms

This plugin reads calls from up to 20 verified Telegram channels/supergroups, parses them, resolves the configured expiry against the existing Angel One instrument master, and prepares a BUY form. **It is a placement shortcut, not a second risk or trade-management system.** Nothing is placed on message receipt.

## User workflow

1. Configure the Telegram account, verified numeric source IDs and separate NIFTY/BANKNIFTY/SENSEX expiry selectors. Enable receiving and save settings.
2. A fresh call appears with the exact contract, symbol token, exchange, lot size, tick size and existing Traderobot order fields already filled.
3. View live LTP ticks on the proposal and edit **lots** and **stop-loss amount** (default ₹2,000 total rupees per trade). The SL in the Telegram message is ignored. Zero stop-loss is accepted as in the existing app.
4. Click **Place BUY order** for the signal-based order, or explicitly click **Buy at market** for immediate MARKET placement. The browser posts the exact body to **`POST /api/order/place`**, using the shared API client and existing API-key authentication.
5. Traderobot's existing `orderController.placeOrder`, SmartAPI client, `addTrade`, order WebSocket/reconciliation and trade manager handle the placed order and its risk/SL/trailing/P&L lifecycle.

The plugin does **not** estimate risk, impose max-risk/max-lot limits, add cost/slippage buffers, gate orders on quotes/depth, check margin or monitor entry triggers. Retired plugin risk settings and kill-switch values are ignored/removed when reading settings. The previous execution-adapter gate and separate approval endpoint have been removed. The existing Traderobot broker/order restrictions still apply naturally through its normal placement path.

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

A successful broker order ID is recorded as `ORDER_SUBMITTED`; the main trade store is observed for later fill/rejection/cancellation status. The plugin never calls `addTrade` itself, manages positions or submits a second order after timeout. Ambiguous outcomes remain `EXECUTION_UNKNOWN`; inspect Traderobot's order book before attempting any separate manual order. A restart never resubmits an old request. Existing submitted orders/trades continue when Telegram is disabled or fails.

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

In **Telegram Account Setup**, enter the setup password, unlock, enter your phone with country code, then the Telegram code and optional 2FA password. Disable receiving while changing the account session. Only a confirmed login is saved to the backend, with file mode 600. Replacing a saved session requires explicit consent. A lost response is checked by challenge ID; session contents never reach the browser. Alternatively run `node src/plugins/telegramSignals/setupTelegram.cjs` in a private backend terminal.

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

SL is optional/audit-only when targets are provided; targets are optional when SL is provided. Missing or ambiguous entry, strike or option type fails parsing; fields are not guessed. Only a complete single BUY call is accepted (ABOVE price or price range, followed by SL and/or increasing slash-separated targets, with optional trailing +). Nonmatching chatter is ignored before database insertion. Previously stored nonmatching messages are hidden from proposal snapshots. Instrument lookup requires a unique exact underlying/strike/type/expiry match, NFO for NIFTY/BANKNIFTY or BFO for SENSEX, and dynamic valid lot/tick metadata. Expiry dates are selected independently from verified available instruments and snapshot into each form.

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
