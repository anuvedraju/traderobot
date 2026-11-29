/** Broker-authoritative recovery gate. It never places, cancels, or retries orders. */
function createTradingRecovery({ store, getApi, logger = console }) {
  let state = { ready: false, checkedAt: null, reason: 'Broker recovery has not completed' };
  let inFlight;
  const status = order => String(order.orderstatus || order.status || '').trim().toLowerCase().replace(/^canceled$/, 'cancelled');
  const key = row => `${row.exchange}:${row.producttype || 'INTRADAY'}:${row.symboltoken}`;
  function rows(response, name) {
    const body = response?.data && !Array.isArray(response.data) ? response.data : response;
    if (response?.status === false || response?.success === false || body?.status === false || body?.success === false || !Array.isArray(body?.data)) {
      throw new Error(`Cannot reconcile broker ${name}`);
    }
    return body.data;
  }
  async function run() {
    state = { ...state, ready: false, reason: 'Reconciling saved trades with broker orders and positions' };
    const snapshot = store.readTradeSnapshot();
    const api = getApi();
    const [bookResponse, positionsResponse] = await Promise.all([api.getOrderBook(), api.getPosition()]);
    const book = rows(bookResponse, 'orders'), positions = rows(positionsResponse, 'positions');
    const known = new Map(book.map(order => [String(order.orderid), order]));
    // Live entries (including a tagged accepted order adopted by automation)
    // take precedence over a snapshot read before the broker request.
    const merged = new Map(snapshot.map(trade => [String(trade.orderid), trade]));
    for (const trade of store.getTrades()) merged.set(String(trade.orderid), trade);
    const candidates = [...merged.values()].filter(trade => !trade.recovery_placeholder).map(trade => ({ ...trade, currentOrder: (Array.isArray(trade.currentOrder) ? trade.currentOrder : []).map(order => ({ ...order })) }));
    const { createOrderLifecycle } = require('../modules/trading/orderLifecycle');
    const normalize = require('../modules/trading/normalization');
    const lifecycle = createOrderLifecycle({
      getTrades: () => candidates, getActiveTrades: () => candidates.filter(trade => trade.trade_status === 'running'),
      addTrade: () => null,
      updateTrade: (id, updates) => { const trade = candidates.find(row => String(row.orderid) === String(id)); if (trade) Object.assign(trade, updates); },
      setPnL() {}, ...normalize, logger,
    });
    const problems = [];
    for (const trade of candidates) {
      if (['closed', 'cancelled', 'rejected'].includes(trade.trade_status)) continue;
      const entry = known.get(String(trade.orderid));
      if (entry) lifecycle.handleOrderUpdate({ ...entry, symboltoken: entry.symboltoken || trade.symboltoken,
        transactiontype: entry.transactiontype || 'BUY', status: status(entry) });
      for (const child of [...(trade.currentOrder || [])]) {
        if (child.transactiontype !== 'SELL') continue;
        const order = known.get(String(child.orderid));
        if (order) lifecycle.handleOrderUpdate({ ...order, symboltoken: order.symboltoken || trade.symboltoken,
          transactiontype: 'SELL', status: status(order) });
        else if (!['complete', 'cancelled', 'rejected'].includes(status(child))) problems.push(`Unverified exit ${child.orderid}`);
      }
      if (!entry && !['running', 'closing', 'closed'].includes(trade.trade_status)) problems.push(`Unverified entry ${trade.orderid}`);
      if (trade.close_order_state === 'submitting') {
        trade.close_order_state = 'verify_required';
        trade.close_order_error = 'Restart interrupted close submission; verify broker exits before retrying';
      }
      if (trade.close_order_state === 'verify_required' || trade.reconciliation_required) problems.push(`Uncertain execution for ${trade.orderid}`);
    }
    const holdings = new Map(), positionMetadata = new Map();
    for (const row of positions) {
      const quantity = Number(row.netqty);
      if (!row.symboltoken || !row.exchange || !Number.isSafeInteger(quantity)) throw new Error('Invalid broker position quantity or identity');
      const instrument = key(row), total = (holdings.get(instrument) || 0) + quantity;
      if (!Number.isSafeInteger(total)) throw new Error('Invalid aggregate broker position quantity');
      holdings.set(instrument, total); positionMetadata.set(instrument, row);
    }
    const totals = new Map();
    for (const trade of candidates) {
      if (['running', 'closing'].includes(trade.trade_status)) {
        const quantity = Number(trade.quantity);
        if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error(`Invalid saved position quantity for ${trade.orderid}`);
        const total = (totals.get(key(trade)) || 0) + quantity;
        if (!Number.isSafeInteger(total)) throw new Error('Invalid aggregate local position quantity');
        totals.set(key(trade), total);
      }
    }
    const verified = new Set();
    for (const instrument of new Set([...holdings.keys(), ...totals.keys()])) {
      const held = holdings.get(instrument) || 0, local = totals.get(instrument) || 0;
      if (held !== local) {
        problems.push(`Broker/local inventory mismatch: ${instrument}`);
        const active = candidates.filter(trade => key(trade) === instrument && ['running', 'closing'].includes(trade.trade_status));
        if (held >= 0 && held < local && active.length === 1 && !active[0].entry_pending) {
          // An external exit while offline can reduce a uniquely identified
          // position. Protect its verified residual instead of restoring too
          // many shares; keep automation gated because exit PnL is unresolved.
          const trade = active[0];
          trade.reconciliation_required = true;
          trade.recovery_quantity_adjusted = true;
          if (held === 0) { trade.trade_status = 'closed'; trade.closed_at = new Date().toISOString(); }
          else { trade.quantity = held; trade.remaining_quantity = held; }
          verified.add(instrument);
        } else if (held > local) {
          // Additional unowned broker exposure must not be assigned to a saved
          // entry, but known saved quantities still need their existing stops.
          verified.add(instrument);
        }
      } else verified.add(instrument);
    }
    // Keep unresolved entries visible and subscribed, with automation gated.
    // Never invent per-entry allocation for an ambiguous aggregate position.
    for (const trade of candidates) {
      if (['running', 'closing'].includes(trade.trade_status) && !verified.has(key(trade))) {
        trade.reconciliation_required = true;
        trade.recovery_error = 'Broker inventory cannot be allocated to this entry; verify before changing it';
      }
    }
    // Expose unowned inventory without applying an arbitrary stop-loss policy.
    for (const [instrument, held] of holdings) {
      const position = positionMetadata.get(instrument);
      const owned = candidates.filter(trade => key(trade) === instrument && ['running', 'closing'].includes(trade.trade_status))
        .reduce((sum, trade) => sum + Number(trade.quantity), 0);
      const unowned = held < 0 ? held : held - owned;
      if (unowned === 0 || (held >= 0 && unowned < 0)) continue;
      candidates.push({
        orderid: `recovery:${key(position)}`, symboltoken: String(position.symboltoken),
        tradingsymbol: position.tradingsymbol || position.symboltoken, exchange: position.exchange,
        producttype: position.producttype || 'INTRADAY', transactiontype: unowned < 0 ? 'SELL' : 'BUY',
        quantity: Math.abs(unowned), recovery_net_quantity: unowned, recovery_placeholder: true,
        buy_price: Number(position.buyavgprice || position.netprice || 0),
        trade_status: 'reconciliation_required', reconciliation_required: true,
        order_source: 'angelone', execution_source: null, currentOrder: [],
        recovery_error: 'Unowned broker exposure; recover its entry and risk settings before managing automatically',
        updatedAt: new Date().toISOString(),
      });
    }
    store.restoreTrades(candidates, { reconciled: true });
    // Preserve in-memory orders created while I/O was pending. A new unresolved
    // trade must gate automation until the next authoritative check.
    for (const trade of store.getTrades()) {
      if (trade.reconciliation_required || trade.close_order_state === 'verify_required') problems.push(`Uncertain execution for ${trade.orderid}`);
    }
    state = { ready: problems.length === 0, checkedAt: new Date().toISOString(), reason: problems.length ? [...new Set(problems)].join('; ') : null };
    return { ...state };
  }
  return {
    isReady: () => state.ready,
    getRecoveryStatus: () => ({ ...state }),
    recover() {
      if (inFlight) return inFlight;
      inFlight = run().catch(error => {
        state = { ready: false, checkedAt: new Date().toISOString(), reason: error.message };
        logger.error('Trading recovery incomplete:', error.message);
        return { ...state };
      }).finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}
let instance;
function getInstance() {
  if (!instance) instance = createTradingRecovery({
    store: require('../data/trades'), getApi: () => require('../controllers/authorizationController').getSmartApi(),
  });
  return instance;
}
module.exports = {
  createTradingRecovery,
  recover: () => getInstance().recover(),
  recoverTradingState: () => getInstance().recover(),
  isReady: () => getInstance().isReady(),
  getRecoveryStatus: () => getInstance().getRecoveryStatus(),
};
