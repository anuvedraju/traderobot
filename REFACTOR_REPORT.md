# TradeRobot refactor and verification

Date: 12 November 2026. Backend baseline: `eb31f6994f54f160009262a5b836635362d27357`.

## Manual stop-loss precedence update (13 November 2026)

This user-approved rule change supersedes earlier descriptions of the 850 reset:

- Above peak PnL 850, automatically tighten a stop larger than 800 to 800. It
  remains a loss boundary of **-800**, not a positive-profit floor.
- Do not widen an already tighter entry stop (450, 10 or 0) to 800.
- A frontend SL selection is marked `stop_loss_manual: true` and remains
  authoritative over the 850 rule, including on subsequent higher peaks and a
  late order-submission response. All existing SL buttons use that precedence.
- Added a 0 button to both clients while retaining 10, 450 and 800. Zero means
  exit at gross PnL <= 0 (before fees), not disable protection. Zero survives
  backend storage, entry payload parsing and client exit-payload construction.
- The >1800 BFO/NFO auto-exit and other exit rules remain in effect. This change
  does not guarantee broker acceptance, fills at the boundary, restart recovery
  or protection during missing ticks; the earlier MARKET execution gap remains.

The new regression failed before implementation because a manual 450 was reset
to 800. It now covers both exchanges, exact break-even and -450 triggers, later
peaks, tighter entry stops, all manual buttons and late-response preservation.
Original replay fixtures are retained. A new approved-rule fixture covers zero
SL and the changed reset behavior; unaffected scenarios are also compared with
the original fixture after excluding redundant 800 reset writes. This is an
intentional behavior change, not a claim of identical old strategy behavior.

Validation: 15 backend scripts, nine web tests, web production build and both
mobile handler/realtime checks pass. Mobile typechecking still reports the same
six existing template/dependency errors. Android/iOS JavaScript export is checked
separately; no installed-device or live-broker verification was performed. No
deployment or live order was performed.

## Eight-condition verification (12 November 2026)

**Result: the defined offline paths pass; unconditional real-market reliability is
not established.** The broker still decides order acceptance and fills. No live
broker request, trade, cancellation, setting change or deployment was performed.

1. **Stop loss:** tested exact equality and a gap below the stop for BFO/NFO.
   The condition is `profit_loss <= -stop_loss`, with SL a positive total-position
   rupee amount. It submits SELL/MARKET once, remains closing pending confirmation,
   and becomes closed only on the broker fill. This is not a broker-held stop.
2. **Frontend market close:** tested production socket handler through actual
   close execution and broker inventory validation. Eight simultaneous button
   requests for one entry yield one mocked broker submission. Actual web/mobile
   event handlers send the selected entry ID and refuse disconnected actions.
3. **1800 auto-exit:** tested PnL 1800 with no exit, then 1800.10 with one exit.
   Existing rule is strictly `highest_profit > 1800`, not `>=1800`, for both BFO
   and NFO. The trigger submits MARKET; broker acceptance is not guaranteed.
4. **850 stop reset:** tested no reset at peak 850 and reset to 800 above 850.
   Existing rule uses peak PnL and excludes an SL already equal to 10. The later
   1800 peak rule can set SL back to 10 and request an exit. These exceptions and
   boundaries were preserved, not silently changed to an unconditional reset.
5. **Angel One imports:** repeated completed external BUY events create one
   running entry, preserve broker fill data, attribute `angelone`, and do not
   automatically unwind. That entry obeys frontend settings and normal tick
   management. Orders missed while disconnected or before startup are still not
   comprehensively recovered. Partial-entry management is not certified.
6. **Frontend SL/percentage updates:** tested 10/450/800 and 50/70%, plus a
   percentage pullback causing an exit. Web/mobile tests execute production
   handlers and verify the payloads, including take-profit. An optional `orderid`
   now selects the exact entry; legacy token-only messages still work when one
   active entry matches. Ambiguous actions are rejected with `tradeActionError`
   rather than updating or closing an arbitrary entry; updated clients show it.
7. **Sell-order updates:** tests exposed and fixed dropped updates while closing,
   replaced sibling sells, and wrong-parent association. Tracked sells now accept
   modifications in running/closing states, retain distinct child IDs, preserve
   cancellation, and ignore late pending messages after terminal status. New
   frontend exit payloads include optional `entry_orderid`, validated by the
   backend and consumed locally; it is not forwarded to the broker. External
   sells without parent attribution attach only to a unique matching position.
   Modified/unknown-status sells remain active in clients, blocking an additional
   placement. Full-fill cases pass; partial-fill/residual accounting still has a
   known gap and cannot be certified.
