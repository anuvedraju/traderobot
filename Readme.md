# TradeRobot backend

## Code organization

`server.js` boots HTTP, sockets, broker login, feeds and the optional Telegram
plugin. `src/app.js` mounts the existing authenticated REST routes.

- `src/routes/`: HTTP paths and middleware registration.
- `src/controllers/`: request validation, response envelopes and broker operations.
- `src/liveTrading/trading/normalization.js`: broker token/status/price conversion.
- `src/common/trading/positionStrategy.js`: ordered stop, profit-floor, peak and
  trailing rules. Amounts are total-position rupees; feed prices arrive in paise.
- `src/liveTrading/trading/orderLifecycle.js`: broker entry/exit events and state transitions.
- `src/liveTrading/trading/closeExecution.js`: close submission, per-entry locks and
  ambiguous-response handling. Submission is distinct from a confirmed fill.
- `src/liveTrading/trading/tradeActions.js`: web/mobile socket actions and entry selection.
- `src/liveTrading/tradeManager.js`: constructs strategy/lifecycle handlers and registers feed listeners once.
- `src/liveTrading/functions.js`: compatibility entry point for the singleton close executor.
- `src/liveTrading/data/trades.js`: authoritative in-memory trade state, events and snapshots.
- `src/services/`: broker feeds, socket delivery, reconciliation and sell validation.
- `src/plugins/telegramSignals/`: optional Telegram integration with its own lifecycle.

Trading modules receive their dependencies explicitly. They do not import broker
sessions, initialize feeds, or open storage themselves. Keep transport and broker
response formats at the existing boundaries; keep state changes in the trade store.

## Compatibility and verification

REST paths, response envelopes, socket event names and action values remain stable.
Position actions use `orderid` to distinguish entries sharing a token. Token-only
actions remain supported when there is one matching active entry. Strategy rule
order, thresholds, rounding, manual-stop precedence and ambiguous-close protection
are covered by the offline regression suite.

Web and mobile normalize status with precedence `trade_status`, `status`, then
`orderstatus`; trim whitespace and normalize `canceled` to `cancelled`. Both detect
broker failures at the outer response and nested order-response levels.

Run `npm test` in this directory for backend checks. In the parent workspace, run
`node scripts/verify.cjs` for backend tests, web tests/build, mobile tests/typecheck
and shared client contract fixtures. Dependencies must be installed in each app.
VM test loaders allow only the extracted dependency-free modules alongside their
existing mocked broker, state and feed dependencies.

These checks do not place live orders or start the production server. They do not
certify broker fills, installed-device behavior or production latency. Snapshot
restart recovery, partial-exit accounting and multi-process execution require
separate behavior changes and dedicated integration tests; see REFACTOR_REPORT.md
for earlier investigations. This refactor does not claim to resolve those gaps.

## Feed recovery

`src/common/realtime/reconnectingSocket.js` owns the market and order transports
independently. Each channel has one connection attempt, handshake deadline,
heartbeat and retry timer. The first retry waits 500 ms; repeated failures back
off to a 5-second cap and continue indefinitely. A successful connection resets
backoff. Text and protocol ping/pong keep quiet feeds alive; no response for over
25 seconds is detected on the next 10-second heartbeat check. Retired sockets
cannot publish messages or change connection status.

The app uses LTP subscriptions. `marketProtocol.js` decodes the SmartAPI v2 common
price header with 64-bit paise prices and preserves string-valued integer fields.
The managed transport replaces the installed SDK's shared callback registry and
hidden reconnect loops. Desired subscriptions survive replacement; removed tokens
are excluded from replay. The wire request retains the broker subscription format.

Market and order health are reported separately in `feedStatus`; the clients
consider an explicitly unavailable order feed unhealthy. HTTP 401/403 handshake
rejections and equivalent JSON session errors request a shared session renewal,
limited to once per 30 seconds. Server bootstrap supplies the existing auto-login
function. A failed renewal leaves retries active; shutdown invalidates late renewals.

Order reconnect triggers immediate reconciliation of tracked orders through the
existing single-flight broker order-book fetch, alongside the 10-second fallback.
This recovers current known order state, not every historical intermediate event
or unknown external order. Web and mobile refresh their trade snapshots on socket
reconnect. Failed web refreshes retain existing positions; socket revisions protect
newer updates. Clients retry from 500 ms with a 5-second maximum delay and transport
fallback. Mobile intentionally disconnects while backgrounded and reconnects when
active; server-side position management continues independently.

The deterministic feed tests cover socket errors/close storms, silent half-open
connections, healthy quiet markets, stuck handshakes, write failures, current
subscription replay, authentication renewal, retired sockets and timer cleanup.
Network outages, broker downtime and rejected credentials remain outside the
application's control. Live feed/device validation is still required for release.

## Existing operator notes

command
# nohup node server.js > trade.log 2>&1 &

launch aws terminal
# chmod 400 /Users/user/Downloads/Trading2.pem
connect , need to store .pem file in desktop
# ssh -i /Users/user/Desktop/Trading2.pem ubuntu@YOUR_REAL_IP

github authenticated to ec2 using ssh key
github settings

# pm2 start index.js --name backend
# pm2 save

view trades.json
# nano ~/traderobot/src/data/trades.json

update the code and get from github.
# ssh
# cd traderobot
# git pull origin main 

get .env
# nano ~/traderobot/.env



get logs for backend
 # pm2 logs backend

 restart backednd ec2 server
 # pm2 restart backend

 ssh is restricted to source change ssh source in ec2 if not working
 # important

 Restart backend
 # pm2 restart backend

 Recreate scripmaster
# rm -rf scripmaster.json

Dummy Ip
# 192.168.1.100
