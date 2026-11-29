const assert = require('node:assert/strict');
const harness = require('./helpers/managementHarness.cjs');
for (const stop of [450, 0]) {
  const h = harness();
  const tag = `TAtrusted${stop}`;
  h.feedEmitter.emit('entryIntent', { executionTag: tag, stop_loss: stop,
    execution_source: 'TELEGRAM_AUTO', telegram_signal_id: 'signal', trail: '50%', take_profit: 1000 });
  // Broker feed arrives before the HTTP placement response/addTrade call.
  const fill = { orderid: 'fast', tradingsymbol: 'TEST', transactiontype: 'BUY', quantity: 10,
    averageprice: 200, status: 'complete', ordertag: tag };
  h.order(fill);
  const trade = h.store.getTrades()[0];
  assert.equal(trade.stop_loss, stop, 'the first visible fill already has requested protection');
  assert.equal(trade.execution_source, 'TELEGRAM_AUTO');
  assert.equal(trade.telegram_signal_id, 'signal'); assert.equal(trade.execution_tag, tag);
  assert.equal(trade.order_source, 'Traderobot'); assert.equal(trade.take_profit, 1000);
  h.store.updateTrade('fast', { stop_loss: 10, stop_loss_manual: true });
  h.order(fill);
  h.store.addTrade({ ...fill, symboltoken: '123', exchange: 'BFO', buy_price: 200,
    stop_loss: stop, order_source: 'Traderobot', execution_source: 'TELEGRAM_AUTO', execution_tag: tag });
  assert.equal(trade.stop_loss, 10, 'neither feed replay nor the late HTTP response overrides manual risk');
}
const h = harness();
h.feedEmitter.emit('entryIntent', { executionTag: 'other-tag', stop_loss: 450, execution_source: 'TELEGRAM_AUTO' });
h.order({ orderid: 'external', tradingsymbol: 'TEST', transactiontype: 'BUY', quantity: 10,
  averageprice: 200, status: 'complete', ordertag: 'unrelated' });
assert.equal(h.store.getTrades()[0].stop_loss, 2000, 'unrelated external buys retain established risk defaults');
console.log('PASS: trusted pre-submission entry intents protect fast fills with SL450/0, exact source identity, and manual-stop precedence');
