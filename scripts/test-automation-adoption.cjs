const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const harness = require('./helpers/managementHarness.cjs');
const h = harness(); let intent;
h.feedEmitter.on('entryIntent', value => { intent = value; });
const manager = { store: {}, closed: false };
const mocks = {
  './automatedTrading': { AutomatedTrading: class { constructor(options) { Object.assign(this, options); } } },
  '../../controllers/authorizationController': { getSmartApi() {} },
  '../../services/angelFeed': { feedEmitter: h.feedEmitter, getFeedStatus: () => ({}) },
  '../../plugins/telegramSignals/proposalQuote': {},
  '../../controllers/orderController': { placeOrder: async (req, res) => { req.executionContext.beforeSubmit(); res.status(200).json({ success: true }); } },
  '../../data/trades': h.store,
};
const moduleStub = { exports: {} };
vm.runInNewContext(fs.readFileSync('src/modules/automation/runtime.js', 'utf8'), {
  module: moduleStub, exports: moduleStub.exports, require: name => { assert.ok(name in mocks, name); return mocks[name]; },
});
const runtime = moduleStub.exports.createAutomation(manager);
const signal = { id: 's', executionTag: 'TA123', orderProposal: { order: { tradingsymbol: 'TEST', symboltoken: '123', exchange: 'BFO',
  producttype: 'INTRADAY', quantity: 10, transactiontype: 'BUY', stoploss: 450, price: 150 } } };
const filled = { orderid: 'auto', symboltoken: '123', exchange: 'BFO', tradingsymbol: 'TEST', transactiontype: 'BUY',
  quantity: '10', filledshares: '10', averageprice: '151', status: 'complete', ordertag: 'TA123' };
(async () => {
  // Simulate fill feed winning against a timed-out HTTP placement response.
  h.order(filled);
  assert.equal(h.store.getTrades()[0].stop_loss, 2000);
  await runtime.adopt(signal, filled);
  let trade = h.store.getTrades()[0];
  assert.equal(trade.stop_loss, 450); assert.equal(trade.buy_price, 151); assert.equal(trade.execution_source, 'TELEGRAM_AUTO');
  h.store.updateTrade('auto', { stop_loss: 10 });
  await runtime.adopt(signal, filled); assert.equal(trade.stop_loss, 10, 'periodic adoption cannot widen a tightened stop');
  h.store.addTrade({ ...trade, stop_loss: 450, order_source: 'Traderobot' });
  assert.equal(trade.stop_loss, 10, 'late HTTP response cannot widen a tightened stop');
  h.store.updateTrade('auto', { stop_loss: 0, stop_loss_manual: true });
  await runtime.adopt(signal, filled); assert.equal(trade.stop_loss, 0);
  h.order({ ...filled, orderid: 'larger' });
  await runtime.adopt({ ...signal, id: 'larger-signal', orderProposal: { order: { ...signal.orderProposal.order, stoploss: 3000 } } }, { ...filled, orderid: 'larger' });
  assert.equal(h.store.getTrades().find(row => row.orderid === 'larger').stop_loss, 3000, 'external import default must yield to the intended initial amount');
  let guarded = false;
  await runtime.submit(signal.orderProposal.order, { source: 'TELEGRAM_AUTO', signalId: 's', brokerTag: 'TA123', beforeSubmit() { guarded = true; } });
  assert.equal(guarded, true); assert.equal(intent.stop_loss, 450); assert.equal(intent.executionTag, 'TA123');
  console.log('PASS: fast-fill adoption restores intended risk/source once, preserves tightened/manual stops, and publishes trusted entry intent');
})().catch(error => { console.error(error); process.exitCode = 1; });
