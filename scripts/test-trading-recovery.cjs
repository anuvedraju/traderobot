const assert = require('node:assert/strict');
const { createTradingRecovery } = require('../src/liveTrading/services/tradingRecovery');
const silent = { log() {}, warn() {}, error() {} };
const entry = fields => ({ orderid: 'entry', symboltoken: '123', tradingsymbol: 'TEST', exchange: 'NFO', producttype: 'INTRADAY',
  transactiontype: 'BUY', trade_status: 'running', buy_price: 200, quantity: 10, highest_profit: 300,
  stop_loss: 450, stop_loss_manual: true, execution_source: 'TELEGRAM_AUTO', execution_tag: 'TAunique',
  currentOrder: [], ...fields });
function fixture(snapshot, orders, positions) {
  const live = [], subscriptions = [];
  let bookCalls = 0;
  const store = {
    readTradeSnapshot: () => structuredClone(snapshot), getTrades: () => live,
    restoreTrades(rows) { live.splice(0, live.length, ...rows);
      rows.forEach(row => { if (['running','closing'].includes(row.trade_status)) subscriptions.push(row.symboltoken); });
    },
  };
  const api = { getOrderBook: async () => { bookCalls++; return { status: true, data: orders }; },
    getPosition: async () => ({ status: true, data: positions }) };
  return { recovery: createTradingRecovery({ store, getApi: () => api, logger: silent }), live, subscriptions, api,
    get bookCalls() { return bookCalls; } };
}
(async () => {
  const position = quantity => ({ symboltoken: '123', exchange: 'NFO', producttype: 'INTRADAY', netqty: quantity });
  const brokerEntry = { orderid: 'entry', symboltoken: '123', transactiontype: 'BUY', status: 'complete', quantity: 10, averageprice: 200 };
  let f = fixture([entry()], [brokerEntry], [position(10)]);
  assert.equal(f.recovery.isReady(), false);
  await Promise.all([f.recovery.recover(), f.recovery.recover()]);
  assert.equal(f.bookCalls, 1); assert.equal(f.recovery.isReady(), true);
  assert.equal(f.live[0].stop_loss, 450); assert.equal(f.live[0].highest_profit, 300);
  assert.equal(f.live[0].execution_source, 'TELEGRAM_AUTO'); assert.deepEqual(f.subscriptions, ['123']);

  f = fixture([entry()], [brokerEntry], [position(20)]);
  await f.recovery.recover(); assert.equal(f.recovery.isReady(), false);
  assert.equal(f.live.length, 2);
  assert.equal(f.live.find(trade => trade.orderid === 'entry').quantity, 10);
  assert.equal(f.live.find(trade => trade.recovery_placeholder).quantity, 10, 'extra unowned quantity is separate from the managed entry');
  assert.equal(f.live.find(trade => trade.recovery_placeholder).trade_status, 'reconciliation_required');
  f = fixture([entry()], [brokerEntry], [position(10), position(10)]);
  await f.recovery.recover(); assert.equal(f.live.find(trade => trade.recovery_placeholder).quantity, 10, 'duplicate broker rows aggregate before computing extra exposure');
  f = fixture([], [], [position(-5)]);
  await f.recovery.recover(); assert.equal(f.recovery.isReady(), false);
  assert.equal(f.live[0].quantity, 5); assert.equal(f.live[0].transactiontype, 'SELL');
  f = fixture([], [], [position(1.5)]);
  await f.recovery.recover(); assert.equal(f.recovery.isReady(), false); assert.equal(f.live.length, 0);

  f = fixture([entry({ trade_status: 'pending', highest_profit: 0 })], [brokerEntry], [position(10)]);
  await f.recovery.recover(); assert.equal(f.live[0].trade_status, 'running', 'missed offline fills are restored from broker');

  f = fixture([entry({ currentOrder: [{ orderid: 'exit', transactiontype: 'SELL', status: 'open', quantity: 10 }] })],
    [brokerEntry, { orderid: 'exit', symboltoken: '123', status: 'open', quantity: 10, filledshares: 2, averageprice: 210 }], [position(8)]);
  await f.recovery.recover(); assert.equal(f.recovery.isReady(), true);
  assert.equal(f.live[0].quantity, 8); assert.equal(f.live[0].realized_profit_loss, 20);

  f = fixture([entry()], [brokerEntry], [position(6)]);
  await f.recovery.recover(); assert.equal(f.recovery.isReady(), false, 'unexplained inventory changes gate new automation');
  assert.equal(f.live[0].quantity, 6, 'the verified unique residual still receives existing live management');
  assert.equal(f.live[0].stop_loss, 450); assert.equal(f.live[0].reconciliation_required, true);

  f = fixture([entry(), entry({ orderid: 'second' })], [brokerEntry], [position(6)]);
  await f.recovery.recover(); assert.equal(f.recovery.isReady(), false);
  assert.equal(f.live.length, 2, 'ambiguous entries remain visible without guessing ownership');
  assert.equal(f.live.every(trade => trade.reconciliation_required), true);

  f = fixture([], [], [position(10)]);
  await f.recovery.recover(); assert.equal(f.recovery.isReady(), false, 'unowned broker positions block new entries');
  assert.equal(f.live[0].trade_status, 'reconciliation_required');
  assert.equal(f.live[0].quantity, 10);
  f.live.push(entry());
  await f.recovery.recover();
  assert.equal(f.recovery.isReady(), true, 'a durably tagged adopted order can replace unowned exposure on a later check');
  assert.equal(f.live.length, 1); assert.equal(f.live[0].orderid, 'entry');
  f = fixture([], [], []); f.api.getPosition = async () => { throw new Error('offline'); };
  await f.recovery.recover(); assert.equal(f.recovery.isReady(), false); assert.equal(f.live.length, 0);
  f = fixture([entry()], [brokerEntry], [position(10)]); f.api.getOrderBook = async () => ({ status: false, data: [] });
  await f.recovery.recover(); assert.equal(f.recovery.isReady(), false);
  console.log('PASS: broker-authoritative startup recovery, persisted risk/source, missed/partial fills, single-flight, and fail-closed mismatched inventory');
})().catch(error => { console.error(error); process.exitCode = 1; });
