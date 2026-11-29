const { AutomatedTrading } = require('./automatedTrading');
const { getSmartApi } = require('../../controllers/authorizationController');
const { getFeedStatus, feedEmitter } = require('../../services/angelFeed');
const { proposalQuote } = require('../../plugins/telegramSignals/proposalQuote');
const { placeOrder } = require('../../controllers/orderController');

function createAutomation(manager) {
  return new AutomatedTrading({ manager, getApi: getSmartApi, quote: signal => proposalQuote(signal, getSmartApi, {requireFresh:true}),
    health() {
      try {
        const recovery = require('../../services/tradingRecovery').getRecoveryStatus();
        const feed = getFeedStatus();
        return { brokerReady: Boolean(feed.isFeedConnected && feed.isOrderFeedConnected && feed.isSessionActive), ready: recovery.ready && feed.isFeedConnected && feed.isOrderFeedConnected && feed.isSessionActive,
          reason: !recovery.ready ? recovery.reason : 'Market, order feed or broker session unavailable' };
      } catch (_) { return { ready: false, reason: 'Broker startup reconciliation incomplete' }; }
    },
    async adopt(signal, order) {
      const store = require('../../data/trades');
      const original = signal.orderProposal.order;
      const existing = store.getTrades().find(trade => String(trade.orderid) === String(order.orderid));
      if (existing?.execution_source === 'TELEGRAM_AUTO' && existing.telegram_signal_id === signal.id) {
        feedEmitter.emit('orderUpdate', order);
        return false;
      }
      // Adopt an imported fast fill once. Preserve any tighter stop already
      // applied while its HTTP outcome was unknown, including a manual choice.
      const importedDefault = existing?.order_source !== 'Traderobot' && existing?.stop_loss === 2000;
      const stop = existing && !importedDefault && Number.isFinite(Number(existing.stop_loss))
        ? Math.min(Number(existing.stop_loss), Number(original.stoploss)) : original.stoploss;
      store.addTrade({ ...original, orderid: String(order.orderid), buy_price: original.price,
        order_source: 'Traderobot', ordertag: 'Traderobot', execution_source: 'TELEGRAM_AUTO',
        telegram_signal_id: signal.id, execution_tag: signal.executionTag,
        stop_loss: stop, trade_status: 'pending' });
      feedEmitter.emit('orderUpdate', order);
      return true;
    },
    afterRecovery: () => require('../../services/tradingRecovery').recover(),
    async submit(body, executionContext) {
      let code = 200, payload;
      const response = { status(value) { code = value; return response; }, json(value) { payload = value; return response; } };
      const check = executionContext.beforeSubmit;
      const context = { ...executionContext, beforeSubmit() {
        check();
        feedEmitter.emit('entryIntent', { executionTag: executionContext.brokerTag,
          stop_loss: body.stoploss, execution_source: executionContext.source,
          telegram_signal_id: executionContext.signalId, trail: '50%', take_profit: body.take_profit });
      } };
      try { await placeOrder({ body, executionContext: context }, response); }
      catch (_) { return { code: 502, payload: { success: false, error: 'Order submission status unknown' } }; }
      return { code, payload };
    },
  });
}
module.exports = { createAutomation };
