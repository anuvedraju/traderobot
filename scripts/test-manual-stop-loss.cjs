const assert = require('node:assert/strict');
const harness = require('./helpers/managementHarness.cjs');
const flush = () => new Promise(setImmediate);
(async () => {
  for (const exchange of ['BFO', 'NFO']) {
    let h = harness(exchange), trade = h.add({ stop_loss: 2000 });
    h.tick(285); assert.equal(trade.stop_loss, 2000);
    h.tick(290); assert.equal(trade.stop_loss, 800);
    assert.equal(h.submissions.length, 0, '800 is a loss limit, not a positive-profit floor');
    await h.action({ type: '450' });
    h.store.addTrade({ orderid: 'entry', symboltoken: '123', tradingsymbol: 'TEST', transactiontype: 'BUY',
      order_source: 'Traderobot', stop_loss: 2000 });
    assert.equal(trade.stop_loss, 450, 'late order response must not replace a manual stop');
    h.tick(300); h.tick(280); assert.equal(trade.stop_loss, 450, 'manual SL survives higher peaks and pullbacks');
    h.tick(155); await flush();
    assert.equal(h.submissions.length, 1, 'manual loss limit still closes at -450');

    h = harness(exchange); trade = h.add({ stop_loss: 2000 });
    h.tick(290); await h.action({ type: '0' });
    assert.equal(trade.stop_loss, 0);
    h.tick(300); h.tick(200.01); assert.equal(h.submissions.length, 0);
    assert.equal(trade.stop_loss, 0, 'zero is a real stop, never fallback 800');
    h.tick(200); await flush(); assert.equal(h.submissions.length, 1, 'zero SL closes at break-even');

    h = harness(exchange); trade = h.add({ stop_loss: 450 });
    h.tick(290); assert.equal(trade.stop_loss, 450, 'automatic tightening must not widen a tighter entry stop');
    for (const type of ['800', '450', '10', '0']) {
      await h.action({ type }); h.tick(300);
      assert.equal(trade.stop_loss, Number(type), 'manual button remains authoritative above peak 850');
    }
    const zero = h.add({ orderid: 'zero-entry', stop_loss: 0 });
    assert.equal(zero.stop_loss, 0, 'store must preserve explicitly configured zero');
  }
  console.log('PASS: shared BFO/NFO loss-only tightening, manual precedence, zero break-even, and no automatic stop widening');
})().catch(error => { console.error(error); process.exitCode = 1; });
