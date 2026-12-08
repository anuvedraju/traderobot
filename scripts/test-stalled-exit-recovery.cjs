const assert = require('node:assert/strict');
const { createCloseExecutor } = require('../src/liveTrading/trading/closeExecution');
function fixture(exchange = 'BFO') {
  let clock = 10000;
  const trade = { orderid: 'entry', symboltoken: '123', tradingsymbol: 'SENSEX_TEST', exchange,
    producttype: 'INTRADAY', quantity: 20, trade_status: 'closing', close_order_state: 'submitted',
    exit_order_id: 'exit', exit_submitted_at: new Date(1000).toISOString(),
    currentOrder: [{ orderid: 'exit', transactiontype: 'SELL', status: 'open' }] };
  const order = { orderid: 'exit', symboltoken: '123', exchange, producttype: 'INTRADAY',
    transactiontype: 'SELL', quantity: 20, filledshares: 0, status: 'open', ordertype: 'LIMIT', variety: 'NORMAL' };
  const modified = [];
  const api = { async getPosition() { return { status: true, data: [{ symboltoken: '123', exchange, producttype: 'INTRADAY', netqty: 20 }] }; },
    async modifyOrder(params) { modified.push(params); return { status: true, data: { orderid: 'exit' } }; },
    placeOrder() { assert.fail('Recovery must never submit a second sell'); },
    cancelOrder() { assert.fail('Recovery must never cancel an accepted exit'); } };
  const executor = createCloseExecutor({ getTrades: () => [trade], getSmartApi: () => api,
    updateTrade: (_, updates) => Object.assign(trade, updates), now: () => clock,
    logger: { log() {}, error() {} } });
  return { trade, order, api, modified, recover: () => executor.recoverCloseOrders([order]), advance: ms => { clock += ms; } };
}
(async () => {
  for (const exchange of ['BFO', 'NFO']) {
    const f = fixture(exchange);
    await f.recover();
    assert.equal(f.modified.length, 1);
    assert.equal(f.modified[0].orderid, 'exit');
    assert.equal(f.modified[0].ordertype, 'MARKET');
    assert.equal(f.modified[0].price, 0);
    assert.equal(f.modified[0].exchange, exchange);
    assert.equal(f.trade.trade_status, 'closing', 'modification is not a fill');
    await f.recover(); assert.equal(f.modified.length, 1, 'rate limited');
    f.advance(2000); await f.recover(); assert.equal(f.modified.length, 2, 'still-open exit refreshed again');
  }
  {
    const f = fixture(); f.order.filledshares = 5; f.trade.quantity = 15;
    await f.recover(); assert.equal(f.modified[0].quantity, 20, 'preserve total quantity including fills');
  }
  for (const status of ['complete', 'cancelled', 'rejected', 'pending', 'unknown', 'modify pending']) {
    const f = fixture(); f.order.status = status; await f.recover(); assert.equal(f.modified.length, 0, status);
  }
  for (const change of [
    f => { f.trade.exit_order_id = null; },
    f => { f.trade.reconciliation_required = true; },
    f => { f.trade.entry_pending = true; },
    f => { f.order.symboltoken = 'other'; },
    f => { f.order.producttype = 'CARRYFORWARD'; },
    f => { f.order.exchange = 'NFO'; },
    f => { f.order.filledshares = -1; },
    f => { f.order.filledshares = undefined; },
    f => { f.order.quantity = 40; },
    f => { f.trade.exit_submitted_at = new Date(9500).toISOString(); },
  ]) { const f = fixture(); change(f); await f.recover(); assert.equal(f.modified.length, 0); }
  {
    const f = fixture(); f.api.getPosition = async () => ({ status: true, data: [{ symboltoken: '123', exchange: 'BFO', producttype: 'INTRADAY', netqty: 0 }] });
    await f.recover(); assert.equal(f.modified.length, 0); assert.match(f.trade.close_order_error, /inventory changed/);
  }
  {
    const f = fixture(); let resolve;
    f.api.getPosition = () => new Promise(done => { resolve = done; });
    const first = f.recover(); await f.recover();
    f.trade.trade_status = 'closed'; f.trade.currentOrder[0].status = 'complete';
    resolve({ status: true, data: [{ symboltoken: '123', exchange: 'BFO', producttype: 'INTRADAY', netqty: 20 }] });
    await first; assert.equal(f.modified.length, 0, 'fill racing inventory await prevents modification');
  }
  {
    const f = fixture(); f.api.modifyOrder = async () => { throw new Error('response timeout'); };
    await f.recover(); assert.equal(f.trade.close_order_state, 'submitted');
    assert.match(f.trade.close_order_error, /timeout/);
    f.api.modifyOrder = async p => { f.modified.push(p); return { status: false, message: 'LPP rejection' }; };
    f.advance(2000); await f.recover(); assert.match(f.trade.close_order_error, /LPP/);
    assert.equal(f.modified[0].orderid, 'exit', 'retry modifies known order, never duplicates');
  }
  console.log('PASS: stalled BFO/NFO exits refresh same order; partial fills, throttle, terminal states, inventory, identity, races and ambiguous modify responses');
})().catch(error => { console.error(error); process.exitCode = 1; });
