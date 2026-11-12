const { prepareSell } = require("./services/sellQuantity");
const { getSmartApi } = require("./controllers/authorizationController");
const { getTrades, updateTrade } = require("./data/trades");
const { feedEmitter } = require("./services/angelFeed");

const closingEntries = new Set();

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
  try {
    if (!trade.tradingsymbol || !trade.symboltoken || !trade.quantity) {
      throw new Error("Incomplete trade data, cannot place close order");
    }
    updateTrade(identifier, { trade_status: "closing", close_order_error: null });
    const smartApi = getSmartApi();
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
      currentOrder: [{ orderid: orderId, transactiontype: "SELL", status: trade.trade_status === "closed" ? "complete"
        : ["cancelled", "rejected"].includes(trade.close_order_state) ? trade.close_order_state : "pending",
        ordertag: "Traderobot", order_source: "Traderobot", quantity: orderParams.quantity }],
      exit_price: "MARKET", exit_time: new Date().toISOString(), exit_order_id: orderId,
    });
    console.log(`Close order submitted for ${identifier}; broker order ${orderId}. Awaiting fill confirmation.`);
    feedEmitter.emit("order", { symbol, status: trade.trade_status, message: "Market close submitted; awaiting broker confirmation" });
  } catch (error) {
    if (trade.trade_status !== "closed") {
      const ambiguous = submitting && !rejected;
      updateTrade(identifier, {
        trade_status: ambiguous ? "closing" : "running",
        close_order_state: ambiguous ? "verify_required" : rejected ? "rejected" : "precheck_failed",
        close_order_error: error.message,
      });
    }
    console.error(`Close failed for ${identifier}: ${error.message}`);
  } finally {
    closingEntries.delete(key);
  }
}

module.exports = { closeTrade };
