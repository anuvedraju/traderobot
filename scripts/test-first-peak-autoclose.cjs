const assert = require('node:assert/strict');
const { createPositionStrategy } = require('../src/common/trading/positionStrategy');
const { createTradeActionHandler } = require('../src/liveTrading/trading/tradeActions');
const logger = { log() {}, warn() {}, error(message) { throw new Error(message); } };

(async () => {
  for (const exchange of ['NFO', 'BFO']) {
    const trades = ['default', 'manual'].map(orderid => ({
      orderid, symboltoken: '123', exchange, trade_status: 'running',
      highest_profit: 1900, profit_loss: 1900, stop_loss: 800,
    }));
    const updateTrade = (id, patch) => Object.assign(trades.find(t => t.orderid === id), patch);
    const closes = [];
    const action = createTradeActionHandler({ socket: { emit() { assert.fail('Unexpected action error'); } },
      getTrades: () => trades, updateTrade, closeTrade: id => closes.push(id), logger });
    await action({ token: '123', orderid: 'manual', type: 'first_peak_autoclose', enabled: false });
    assert.equal(trades[0].first_peak_autoclose, undefined, 'another entry sharing the token stays at default');
    assert.equal(trades[1].first_peak_autoclose, false);
    await action({ token: '123', orderid: 'manual', type: 'first_peak_autoclose', enabled: 'true' });
    assert.equal(trades[1].first_peak_autoclose, false, 'reject non-boolean values');
    const strategy = createPositionStrategy({ updateTrade, closeTrade: id => closes.push(id),
      startSearchCooldown() {}, logger });
    trades.forEach(trade => strategy.manageRunningTrade(trade, trade.symboltoken));
    assert.deepEqual(closes, ['default'], 'default exits, manual stays open above first peak');
    await action({ token: '123', orderid: 'manual', type: '70%' });
    trades[1].profit_loss = 1330;
    strategy.manageRunningTrade(trades[1], '123');
    assert.deepEqual(closes, ['default', 'manual'], 'manual trade exits at selected trailing percentage');
    assert.equal(trades[1].trade_status, 'closing');
    trades[1].trade_status = 'running';
    trades[1].profit_loss = 2000;
    await action({ token: '123', orderid: 'manual', type: 'first_peak_autoclose', enabled: true });
    strategy.manageRunningTrade(trades[1], '123');
    assert.deepEqual(closes, ['default', 'manual', 'manual'], 'auto-close can be re-enabled');
  }
  console.log('PASS: first peak default, per-entry isolation, boolean validation, manual trailing, and re-enabling for NFO/BFO');
})().catch(error => { console.error(error); process.exitCode = 1; });
