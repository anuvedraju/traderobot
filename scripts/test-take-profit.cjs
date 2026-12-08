const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function load(file, mocks) {
  const filename = path.join(__dirname, '..', file);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    console: { log() {}, warn() {}, error(message) { throw new Error(message); } },
    setTimeout() { return 1; }, clearTimeout() {},
    require: name => mocks[name] || require('./helpers/refactorModules.cjs').resolve(name) || require(name),
  }, { filename });
  return module.exports;
}

function scenario(takeProfit, exchange = 'NFO') {
  const feedEmitter = new EventEmitter();
  const store = load('src/liveTrading/data/trades.js', {
    '../../common/services/angelFeed': { subscribeTokens() {} },
    fs: { writeFileSync() {} },
  });
  const trade = store.addTrade({
    symboltoken: '123', tradingsymbol: 'TEST', transactiontype: 'BUY',
    orderid: 'entry', buy_price: 100, quantity: 10,
    trade_status: 'running', take_profit: takeProfit, exchange,
  });
  const closes = [];
  load('src/liveTrading/tradeManager.js', {
    '../common/services/angelFeed': { feedEmitter }, './data/trades': store,
    './functions': { closeTrade: token => closes.push(token) },
    './services/searchCooldown': { startSearchCooldown() {} },
  }).initTradeManager();
  return { trade, closes, tick: price => feedEmitter.emit('tick', { token: '123', ltp: price * 100 }) };
}

// Manual take_profit is a pullback floor, not an upward target.
for (const value of [500, '500', 0]) {
  const position = scenario(value, 'NSE');
  position.tick(100);
  position.tick(100 + Number(value) / 10);
  assert.equal(position.closes.length, 0, 'must first exceed the floor');
  position.tick(160);
  assert.equal(position.closes.length, 0, 'rising through floor must stay open');
  position.tick(100 + Number(value) / 10);
  assert.equal(position.closes.length, 1, 'return to floor must close');
  position.tick(100);
  assert.equal(position.closes.length, 1, 'subsequent ticks must not duplicate exit');
}

for (const value of [null, '', undefined, 'invalid']) {
  const position = scenario(value, 'NSE');
  position.tick(160);
  position.tick(140);
  assert.equal(position.closes.length, 0, 'unset floor must not exit');
}

for (const exchange of ['BFO', 'NFO']) {
  const position = scenario(null, exchange);
  position.tick(250);
  assert.equal(position.trade.take_profit, null, 'exactly 1500 must not activate exchange floor');
  assert.equal(position.closes.length, 0);
  position.tick(260);
  assert.equal(position.trade.take_profit,950,'above 1500 activates the floor without peak auto-close');
  assert.equal(position.closes.length,0);
  position.tick(290);
  assert.equal(position.trade.take_profit, 950, 'preserve current exchange floor');
  assert.equal(position.trade.stop_loss, 10);
  assert.equal(position.trade.profit_floor, undefined, 'no separate profit_floor field');
  // The existing peak rule closes immediately; it does not wait for pullback.
  // This close stub deliberately leaves status untouched, exposing subsequent
  // close calls as well. Real submission safety is a separate responsibility.
  assert.equal(position.closes.length, 1);
  position.tick(310);
  assert.equal(position.closes.length, 2);
  position.tick(195);
  assert.equal(position.closes.length, 3, 'equality at 950 must trigger pullback close');
  assert.equal(position.trade.trade_status, 'closing');
  position.tick(190);
  assert.equal(position.closes.length, 3, 'closing trades skip subsequent ticks');
}

console.log('PASS: take_profit pullback activation, equality, gap below floor, disabled values, NFO/BFO rules, and duplicate prevention');
