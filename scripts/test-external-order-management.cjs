const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { EventEmitter } = require('node:events');

function load(file, mocks) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(path.resolve(file)),
    require(name) {
      return mocks[name] || require('./helpers/refactorModules.cjs').resolve(name) || require(name);
    },
    setTimeout() { return 1; }, clearTimeout() {},
    console: { log() {}, warn() {}, error(message) { throw new Error(message); } },
  });
  return module.exports;
}
const feedEmitter = new EventEmitter();
const store = load('src/liveTrading/data/trades.js', {
  '../../common/services/angelFeed': { subscribeTokens() {} }, fs: { writeFileSync() {}, renameSync() {} },
});
const closes = [];
let unwindCalls = 0;
load('src/liveTrading/tradeManager.js', {
  '../common/services/angelFeed': { feedEmitter }, './data/trades': store,
  './functions': { closeTrade(token) { closes.push(token); } },
  './services/searchCooldown': { startSearchCooldown() {} },
  './services/externalBuyGuard': { exitExternalBuy() { unwindCalls++; } },
}).initTradeManager();
const order = { orderid: 'angel-entry', symboltoken: '123', tradingsymbol: 'TEST',
  exchange: 'NFO', producttype: 'INTRADAY', transactiontype: 'BUY', quantity: '10', price: '500' };
feedEmitter.emit('orderUpdate', { ...order, status: 'open' });
const trade = store.getTrades()[0];
assert.equal(trade.trade_status, 'open');
feedEmitter.emit('orderUpdate', { ...order, status: 'complete', averageprice: '501' });
assert.equal(unwindCalls, 0, 'Angel One fill must not trigger an automatic unwind');
assert.equal(trade.trade_status, 'running');
assert.equal(trade.order_source, 'angelone');
assert.equal(trade.stop_loss, 2000, 'retain imported-buy risk default');
assert.equal(Number(trade.buy_price), 501);
feedEmitter.emit('orderUpdate', { ...order, status: 'complete', averageprice: '501' });
feedEmitter.emit('orderUpdate', { ...order, status: 'open' });
assert.equal(store.getTrades().length, 1, 'replayed entry must not duplicate');
assert.equal(trade.trade_status, 'running', 'delayed pending event cannot reopen entry');
assert.equal(closes.length, 0, 'entry updates alone must not close the position');
feedEmitter.emit('tick', { token: '123', ltp: 50100 });
assert.equal(trade.profit_loss, 0);
feedEmitter.emit('tick', { token: '123', ltp: 30101 });
assert.equal(trade.profit_loss, -1999.9);
assert.equal(closes.length, 0, 'normal tick management must retain position above SL');
feedEmitter.emit('tick', { token: '123', ltp: 30100 });
assert.equal(closes.length, 1, 'existing SL rule must still manage Angel One entries');
assert.equal(trade.trade_status, 'closing');
feedEmitter.emit('tick', { token: '123', ltp: 30000 });
assert.equal(closes.length, 1);
assert.equal(unwindCalls, 0);
console.log('PASS: Angel One buys stay open, replay safely, receive PnL updates, and exit only through existing risk rules');
