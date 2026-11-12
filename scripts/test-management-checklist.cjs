const assert = require('node:assert/strict');
const harness = require('./helpers/managementHarness.cjs');
const flush = () => new Promise(setImmediate);

(async () => {
  for (const exchange of ['BFO', 'NFO']) {
    // 1. Loss is compared with the negative SL amount, including exact equality.
    let h = harness(exchange), trade = h.add();
    h.tick(120.01); await flush(); assert.equal(h.submissions.length, 0);
    h.tick(120); h.tick(119); await flush();
    assert.equal(h.submissions.length, 1);
    assert.equal(h.submissions[0].ordertype, 'MARKET');
    assert.equal(trade.trade_status, 'closing');

    // 2. Repeated frontend market-close requests share one broker submission.
    h = harness(exchange); h.add();
    await Promise.all(Array.from({ length: 8 }, () => h.action({ type: 'M' })));
    assert.equal(h.submissions.length, 1);
    assert.equal(h.submissions[0].ordertype, 'MARKET');

    // 3. Preserve the existing strict >1800 boundary, common to both exchanges.
    h = harness(exchange); trade = h.add();
    h.tick(380); await flush(); assert.equal(h.submissions.length, 0);
    h.tick(380.01); h.tick(390); await flush(); assert.equal(h.submissions.length, 1);

    // 4. Peak PnL >850 sets SL 800; equality does not.
    h = harness(exchange); trade = h.add({ stop_loss: 2000 });
    h.tick(285); assert.equal(trade.stop_loss, 2000);
    h.tick(285.01); assert.equal(trade.stop_loss, 800);

    // 5. Broker-app buys import once and stay running until a management exit.
    h = harness(exchange);
    const buy = { orderid: 'angel-entry', tradingsymbol: 'TEST', transactiontype: 'BUY', quantity: '10', averageprice: '200', status: 'complete' };
    h.order(buy); h.order(buy); h.order(buy); await flush();
    assert.equal(h.store.getTrades().length, 1);
    trade = h.store.getTrades()[0];
    assert.equal(trade.order_source, 'angelone'); assert.equal(trade.trade_status, 'running');
    assert.equal(h.submissions.length, 0);

    // 6. Frontend settings reach backend state and drive the next management tick.
    for (const value of ['0', '10', '450', '800']) {
      await h.action({ type: value }); assert.equal(trade.stop_loss, Number(value));
    }
    for (const value of ['50%', '70%']) {
      await h.action({ type: value }); assert.equal(trade.target, Number(value.slice(0, -1)));
    }
    h.tick(300); h.tick(270); await flush(); assert.equal(h.submissions.length, 1);

    // 7. A tracked sell still accepts updates while its entry is closing.
    const exitId = trade.currentOrder[0].orderid;
    h.order({ orderid: exitId, transactiontype: 'SELL', status: 'modified', price: 269, quantity: 10 });
    assert.equal(trade.currentOrder[0].status, 'modified');
    assert.equal(trade.currentOrder[0].price, 269);

    // 8. Replayed fills cannot duplicate entries, submit again or reopen history.
    h.order({ orderid: exitId, transactiontype: 'SELL', status: 'complete', averageprice: 269, quantity: 10 });
    h.order(buy); h.order(buy); h.tick(100); await flush();
    assert.equal(trade.trade_status, 'closed'); assert.equal(h.store.getTrades().length, 1);
    assert.equal(h.submissions.length, 1);
  }

  // Frontend actions must identify the selected entry when tokens are shared.
  const h = harness();
  const first = h.add({ orderid: 'first' }), second = h.add({ orderid: 'second' });
  await h.action({ orderid: 'first', type: '450' });
  assert.equal(first.stop_loss, 450); assert.equal(second.stop_loss, 800);
  await h.action({ orderid: 'second', type: '70%' });
  assert.equal(first.target, undefined); assert.equal(second.target, 70);
  await h.action({ type: '10' });
  assert.equal(first.stop_loss, 450); assert.equal(second.stop_loss, 800, 'ambiguous legacy actions must not affect an arbitrary entry');
  await h.action({ type: 'M' });
  assert.equal(h.submissions.length, 0, 'ambiguous market-close action must not choose an entry');
  await h.action({ orderid: 'second', type: 'M' });
  assert.equal(first.trade_status, 'running'); assert.equal(second.trade_status, 'closing');
  assert.equal(h.submissions.length, 1);

  // Multiple sell children remain distinct, and delayed pending messages cannot
  // revive a cancelled sell. A broker-app sell is linked only to a unique entry.
  const sells = harness(); const entry = sells.add();
  sells.order({ orderid: 'sell-one', transactiontype: 'SELL', status: 'open', quantity: 5, price: 250 });
  sells.order({ orderid: 'sell-two', transactiontype: 'SELL', status: 'trigger pending', quantity: 5, price: 150 });
  sells.order({ orderid: 'sell-one', transactiontype: 'SELL', status: 'modified', quantity: 5, price: 260 });
  assert.equal(entry.currentOrder.length, 2);
  assert.equal(entry.currentOrder.find(order => order.orderid === 'sell-one').price, 260);
  sells.order({ orderid: 'sell-two', transactiontype: 'SELL', status: 'cancelled', quantity: 5 });
  sells.order({ orderid: 'sell-two', transactiontype: 'SELL', status: 'open', quantity: 5 });
  assert.equal(entry.currentOrder.find(order => order.orderid === 'sell-two').status, 'cancelled');

  const linked = harness();
  const older = linked.add({ orderid: 'older' }), newer = linked.add({ orderid: 'newer' });
  linked.store.addTrade({ orderid: 'new-exit', entry_orderid: 'newer', symboltoken: '123',
    tradingsymbol: 'TEST', exchange: 'BFO', producttype: 'INTRADAY', transactiontype: 'SELL', quantity: 10 });
  assert.equal(older.currentOrder[0].transactiontype, 'BUY');
  assert.equal(newer.currentOrder[0].orderid, 'new-exit', 'frontend sell must attach to selected entry');
  console.log('PASS: eight management conditions through production backend paths for BFO/NFO, plus frontend entry identity');
})().catch(error => { console.error(error); process.exitCode = 1; });
