const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { EventEmitter } = require('node:events');

function load(file, mocks) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(path.resolve(file)),
    require: name => mocks[name] || require('./helpers/refactorModules.cjs').resolve(name) || require(name), setTimeout() { return 1; }, clearTimeout() {},
    console: { log() {}, warn() {}, error() {} },
  });
  return module.exports;
}
function setup(api) {
  const feedEmitter = new EventEmitter(), closes = [];
  const store = load('src/liveTrading/data/trades.js', {
    '../../common/services/angelFeed': { subscribeTokens() {} }, fs: { writeFileSync() {}, renameSync() {} },
  });
  const execution = api ? load('src/liveTrading/functions.js', {
    './services/sellQuantity': require('../src/liveTrading/services/sellQuantity'),
    '../common/controllers/authorizationController': { getSmartApi: () => api },
    './data/trades': store, '../common/services/angelFeed': { feedEmitter },
  }) : { closeTrade(id) { closes.push(id); } };
  load('src/liveTrading/tradeManager.js', {
    '../common/services/angelFeed': { feedEmitter }, './data/trades': store,
    './functions': execution,
    './services/searchCooldown': { startSearchCooldown() {} },
  }).initTradeManager();
  return { store, feedEmitter, closes };
}
const payload = { tradingsymbol: 'SENSEX_TEST', symboltoken: '123', exchange: 'BFO',
  transactiontype: 'BUY', quantity: 20, price: 100, producttype: 'INTRADAY',
  ordertype: 'LIMIT', stoploss: 450, take_profit: 600 };

(async () => {
  // The feed can win the race against the submission response.
  let s = setup();
  const controller = load('src/liveTrading/controllers/orderController.js', {
    '../services/sellQuantity': {}, '../data/trades': s.store,
    '../../common/controllers/authorizationController': { getSmartApi: () => ({ async placeOrder() {
      s.feedEmitter.emit('orderUpdate', { ...payload, orderid: 'entry', status: 'complete', averageprice: 101 });
      return { status: true, data: { orderid: 'entry' } };
    } }) },
  });
  const res = { status() { return this; }, json(value) { this.body = value; } };
  await controller.placeOrder({ body: payload }, res);
  const trade = s.store.getTrades()[0];
  assert.equal(trade.stop_loss, 450, 'fill-before-response must retain selected SL, not imported default 2000');
  assert.equal(trade.take_profit, 600);
  assert.equal(trade.buy_price, 101, 'late response must preserve actual fill price');
  assert.equal(trade.trade_status, 'running');
  for (const ltp of [Infinity, 'Infinity', NaN, 0, -1]) {
    s.feedEmitter.emit('tick', { token: '123', ltp });
    assert.equal(trade.profit_loss, 0, 'malformed prices must not poison position PnL');
    assert.equal(trade.highest_profit, 0);
  }
  s.feedEmitter.emit('tick', { token: '123', last_traded_price: 7850 });
  assert.deepEqual(s.closes, ['entry'], 'BFO exit must trigger at exact 450 total-position loss');

  // Multiple entries can share a token, but must not share state or exit identity.
  s = setup();
  const first = s.store.addTrade({ ...payload, orderid: 'first', buy_price: 100, quantity: 10, stop_loss: 800, trade_status: 'running' });
  const second = s.store.addTrade({ ...payload, orderid: 'second', buy_price: 200, quantity: 10, stop_loss: 450, trade_status: 'running' });
  s.feedEmitter.emit('tick', { token: '123', ltp: 15500 });
  assert.equal(first.trade_status, 'running');
  assert.equal(second.trade_status, 'closing');
  assert.deepEqual(s.closes, ['second'], 'must close the losing entry, not the first entry with this token');

  // Closing positions must recover when the broker definitively rejects/cancels an exit.
  for (const status of ['rejected', 'cancelled']) {
    s = setup();
    const trade = s.store.addTrade({ ...payload, orderid: 'entry', buy_price: 100, trade_status: 'running' });
    s.store.updateTrade('entry', { trade_status: 'closing', currentOrder: [{ orderid: 'exit', transactiontype: 'SELL', status: 'pending' }] });
    s.feedEmitter.emit('orderUpdate', { orderid: 'exit', symboltoken: '123', transactiontype: 'SELL', status });
    assert.equal(trade.currentOrder[0].status, status);
    assert.equal(trade.trade_status, 'running', 'known failed exit must not leave SL monitoring disabled');
  }
  // Full tick -> PnL -> SL -> inventory validation -> broker submission -> fill
  // path. Only the external broker is mocked; neither a live login nor HTTP runs.
  for (const exchange of ['BFO', 'NFO']) {
    const placed = [];
    const api = {
      async getPosition() { return { status: true, data: [{ symboltoken: '123', exchange, producttype: 'INTRADAY', netqty: '20' }] }; },
      async getOrderBook() { return { status: true, data: [] }; },
      async placeOrder(params) { placed.push(params); return { status: true, data: { orderid: 'exit' } }; },
    };
    s = setup(api);
    const trade = s.store.addTrade({ ...payload, exchange, orderid: 'entry', buy_price: 100, stop_loss: 450, trade_status: 'running' });
    s.feedEmitter.emit('tick', { token: '123', ltp: 7750 });
    s.feedEmitter.emit('tick', { token: '123', ltp: 7700 });
    await new Promise(setImmediate);
    assert.equal(placed.length, 1, 'one broker submission despite repeated stop-loss ticks');
    assert.equal(placed[0].exchange, exchange);
    assert.equal(placed[0].quantity, 20);
    assert.equal(placed[0].transactiontype, 'SELL');
    assert.equal(placed[0].ordertype, 'MARKET', 'retain the user-requested exit order type');
    assert.equal(trade.trade_status, 'closing', 'submission alone is not a confirmed exit');
    s.feedEmitter.emit('orderUpdate', { orderid: 'exit', symboltoken: '123', transactiontype: 'SELL', status: 'complete', averageprice: 77, quantity: 20 });
    assert.equal(trade.trade_status, 'closed');
    assert.equal(trade.currentOrder[0].status, 'complete');
    assert.equal(trade.profit_loss, -460);
  }
  console.log('PASS: BFO fill race, selected risk settings, exact SL boundary, per-entry exits, and rejected/cancelled exit recovery');
})().catch(error => { console.error(error); process.exitCode = 1; });
