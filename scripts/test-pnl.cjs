const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const moduleUnderTest = { exports: {} };
const mocks = { '../../common/services/angelFeed': { subscribeTokens() {} }, fs: { writeFileSync() {}, renameSync() {} } };
vm.runInNewContext(fs.readFileSync('src/liveTrading/data/trades.js', 'utf8'), {
  module: moduleUnderTest, exports: moduleUnderTest.exports, __dirname: path.resolve('src/data'),
  require: name => mocks[name] || require(name),
  console: { log() {}, warn() {}, error(message) { throw new Error(message); } },
  setTimeout() { return 1; }, clearTimeout() {},
});
const store = moduleUnderTest.exports;
for (const [buyPrice, price, quantity, expected] of [
  [100, 100.005, 3, 0.01], [100, 99.995, 3, -0.01],
  ['12.35', '12.40', '65', 3.25], [100, 100, 65, 0],
  [100, 99.95, 100000, -5000], [0.1, 0.3, 3, 0.6],
]) {
  const trade = store.addTrade({ symboltoken: String(store.getTrades().length + 1), tradingsymbol: 'TEST',
    transactiontype: 'BUY', buy_price: buyPrice, quantity, trade_status: 'running' });
  store.updatePnL(trade.symboltoken, price);
  assert.equal(trade.profit_loss, expected, 'live PnL must preserve total-position rounding and coercion');
  store.setPnL(trade.symboltoken, price);
  assert.equal(trade.profit_loss, expected, 'realized PnL uses identical rounding');
}
const closed = store.getTrades()[0];
store.updateTrade(closed.symboltoken, { trade_status: 'closed' });
const before = JSON.stringify(closed);
store.updatePnL(closed.symboltoken, 200);
assert.equal(JSON.stringify(closed), before, 'closed history remains frozen');
console.log('PASS: fractional, negative, string-valued, flat, large-quantity PnL and closed-history preservation');
