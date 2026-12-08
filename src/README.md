# Trading code layout

- `liveTrading/`: live order execution, live state, positions, history, automation and live Telegram approval handlers.
- `paperTrading/`: the virtual ledger, paper execution, intraday sessions, history cleanup and paper UI/adapters.
- `common/`: mode-independent API/socket transport, market data, instrument metadata, Telegram account setup, pure trading rules, UI and utilities.

The app/server/navigation entry points compose the two modes. Shared forms receive
explicit execution adapters from the owning mode. Common code cannot import a
mode implementation, and live/paper implementations cannot import each other.
`npm test` runs dependency boundary checks first; `npm run test:boundaries` runs
those checks independently. Public API URLs and execution-mode guards are unchanged.

Backend `integrations/telegram.js` explicitly fans out shared Telegram events to
independent live and paper runtimes. Mutable files stay at `src/data/trades.json`,
`src/data/scripmaster.json`, `var/telegram-signals.sqlite` and
`var/paperTrading/state.json`; this layout change does not relocate account data.
Telegram setup CLI: `node src/common/telegram/setupTelegram.cjs`.