8. **Duplicates:** covered duplicate feed entries, fill replay, concurrent
   frontend/manual/automatic closes, offline action queuing, per-entry client
   placement guards and active modified sells. Removed token-only tradeUpdated
   acknowledgements that could create phantom client entries; full store updates
   remain authoritative. These protections are scoped: generic REST placements
   still lack durable idempotency keys; retries after ambiguous HTTP failures,
   multiple server processes, crashes and cross-entry inventory races are not
   guaranteed duplicate-free. No exactly-once guarantee is claimed.

### Changes and compatibility

Added `scripts/test-management-checklist.cjs`, backed by an isolated harness that
loads production socket handling, trade manager, store, close execution and sell
inventory validation with a mocked broker. The checklist failed on dropped
closing-sell modifications before the fix. A separate parent-selection regression
failed when a second entry's sell was attached to the first entry. Both now pass.
Web React tests and mobile TSX handler tests cover the actual changed client
actions, parent identity, offline guards and duplicate modified-sell protection.
No production dependency or lockfile was changed. The original numerical strategy
replay fixtures still match. Order types remain MARKET where requested.

Additive contract fields are optional for older clients. Token-only actions with
multiple possible entries are now deliberately refused for safety. Old mobile
versions do not display the new action-error event, so upgrade is needed for
clear feedback on that ambiguous case. API paths and existing fields are retained.

Final checks: backend suite (14 scripts), web React tests and production build,
mobile realtime and position-action scripts, Android/iOS offline JS exports, and
diff/syntax checks. Mobile typechecking continues to report the same six known
template/dependency diagnostics; mobile web static export was previously blocked
by the same animation dependency and is not certified. JS export is not an
installed-device test. No manual browser/device or full live-service workflow was
run. The MARKET/BFO incompatibility described in the incident investigation below
remains unresolved and prevents a production "without fail" claim.

## Stop-loss incident investigation (12 November 2026)

The reported trade was placed in TradeRobot. The available local trade snapshot
contains only an MCX trade; it does not contain the reported SENSEX trade or a
timestamped stop/exit trace for that incident. The precise cause of today's loss
is therefore **not established**. Existing logs contain a SENSEX `AB1020` / Invalid
Order Type rejection, but cannot tie that record to today's failed stop.

### Confirmed defects reproduced and fixed offline

- Broker fill before submission-response arrival created a trade with the
  imported-entry SL default of 2000. The late response previously applied only
  attribution, losing the requested stop. Existing entries now receive the
  submitted risk settings while preserving broker fill price and lifecycle.
  Regression: selected SL 450 previously became 2000; now stays 450, with an exit
  triggered at exactly 450 total-position loss.
- Tick management previously updated/closed by token, selecting the wrong entry
  when multiple trades shared a token. It now uses the entry order ID, falling
  back to token only for legacy entries without an ID.
- Exit rejection/cancellation previously searched only running positions and
  could leave closing positions unmonitored. Matched exit updates now retain
  their terminal status and return a definitively failed closing position to
  running. Completed exit children are marked complete.
- Concurrent close calls could submit twice. Close execution now locks the entry
  before its first await and blocks further submission while an accepted exit
  is outstanding. This lock does not serialize all separate REST sell endpoints
  or different entries sharing aggregate broker inventory.
- Timeout/no-ID responses previously reset positions to running, permitting blind
  resubmission. Ambiguous submissions now remain closing with
  `close_order_state: verify_required` and `close_order_error`. They require broker
  verification; no automatic retry is performed. Confirmed broker rejection and
  pre-submission failure keep monitoring active and record the failure.
- Wrapped response order IDs are recognized, fast fills/rejections are not
  overwritten by late responses, existing sell orders remain tracked while
  cancellation is pending, and submission is no longer logged as a confirmed
  position closure. Existing sell variety is used when available for cancellation.
- Non-finite and non-positive tick prices are rejected before they can poison
  PnL or peak values; a regression covers Infinity, NaN, zero and negative values.

### Unresolved execution constraint

