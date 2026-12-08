const assert = require('node:assert/strict');
const { createCloseExecutor } = require('../src/liveTrading/trading/closeExecution');
function fixture(failFlush) {
  const order = [];
  const trade = { orderid: 'entry', symboltoken: '123', tradingsymbol: 'TEST', quantity: 10, trade_status: 'running' };
  const executor = createCloseExecutor({
    getTrades: () => [trade], updateTrade: (_, patch) => Object.assign(trade, patch),
    prepareSell: async (_, params) => params,
    getSmartApi: () => ({ placeOrder: async () => { order.push('broker'); return { status: true, data: { orderid: 'exit' } }; } }),
    feedEmitter: { emit() {} }, logger: { log() {}, warn() {}, error() {} },
    flushTradeSnapshot() { order.push('durable'); if (failFlush) throw new Error('disk full'); },
  });
  return { trade, order, close: executor.closeTrade };
}
(async () => {
  let f = fixture(false); await f.close('entry');
  assert.deepEqual(f.order, ['durable', 'broker']);
  f = fixture(true); await f.close('entry');
  assert.deepEqual(f.order, ['durable'], 'a failed durable checkpoint must prevent broker submission');
  assert.equal(f.trade.trade_status, 'running');
  console.log('PASS: close submission intent is durable before broker call; failed persistence cannot place an exit');
})().catch(error => { console.error(error); process.exitCode = 1; });
