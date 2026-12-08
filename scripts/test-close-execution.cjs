const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function setup(placeOrder) {
  const trade = { orderid: 'entry', tradingsymbol: 'SENSEX_TEST', symboltoken: '123',
    exchange: 'BFO', quantity: 20, trade_status: 'running', producttype: 'INTRADAY', currentOrder: [] };
  const calls = [], logs = [];
  const api = { async placeOrder(params) { calls.push(params); return placeOrder(trade); },
    async cancelOrder(params) { calls.push({ cancel: params }); return { status: true }; } };
  const mocks = {
    './services/sellQuantity': { async prepareSell(_, params) { return params; } },
    '../common/controllers/authorizationController': { getSmartApi: () => api },
    './data/trades': { getTrades: () => [trade], updateTrade(_, updates) { Object.assign(trade, updates); } },
    '../common/services/angelFeed': { feedEmitter: { emit() {} } },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync('src/liveTrading/functions.js', 'utf8'), {
    module, exports: module.exports, require: name => mocks[name] || require('./helpers/refactorModules.cjs').resolve(name) || require(name),
    console: { log(...args) { logs.push(args); }, warn() {}, error() {} },
  });
  return { ...module.exports, trade, calls, logs };
}
(async () => {
  let resolve;
  let s = setup(() => new Promise(done => { resolve = done; }));
  const first = s.closeTrade('entry');
  await new Promise(setImmediate);
  const second = s.closeTrade('entry');
  await new Promise(setImmediate);
  assert.equal(s.calls.length, 1, 'concurrent stop/peak/manual close calls must share one submission');
  resolve({ status: true, data: { orderid: 'exit' } });
  await Promise.all([first, second]);
  assert.equal(s.trade.trade_status, 'closing');
  await s.closeTrade('entry');
  assert.equal(s.calls.length, 1, 'accepted close must not be canceled/replaced by another tick');

  for (const response of [undefined, { status: true, data: {} }]) {
    s = setup(async () => {
      if (response === undefined) throw new Error('mock response lost');
      return response;
    });
    await s.closeTrade('entry');
    assert.equal(s.trade.trade_status, 'closing');
    assert.equal(s.trade.close_order_state, 'verify_required');
    await s.closeTrade('entry');
    assert.equal(s.calls.length, 1, 'ambiguous submission must never be retried blindly');
  }
  s = setup(async () => ({ status: false, message: 'mock definite rejection' }));
  await s.closeTrade('entry');
  assert.equal(s.trade.trade_status, 'running', 'definite rejection must leave risk monitoring active');
  assert.equal(s.trade.close_order_state, 'rejected');

  s = setup(async () => ({ data: { status: true, data: { orderid: 'wrapped-exit' } } }));
  await s.closeTrade('entry');
  assert.equal(s.trade.exit_order_id, 'wrapped-exit', 'wrapped broker response must retain its order ID');

  s = setup(async trade => {
    trade.trade_status = 'closed';
    return { status: true, data: { orderid: 'fast-exit' } };
  });
  await s.closeTrade('entry');
  assert.equal(s.trade.trade_status, 'closed', 'fast fill before response must not be reverted to closing');
  s = setup(async trade => {
    trade.trade_status = 'running'; trade.close_order_state = 'rejected';
    return { status: true, data: { orderid: 'fast-rejected-exit' } };
  });
  await s.closeTrade('entry');
  assert.equal(s.trade.trade_status, 'running');
  assert.equal(s.trade.currentOrder[0].status, 'rejected', 'fast rejection must not be overwritten with pending');
  console.log('PASS: serialized closes, no blind ambiguous retries, known rejection recovery, response envelopes and fast fills');
})().catch(error => { console.error(error); process.exitCode = 1; });