The user explicitly requested market-price exits, so `ordertype: MARKET` is
retained. Angel One's [order rejection documentation](https://www.angelone.in/support/your-orders/order-rejection)
states that only LIMIT orders can currently be placed on BFO. Its
[SmartAPI changes notice](https://www.angelone.in/news/market-updates/what-s-changing-in-angel-one-s-smartapi-access-from-april-1-2026)
also states that algorithmic MARKET/IOC orders are prohibited. This mismatch can
prevent liquidation even when the software stop triggers. No arbitrary limit
price, price concession or retry/chasing policy was substituted without approval.
The same concern needs resolution for API exits beyond BFO under the notice.

These are application-side PnL stops, evaluated on received ticks, not standalone
broker-held protective orders. Loss 450 means `(LTP - buy_price) * quantity <= -450`
before fees; it is not a 450-point price stop. Gaps, feed loss, expired sessions,
broker rejection, liquidity and unfilled orders can prevent an exit at the stop
amount. The existing rule also resets SL to 800 after peak PnL exceeds 850,
including when a user chose a smaller SL; that rule was not changed here.

Startup recovery and durable intent reconciliation remain unresolved: new state
fields persist through the existing snapshot mechanism, but a crash can precede
the save, and startup still does not restore snapshots. The UI does not yet offer
a broker-verified resolution action for `verify_required`. Partial-fill/residual
position accounting remains a separate known gap. These fixes do **not** establish
that stop-loss execution is dependable in production.

### Verification

Two new regression scripts reproduce the defects before fixes and pass afterward.
Tests cover the actual tick -> store/PnL -> close execution -> sell-inventory
validation -> mocked broker submission -> broker fill path for both BFO and NFO,
including loss beyond the trigger due to fill price. Only external broker calls
and persistence are mocked in those integration cases. Additional cases cover
fill/response timing, same-token identities, rejection/cancellation, concurrent
calls, missing IDs, lost responses and fast fills. Original strategy replay
fixtures still match; management thresholds remain explicit numeric values.
Final backend suite has 13 scripts; web has seven passing tests; mobile replay
checks pass. No live broker request, order, cancellation or deployment occurred.

## Follow-up: trade-manager readability (12 November 2026)

At the user’s request, trading conditions now show their numeric thresholds
directly (800, 850, 1800, 950 and 10), rather than using `MANAGEMENT_RULES`.
BFO and NFO use the same thresholds and position-management function, with one
shared exchange condition and no separate behavior for either exchange. `handleTick` handles feed input and
PnL, `manageRunningTrade` contains the ordered management rules, and
`handleOrderUpdate` handles broker lifecycle updates. Shared closing/rounding
helpers remove repetition. Removed decorative and obsolete comments, clarified
units/names and corrected misleading diagnostic messages.

The current immediate peak-exit submission sequence is retained, including its
previously documented concurrency limitation. No thresholds, trade fields,
formulas, exit precedence or Angel One adoption behavior changed. Replay tests
still match the original fixtures and now explicitly compare BFO and NFO states
and ordered actions for peak exits, take-profit floors, stop losses and trailing.

## Follow-up: manage Angel One app buys (12 November 2026)

At the user's explicit request, removed the external-buy automatic market-unwind
hook and its now-unreferenced service. Completed BUY updates from Angel One now
remain `running`, retain `order_source: angelone` and the existing imported-buy
SL default of 2000 rupees, and receive normal PnL/SL/take-profit/trailing handling.
Existing exchange peak exits and manual market-close controls remain unchanged.
This is an intentional trading-behavior change, separate from the refactor.

Replaced the obsolete external-unwind test with an integration regression using
the actual trade manager and store and mocked execution/feed/persistence. The new
test failed before removing the hook and passes afterward: no exit on entry fill
or repeated updates, no duplicate trade, correct filled price/PnL, no exit above
the existing SL, and one close at SL equality. Updated the other order-update tests
to stop expecting the removed unwind callback. Full offline backend suite passes.

No live orders were sent or canceled; no deployment occurred. Existing submitted
or uncertain exit orders, old journal files and closing states were not reset.
Offline/backfill recovery limitations still apply. The original audit below
describes the pre-follow-up baseline where explicitly noted.

## Scope and safeguards

Three independent repositories share this workspace. The backend started clean.
Web and mobile already had uncommitted changes, including regression tests; those
changes were preserved. This work changes backend source/tests and the web App
smoke test. No mobile source, dependencies, lockfiles, live settings, stored trade
data, or deployment configuration were changed. No server startup, broker login,
live execution, or deployment was performed. Backend tests load modules with
mocked broker/feed/filesystem dependencies; mobile tests use mocked transport and
API dependencies. Expo export bundles code without launching the application.

## Architecture and trading flow

- Backend: CommonJS Node, Express 5, SmartAPI SDK, axios, Socket.IO, dotenv and
  TOTP. `server.js` starts HTTP, authenticates the broker, initializes the trade
  manager and broker feeds, then starts ten-second order reconciliation. Do not
  use this entry point as a test harness: it performs real broker login.
- Web: React 19 / Create React App, `src/index.js` -> `App.js`, Zustand trade
  state, axios API client, Socket.IO singleton.
- Mobile: Expo 55 / React Native 0.83 / React 19; package entry is `expo/AppEntry`
  -> `App.tsx` -> `RootNavigator`. An additional `src/app` router tree is also
  discovered during static web export. It is therefore not proven dead code.
- Both clients search instruments, construct orders, post to the backend, load
  trade snapshots and receive trade/order/price updates. There is no indicator
  calculation or autonomous entry-signal engine in the inspected backend flow.
- `angelFeed.js` normalizes order-feed status codes and owns market subscriptions
  and reconnections. Ticks reach `tradeManager.js`; raw price units are divided
  by 100. `data/trades.js` calculates total-position rupee PnL and tracks peaks.
- Strategy exits run in this order: exchange take-profit-floor assignment,
  pullback floor, stop loss/cooldown, stop-loss reset, immediate exchange peak
  exit, percentage trailing target. Strict peak comparisons, inclusive exit
  comparisons and rounding order are retained.
- `functions.closeTrade` cancels an existing sell, verifies broker inventory via
  `prepareSell`, then submits a market sell. REST sell paths also call
  `prepareSell`, which subtracts outstanding sell quantities by instrument,
  exchange and product. The former external-buy unwind service was removed in
  the follow-up above; external buys now use normal position management.
- Order updates reconcile entry identities and exit children. Trade mutations
  emit events, Socket.IO coalesces updates per entry at 100 ms, and JSON snapshots
  persist locally. Reconciliation fetches are single-flight.

## Implemented changes

### Behavior-preserving refactors

1. Named strategy defaults explicitly describe rupee PnL versus feed-price units.
   Consolidated identical NFO/BFO peak-exit branches without reordering actions.
   The current floor remains **950**, as confirmed by the user. Peak activation
   stays strictly above 1800; reset activation stays strictly above 850.
2. Extracted the shared PnL calculation inside the persistence module. Both live
   and realized paths still use `Number(((price - buy_price) * quantity).toFixed(2))`.
3. Order attribution builds a set once instead of scanning local orders for
   every broker row: expected work changes from O(broker rows × local rows) to
   O(broker rows + local rows), at O(local rows) additional memory. String ID
   coercion and broker response fields are preserved. No wall-clock speedup is
   claimed.
4. Removed private `sessionData`, whose only references were its declaration
   and two assignments; it had no reader or export. Corrected a misleading
   stop-loss reset log. No dependency was removed on appearance alone.

### Separate reliability/security fixes

1. **Persistence starvation:** resetting a one-second timer on every tick could
   prevent any save during continuous market activity. A fake-clock regression
   failed before the fix. Saves now occur one second after the first dirty
   update, rather than one second after the last update, subject to event-loop
   scheduling. Immediate saves cancel pending timers.
2. **Snapshot replacement:** writes now use a temporary file in the same
   directory followed by rename. A simulated replacement failure retains the
   prior valid snapshot; subsequent updates recover. This is single-process
   atomic replacement, not fsync durability, multi-process locking, startup
   recovery, or a guarantee against all filesystem failure modes.
3. **Sensitive login logging:** auto-login printed its generated OTP and broker
   profile. A sentinel-based test failed against the original OTP log and now
   passes. Login arguments, profile verification and returned session data are
   unchanged. This does not certify all existing client/error logging as safe.
4. **Test entry points:** backend `npm test` now runs all offline test scripts
   and reports failures instead of always failing with “no test specified.” The
   obsolete Create React App placeholder test was replaced with isolated panel
   navigation, initial-load, feed-state and listener-cleanup tests.

## Client/backend contract map

Source inspection mapped both axios clients and socket consumers to backend
routes/handlers. No public contract or stored JSON schema was changed.

- `GET /api/auth/config`: both API clients check configuration. Response includes
  `success`, `authRequired`, `configured`, accepted headers and bearer format.
  Broker `POST /api/auth/login` is protected; it is not a user login/session flow.
- `GET /api/search/:query`: web SearchBar and mobile SearchScreen. Returns
  `{success,count,data}` with token, trading symbol, exchange, lot size, expiry,
  numeric strike and option metadata. Cooldown returns 429 and Retry-After.
  Search is limited to 25 results, without pagination.
- `POST /api/order/place`: web order form/positions and mobile search/positions.
  Existing order fields, numeric coercion, tag, pending local state, nested broker
  result and rejection envelope are retained. Both entry forms default to a
  2000 stop loss; backend fallback remains 800. Both use a 0.05 stop-limit offset.
- `POST /api/order/modify`, `/cancel`: both position screens; cancellation is also
  used by both order lists. Request order ID/variety and existing result envelopes
  are unchanged. Backend-only `/sellmarket`, `/book`, and `GET /api/positions/`
  remain available even where these current clients rely on the trade store.
- `GET /api/trades/gettrades`: both stores and PnL/history views; response remains
  `{success,count,data}`. `DELETE /api/trades/closed/:symboltoken` is used by both
  position screens and retains closed-history-only deletion semantics.
- Socket client messages: `subscribe(token, exchange)`, `unsubscribe`,
  `getFeedStatus`, and `updateTrade` with token/action plus optional take_profit.
  Existing actions are SL 10/450/800, trailing 50/70%, take-profit, market close.
- Server events: `tick` in raw price units, `orderUpdate`, `tradeUpdated`,
  `tradeDeleted`, `feedStatus`. Store identity uses order ID with token fallback;
  trade timestamps serialize as dates/ISO strings. PnL is total-position rupees;
  target is a percentage. Broker numeric strings continue passing through.

No production contract mismatch was changed. Confirmed existing type gaps:
mobile `SearchResult.strike` declares a string while search emits a number;
`OrderPayload.ordertype` declares only LIMIT/MARKET despite stop-order workflows.
Broad `any` types currently obscure other contract checks.

## Baseline and final validation

Automated checks:

- Baseline backend: five existing scripts passed; take-profit script failed
  because it expected a 1500 floor and no immediate peak exit, while production
  code used 950 and immediate exits. This was a stale characterization, not
  evidence that the live rule should be changed. Updated that test to describe
  the preserved behavior; no 1500 rule was applied.
- Strategy replay fixture was recorded **before** editing strategy code. Final
  ordered updates, exit calls, cooldown calls and state snapshots match across
  13 NSE/NFO/BFO scenarios: strict peak boundaries, floor equality, default/falsy
  values, stop-loss equality, percentage trailing and subsequent ticks.
  Exit submission is mocked; this does not establish execution idempotency.
- PnL cases cover fractional rounding, negative PnL, numeric strings, zero PnL,
  large quantity, realized/live agreement and frozen closed history. The same
  script also passed when supplied the original baseline data-module source.
- Final backend `npm test`: 11 offline scripts pass. Coverage includes API
  envelopes/routes, both API-key header forms, missing/invalid authorization,
  broker precision, rejected/ambiguous submissions without controller retry,
  external-buy adoption and normal risk management, sell reservations, subscription
  reconnects, reconciliation single-flight, cancellation/event delivery, PnL,
  persistence and strategy replay.
- Web baseline: production build passed; two test suites passed, placeholder
  App suite failed on axios ESM parsing before reaching its obsolete assertion.
  Initial Watchman permission failure was avoided with `--watchman=false`.
- Final web: `CI=true npm test -- --watchAll=false --runInBand --watchman=false`
  passes three suites / seven tests. Existing position/store tests cover distinct
  same-symbol orders, stale/snapshot/delete races and position actions. App tests
  mock child screens; they are not whole-system end-to-end tests.
- Final web `CI=true npm run build`: passes with stale browser-database notices.
- Mobile `node scripts/test-realtime.cjs`: passes mocked singleton/reconnect,
  subscription ownership, latest-tick batching, background/resume, cancellation,
  snapshot/deletion races, identity, stale-event and tick-fanout checks.
- Mobile `tsc --noEmit`: fails with six pre-existing diagnostics: missing
  reanimated/worklets modules, missing CSS module declaration and an implicit-any
  callback. Combined iOS/Android/web Expo export bundles the platform JS but fails
  web static rendering on the missing reanimated dependency in the router tree.
- A separate offline native-only Expo export completed successfully for both
  iOS and Android (Hermes JavaScript bundles and assets). This is not an Xcode
  or Gradle binary build and did not run on a device.
- `git diff --check` passes in all three repositories. No live connectivity was
  used to validate behavior.

Manual checks were source/configuration/reference inspection only. No manual
browser, simulator or device workflows were run. Native binary builds, installed
Android/iOS behavior, responsive rendering, touch interaction, accessibility,
session expiry, offline UI and actual broker partial-fill sequencing remain
unverified. Bundling alone is not native-platform certification.

## Confirmed unresolved issues and separate decisions

These are inspection findings unless a reproduction is explicitly cited above.
They were not silently folded into trading-rule refactors.

1. **Socket authorization:** `socketServer.js` has no authentication middleware;
   socket updateTrade can change risk settings and invoke market close, while
   REST requires an API key. Secure this with a compatible client migration and
   an explicit policy for already released mobile versions.
2. **Ambiguous closes and concurrency:** `functions.js` resets a trade to running
   on every close error, including timeout/no-ID responses after submission.
   Later ticks can retry; the peak branch can call close repeatedly before an
   await completes. Sell inventory checks are not an atomic reservation across
   REST/socket/guard callers. Plan a durable intent journal, shared serialization
   and broker reconciliation before retry. The former external-buy guard's
   narrower journal protection did not cover the normal close paths and was
   removed along with the unwanted automatic-unwind behavior.
3. **Startup recovery:** `data/trades.js` starts with an empty array and does not
   read its saved snapshot. Reconciliation only considers in-memory trades.
   Reloading blindly could also re-execute stale intents, so recovery needs a
   broker-authoritative state transition design, crash/restart tests and a
   migration decision. Atomic snapshots alone do not solve this.
4. **Partial exits:** any completed SELL marks the entire associated trade
   closed, even when broker-verified sell quantity is less than local quantity.
   Cancelled/rejected exits look up active running trades and can miss closing
   trades. Define residual-position accounting and test realistic event ordering.
5. **Configuration/credential exposure:** mobile contains an embedded shared API
   key fallback and a cleartext production URL. Do not treat the client bundle
   as a secret store. Rotate credentials and migrate transport/auth with release
   compatibility planned separately. No key values are reproduced here.
   `.env.example` advertises APP_MODE/SANDBOX variables, but the inspected login
   path always reads live credential variables and never checks APP_MODE.
6. **Backend validation:** BUY validation mainly checks required-field presence;
   client validation is more extensive. Modify/cancel may return outer success
   for broker-level rejection. An order response without an ID can create an
   unidentifiable pending entry. Consolidating validation needs fixtures for all
   consumers and explicit error-contract compatibility.
7. **Data freshness and duplicate delivery:** no strategy tick-age gate was found.
   Server bootstrap and socketServer both forward tick/order/status events, so
   overlapping broadcast/room delivery can duplicate client events. Reconnect
   replay lacks an explicit authoritative snapshot watermark/removal protocol.
   Web does not refresh its HTTP snapshot on reconnect. These require focused
   transport integration tests before changing event behavior.
8. **Rules needing a decision:** preserve the immediate NFO/BFO exit above 1800,
   and the reset to SL 800 above peak 850, even if the user selected a different
   SL. Neither is merely a cosmetic “tightening.” Changes require agreed examples
   and execution-aware replay tests. Only the 950 floor was clarified this turn.
9. **Time and precision:** expiry parsing mixes UTC ISO parsing with local date
   construction; in-memory scrip cache does not recheck its advertised 24-hour
   TTL. No tick timestamp freshness validation exists. Binary Number behavior
   and per-position rounding are intentionally unchanged; fees/net PnL and all
   date-boundary/timezone cases are not certified.
10. **Mobile build/dependencies:** decide whether the router tree is a supported
    web application or an accidental second entry path. Its export-time use
    prevents treating it as dead. Resolve missing Expo-compatible animation
    dependencies/type declarations before certifying a release. Suspected
    unnecessary backend dependencies (`body-parser`, `git-filter-repo`) were not
    removed because non-runtime/operator usage has not been fully established.

The passing checks support the specific refactors and fixes above. They do not
prove complete trading correctness, real exchange behavior or full released-client
compatibility. Prioritize execution idempotency, authorization and recovery before
using these findings as a release-readiness decision.
