// Each executor owns its in-flight locks. Broker/state dependencies are injected
// so execution can be verified offline without starting sessions or feeds.
function createCloseExecutor({ prepareSell, getSmartApi, getTrades, updateTrade, feedEmitter, logger, flushTradeSnapshot = () => {}, now = Date.now }) {
  const console = logger;

  const closingEntries = new Set();
  const recoveryAttempts = new Map();
  const EXIT_REFRESH_MS = 2000;

  function brokerBody(response) {
    return response?.data && !Array.isArray(response.data) ? response.data : response;
  }

  function brokerRejected(response) {
    const body = brokerBody(response);
    return response?.status === false || response?.success === false ||
      body?.status === false || body?.success === false;
  }

  // Submit once per entry. Accepted orders stay pending until a broker fill;
  // lost/ambiguous submission responses require verification, never a blind retry.
  async function closeTrade(symbol) {
    const trade = getTrades().find(trade =>
      ["running", "closing"].includes(trade.trade_status) &&
      [trade.orderid, trade.symboltoken, trade.tradingsymbol].some(value => String(value) === String(symbol)));
    if (!trade) return;

    const identifier = trade.orderid || trade.symboltoken;
    const key = String(identifier);
    if (closingEntries.has(key) ||
        ["submitting", "submitted", "verify_required"].includes(trade.close_order_state)) return;

    closingEntries.add(key);
    let submitting = false;
    let rejected = false;
    let cancellationUncertain = false;
    try {
      if (!trade.tradingsymbol || !trade.symboltoken || !trade.quantity) {
        throw new Error("Incomplete trade data, cannot place close order");
      }
      updateTrade(identifier, { trade_status: "closing", close_order_error: null,
        close_requested_at: new Date().toISOString() });
      const smartApi = getSmartApi();
      if (trade.entry_pending) {
        // A partial BUY can still add exposure while an exit is being prepared.
        // Cancel its unfilled remainder and confirm cumulative fills first.
        cancellationUncertain = true;
        const cancelled = await smartApi.cancelOrder({ orderid: trade.orderid, variety: trade.variety || "NORMAL" });
        if (brokerRejected(cancelled)) throw new Error("Could not cancel the remaining entry quantity");
        const bookResponse = await smartApi.getOrderBook();
        const bookBody = brokerBody(bookResponse);
        if (brokerRejected(bookResponse) || !Array.isArray(bookBody?.data)) throw new Error("Cannot verify partial entry cancellation");
        const entry = bookBody.data.find(order => String(order.orderid) === String(trade.orderid));
        const status = String(entry?.orderstatus || entry?.status || "").trim().toLowerCase().replace(/^canceled$/, "cancelled");
        if (!["complete", "cancelled", "rejected"].includes(status)) throw new Error("Partial entry cancellation is not yet confirmed");
        const filled = Number(entry.filledshares ?? entry.filledquantity ?? entry.filled_quantity ??
          (status === "complete" ? entry.quantity : NaN));
        const sold = Number(trade.exit_filled_quantity || 0);
        if (!Number.isSafeInteger(filled) || filled < Number(trade.entry_filled_quantity || 0) ||
            !Number.isSafeInteger(sold) || sold < 0 || filled < sold ||
            (entry.quantity != null && filled > Number(entry.quantity))) {
          throw new Error("Cannot verify cumulative partial entry fills");
        }
        updateTrade(identifier, { entry_pending: false, entry_status: status, entry_filled_quantity: filled,
          quantity: filled - sold, buy_price: Number(entry.averageprice) || trade.buy_price });
        cancellationUncertain = false;
        if (filled === sold) {
          updateTrade(identifier, { trade_status: "closed", close_order_state: "complete" });
          return;
        }
      }
      const currentOrders = Array.isArray(trade.currentOrder) ? trade.currentOrder
        : Array.isArray(trade.currentorder) ? trade.currentorder : [];
      const existingSellOrder = currentOrders.find(order =>
        order?.transactiontype?.toUpperCase?.() === "SELL" && order.orderid &&
        !["complete", "cancelled", "canceled", "rejected"].includes(
          String(order.orderstatus || order.status || "").trim().toLowerCase()));

      if (existingSellOrder) {
        const cancellation = await smartApi.cancelOrder({
          orderid: existingSellOrder.orderid,
          variety: existingSellOrder.variety || trade.variety || "NORMAL",
        });
        if (brokerRejected(cancellation)) {
          throw new Error(brokerBody(cancellation)?.message || "Could not cancel existing sell order");
        }
        // prepareSell below still checks the broker's remaining reservations.
        // Keep tracking the old exit until broker cancellation is confirmed or
        // a new accepted exit replaces it. A cancel response alone is not a fill.
      }

      const orderParams = await prepareSell(smartApi, {
        variety: "NORMAL", tradingsymbol: trade.tradingsymbol,
        symboltoken: trade.symboltoken, transactiontype: "SELL", ordertag: "Traderobot",
        exchange: trade.exchange || "NSE", ordertype: "MARKET",
        producttype: trade.producttype || "INTRADAY", quantity: trade.quantity, duration: "DAY",
      });

      updateTrade(identifier, { close_order_state: "submitting" });
      // Persist the close intent before the broker can accept it. If this write
      // fails, no placement is made; a restart cannot blindly retry a lost intent.
      flushTradeSnapshot();
      submitting = true;
      const response = await smartApi.placeOrder(orderParams);
      const body = brokerBody(response);
      if (brokerRejected(response)) {
        rejected = true;
        throw new Error(body?.message || "Broker rejected close order");
      }
      const orderId = body?.data?.orderid || body?.data?.order?.orderid ||
        body?.orderid || body?.order?.orderid;
      if (!orderId) throw new Error("No close order ID received; verify broker orders before retrying");

      // The fill feed can arrive before the HTTP response. Never reopen a closed
      // position or undo a definitive cancellation/rejection received meanwhile.
      const terminalState = ["closed", "cancelled", "rejected"].includes(trade.trade_status) ||
        ["cancelled", "rejected"].includes(trade.close_order_state);
      updateTrade(identifier, {
        ...(terminalState ? {} : { trade_status: "closing", close_order_state: "submitted" }),
        currentOrder: [{ execution_mode: "LIVE", orderid: orderId, transactiontype: "SELL", status: trade.trade_status === "closed" ? "complete"
          : ["cancelled", "rejected"].includes(trade.close_order_state) ? trade.close_order_state : "pending",
          ordertag: "Traderobot", order_source: "Traderobot", quantity: orderParams.quantity }],
        exit_price: "MARKET", exit_time: new Date().toISOString(), exit_order_id: orderId,
        exit_submitted_at: new Date().toISOString(),
      });
      console.log(`Close order submitted for ${identifier}; broker order ${orderId}. Awaiting fill confirmation.`);
      feedEmitter.emit("order", { symbol, status: trade.trade_status, message: "Market close submitted; awaiting broker confirmation" });
    } catch (error) {
      if (trade.trade_status !== "closed") {
        const ambiguous = (submitting && !rejected) || cancellationUncertain;
        updateTrade(identifier, {
          trade_status: ambiguous ? "closing" : "running",
          close_order_state: ambiguous ? "verify_required" : rejected ? "rejected" : "precheck_failed",
          close_order_error: error.message,
          ...(cancellationUncertain ? { entry_cancel_verification_required: true } : {}),
        });
      }
      console.error(`Close failed for ${identifier}: ${error.message}`);
    } finally {
      closingEntries.delete(key);
    }
  }

  // Refresh only our known, accepted exit. Never cancel/re-place an order or
  // guess whether a lost placement response created a sell at the broker.
  async function recoverCloseOrders(orders) {
    if (!Array.isArray(orders)) return;
    for (const trade of getTrades()) {
      if (trade.trade_status !== "closing" || trade.reconciliation_required ||
          trade.entry_pending || !trade.exit_order_id ||
          !["submitted", "verify_required"].includes(trade.close_order_state)) continue;
      const identifier = trade.orderid || trade.symboltoken;
      const key = String(identifier);
      if (closingEntries.has(key)) continue;
      const order = orders.find(row => String(row.orderid) === String(trade.exit_order_id));
      const status = String(order?.orderstatus || order?.status || "").trim().toLowerCase();
      // Transition/pending/unknown states require another broker observation.
      if (!order || !["open", "modified", "partially filled", "partial"].includes(status) ||
          String(order.transactiontype).toUpperCase() !== "SELL" ||
          String(order.symboltoken) !== String(trade.symboltoken) ||
          order.exchange !== trade.exchange || order.producttype !== trade.producttype ||
          !["LIMIT", "MARKET"].includes(String(order.ordertype).toUpperCase()) ||
          (order.variety && order.variety !== "NORMAL")) continue;
      const lastAttempt = recoveryAttempts.get(key) || Date.parse(trade.exit_submitted_at || trade.exit_time || "") || 0;
      if (now() - lastAttempt < EXIT_REFRESH_MS) continue;
      closingEntries.add(key);
      recoveryAttempts.set(key, now());
      try {
        const quantity = Number(order.quantity);
        const filled = Number(order.filledshares ?? order.filledquantity ?? order.filled_quantity ??
          (order.unfilledshares != null ? quantity - Number(order.unfilledshares) : NaN));
        const remaining = quantity - filled;
        if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(filled) || filled < 0 ||
            !Number.isSafeInteger(remaining) || remaining <= 0 || remaining > Number(trade.quantity)) {
          throw new Error("Cannot verify remaining exit quantity; broker review required");
        }
        const api = getSmartApi();
        const response = await api.getPosition();
        const body = brokerBody(response);
        if (brokerRejected(response) || !Array.isArray(body?.data)) throw new Error("Cannot verify broker inventory for exit refresh");
        const positions = body.data.filter(row => String(row.symboltoken) === String(trade.symboltoken) &&
          row.exchange === trade.exchange && row.producttype === trade.producttype);
        const net = Number(positions[0]?.netqty);
        if (positions.length !== 1 || !Number.isSafeInteger(net) || net < remaining) {
          throw new Error("Broker inventory changed; exit refresh requires verification");
        }
        // A fill/cancel event can arrive while awaiting the inventory request.
        const child = (Array.isArray(trade.currentOrder) ? trade.currentOrder : [])
          .find(row => String(row.orderid) === String(order.orderid));
        if (trade.trade_status !== "closing" || trade.reconciliation_required ||
            String(trade.exit_order_id) !== String(order.orderid) ||
            ["complete", "cancelled", "canceled", "rejected"].includes(String(child?.orderstatus || child?.status).toLowerCase())) continue;
        const modified = await api.modifyOrder({
          variety: "NORMAL", orderid: String(order.orderid), tradingsymbol: trade.tradingsymbol,
          symboltoken: trade.symboltoken, exchange: trade.exchange, producttype: trade.producttype,
          ordertype: "MARKET", duration: "DAY", price: 0, triggerprice: 0,
          // Modify takes TOTAL order quantity, including fills. Do not increase
          // the original quantity or place another sell for the remainder.
          quantity,
        });
        if (brokerRejected(modified)) throw new Error(brokerBody(modified)?.message || "Broker rejected exit refresh");
        if (trade.trade_status === "closing") updateTrade(identifier, {
          exit_refresh_at: new Date().toISOString(), close_order_error: null,
        });
        console.log(`Refreshed unfilled exit ${order.orderid} at market; awaiting broker fill.`);
      } catch (error) {
        if (trade.trade_status === "closing") updateTrade(identifier, { close_order_error: error.message });
        console.error(`Exit refresh failed for ${identifier}: ${error.message}`);
      } finally {
        closingEntries.delete(key);
      }
    }
    for (const key of recoveryAttempts.keys()) {
      if (!getTrades().some(trade => String(trade.orderid || trade.symboltoken) === key && trade.trade_status === "closing")) recoveryAttempts.delete(key);
    }
  }

  return { closeTrade, recoverCloseOrders };
}

module.exports = { createCloseExecutor };
