const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const feedEmitter = new EventEmitter();
let fetches = 0, resolve;
const trades = [{ orderid: 'entry', symboltoken: '123', trade_status: 'pending' }];
const store = { getTrades: () => trades };
let recovered = 0, intervalMs;
const moduleStub = { exports: {} };
const mocks = {
  '../../common/controllers/authorizationController': { getSmartApi: () => ({ getOrderBook: () => {
    fetches++;
    return new Promise(done => { resolve = done; });
  } }) },
  '../data/trades': store, '../../common/services/angelFeed': { feedEmitter },
  '../functions': { async recoverCloseOrders(orders) {
    recovered++;
    assert.equal(updates.at(-1).orderid, 'exit', 'apply broker exit status before recovery');
    assert.equal(orders[0].orderid, 'exit');
  } },
};
vm.runInNewContext(fs.readFileSync('src/liveTrading/services/orderReconciliation.js', 'utf8'), {
  module: moduleStub, exports: moduleStub.exports, require: name => mocks[name], console,
  setInterval: (_, ms) => { intervalMs = ms; return { unref() {} }; },
});
const updates = [];
(async () => {
  const service = moduleStub.exports;
  service.startOrderReconciliation(); service.startOrderReconciliation();
  assert.equal(feedEmitter.listenerCount('orderFeedConnected'), 1);
  assert.equal(fetches, 1);
  resolve({ status: true, data: [] }); await service.reconcileOrders();
  feedEmitter.on('orderUpdate', order => updates.push(order));
  feedEmitter.emit('orderFeedConnected');
  assert.equal(fetches, 2, 'reconnect must immediately fetch missed order state');
  feedEmitter.emit('orderFeedConnected');
  assert.equal(fetches, 2, 'concurrent reconnect events share one fetch');
  resolve({ status: true, data: [{ orderid: 'entry', status: 'complete' }] });
  await service.reconcileOrders();
  assert.equal(updates[0].status, 'complete'); assert.equal(updates[0].symboltoken, '123');
  Object.assign(trades[0], { trade_status: 'closing', exit_order_id: 'exit',
    currentOrder: [{ orderid: 'exit', transactiontype: 'SELL', status: 'open' }] });
  const recovery = service.reconcileOrders();
  resolve({ status: true, data: [{ orderid: 'exit', status: 'open' }] });
  await recovery;
  assert.equal(recovered, 1);
  assert.equal(intervalMs, 2000, 'closing orders checked on two-second watchdog');
  console.log('PASS: order reconnect immediately reconciles missed fills with one listener and one in-flight fetch');
})().catch(error => { console.error(error); process.exitCode = 1; });
