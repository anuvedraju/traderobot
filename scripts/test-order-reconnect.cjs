const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const feedEmitter = new EventEmitter();
let fetches = 0, resolve;
const store = { getTrades: () => [{ orderid: 'entry', symboltoken: '123', trade_status: 'pending' }] };
const moduleStub = { exports: {} };
const mocks = {
  '../controllers/authorizationController': { getSmartApi: () => ({ getOrderBook: () => {
    fetches++;
    return new Promise(done => { resolve = done; });
  } }) },
  '../data/trades': store, './angelFeed': { feedEmitter },
};
vm.runInNewContext(fs.readFileSync('src/services/orderReconciliation.js', 'utf8'), {
  module: moduleStub, exports: moduleStub.exports, require: name => mocks[name], console,
  setInterval: () => ({ unref() {} }),
});
(async () => {
  const service = moduleStub.exports;
  service.startOrderReconciliation(); service.startOrderReconciliation();
  assert.equal(feedEmitter.listenerCount('orderFeedConnected'), 1);
  assert.equal(fetches, 1);
  resolve({ status: true, data: [] }); await service.reconcileOrders();
  const updates = []; feedEmitter.on('orderUpdate', order => updates.push(order));
  feedEmitter.emit('orderFeedConnected');
  assert.equal(fetches, 2, 'reconnect must immediately fetch missed order state');
  feedEmitter.emit('orderFeedConnected');
  assert.equal(fetches, 2, 'concurrent reconnect events share one fetch');
  resolve({ status: true, data: [{ orderid: 'entry', status: 'complete' }] });
  await service.reconcileOrders();
  assert.equal(updates[0].status, 'complete'); assert.equal(updates[0].symboltoken, '123');
  console.log('PASS: order reconnect immediately reconciles missed fills with one listener and one in-flight fetch');
})().catch(error => { console.error(error); process.exitCode = 1; });
