// Offline characterization of the existing strategy, including its unusual exits.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const root = path.join(__dirname, '..');
function replay(exchange, fields, prices) {
  const feedEmitter = new EventEmitter();
  const trade = { symboltoken: '123', exchange, trade_status: 'running', buy_price: 100,
    quantity: 10, highest_profit: 0, profit_loss: 0, stop_loss: 800, ...fields };
  const actions = [];
  const store = {
    getActiveTrades: () => trade.trade_status === 'running' ? [trade] : [],
    updatePnL(token, price) {
      trade.profit_loss = Number(((price - trade.buy_price) * trade.quantity).toFixed(2));
      trade.highest_profit = Math.max(trade.highest_profit, trade.profit_loss);
    },
    updateTrade(token, updates) { actions.push(['update', token, { ...updates }]); Object.assign(trade, updates); },
  };
  const mocks = {
    '../common/services/angelFeed': { feedEmitter }, './data/trades': store,
    './services/searchCooldown': { startSearchCooldown() { actions.push(['cooldown']); } },
    './functions': { closeTrade(token) { actions.push(['close', token]); } },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src/liveTrading/tradeManager.js'), 'utf8'), {
    module, exports: module.exports, require(name) {
        if (require('./helpers/refactorModules.cjs').resolve(name)) return require('./helpers/refactorModules.cjs').resolve(name);
      assert.ok(Object.hasOwn(mocks, name), `Unmocked dependency: ${name}`);
      return mocks[name];
    }, console: { log() {}, error(message) { throw new Error(message); } },
  });
  module.exports.initTradeManager();
  const snapshots = [];
  for (const price of prices) {
    feedEmitter.emit('tick', { token: ' "123" ', last_traded_price: price * 100 });
    snapshots.push({ price, trade: { ...trade }, actions: actions.splice(0) });
  }
  return snapshots;
}

const results = {};
for (const exchange of ['NSE', 'NFO', 'BFO']) {
  results[`${exchange}:peak`] = replay(exchange, {}, [100, 185, 185.001, 280, 280.001, 295, 195, 20]);
  results[`${exchange}:floor`] = replay(exchange, { take_profit: 500 }, [150, 160, 150, 140]);
  results[`${exchange}:stop`] = replay(exchange, {}, [20.001, 20, 19]);
  results[`${exchange}:trailing`] = replay(exchange, { target: 70 }, [160, 142.001, 142, 140]);
}
results.defaults = replay('NSE', { stop_loss: 0, take_profit: '' }, [0, -1, 100, 20]);
const actual = JSON.parse(JSON.stringify(results));
// Preserve the original replay for unaffected rules. The approved differences
// are zero becoming a real stop and removal of redundant/widening 800 resets.
const original = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/strategy-replay.json'), 'utf8'));
const withoutRedundantReset = snapshots => snapshots.map(snapshot => ({
  ...snapshot, actions: snapshot.actions.filter(action => !(action[0] === 'update' &&
    Object.keys(action[2]).length === 1 && action[2].stop_loss === 800)),
}));
// User-approved 1500 floor activation intentionally differs from the old 1800
// baseline. Other scenarios retain their original characterization checks.
for (const key of Object.keys(actual).filter(key=>key!=='defaults'&&!['NFO:peak','BFO:peak'].includes(key))) {
 assert.deepEqual(withoutRedundantReset(actual[key]),withoutRedundantReset(original[key]),`Unrelated strategy behavior changed: ${key}`);
}
// The exchange label may differ; management state and ordered actions must not.
const withoutExchangeLabel = snapshots => snapshots.map(snapshot => ({
  ...snapshot, trade: { ...snapshot.trade, exchange: 'COMMON' },
}));
for (const rule of ['peak', 'floor', 'stop', 'trailing']) {
  assert.deepEqual(
    withoutExchangeLabel(actual[`BFO:${rule}`]),
    withoutExchangeLabel(actual[`NFO:${rule}`]),
    `BFO and NFO must share ${rule} behavior`,
  );
}
const fixture = path.join(__dirname, 'fixtures/strategy-replay-floor-1500.json');
if (process.argv.includes('--record')) {
  fs.mkdirSync(path.dirname(fixture), { recursive: true });
  fs.writeFileSync(fixture, JSON.stringify(actual, null, 2) + '\n');
} else {
  assert.deepEqual(actual, JSON.parse(fs.readFileSync(fixture, 'utf8')));
  console.log('PASS: strategy replay matches approved manual-SL rules and ordered actions across 13 boundary scenarios');
}
