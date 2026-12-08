const { getSmartApi } = require("../../common/controllers/authorizationController");
const { getTrades } = require("../data/trades");
const { feedEmitter } = require("../../common/services/angelFeed");

let inFlight = null;
let timer = null;

function reconcileOrders() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const response = await getSmartApi().getOrderBook();
    const body = response?.data && !Array.isArray(response.data) ? response.data : response;
    if (body?.status === false || body?.success === false) {
      throw new Error(body.message || "Order book request failed");
    }
    const orders = Array.isArray(body?.data) ? body.data : null;
    if (!orders) throw new Error("Invalid broker order book response");

    for (const trade of getTrades()) {
      const pendingEntry = trade.entry_pending || trade.entry_cancel_verification_required ||
        ["pending", "open", "trigger pending", "modified", "unknown"].includes(trade.trade_status);
      const exits = (Array.isArray(trade.currentOrder) ? trade.currentOrder : [trade.currentOrder])
        .filter((order) => order?.transactiontype === "SELL" &&
          !["complete", "cancelled", "rejected"].includes(order.status));
      const ids = new Set([
        ...((pendingEntry || (trade.trade_status === "running" && trade.order_source === "angelone" && !["submitted", "verify_required"].includes(trade.external_buy_guard))) && trade.orderid ? [String(trade.orderid)] : []),
        ...exits.map((order) => String(order.orderid)),
      ]);
      for (const order of orders) {
        if (!ids.has(String(order.orderid))) continue;
        feedEmitter.emit("orderUpdate", {
          ...order,
          symboltoken: order.symboltoken || trade.symboltoken,
          status: (order.orderstatus || order.status || "").toString().trim().toLowerCase(),
        });
      }
    }
    if (getTrades().some(trade => trade.trade_status === "closing" && trade.exit_order_id)) {
      await require("../functions").recoverCloseOrders(orders);
    }
  })().finally(() => { inFlight = null; });
  return inFlight;
}

function startOrderReconciliation() {
  if (timer) return;
  const refresh = () => reconcileOrders().catch((error) =>
    console.error("❌ Order reconciliation failed:", error.message));
  feedEmitter.on("orderFeedConnected", refresh);
  refresh();
  let lastRefresh = Date.now();
  timer = setInterval(() => {
    const closing = getTrades().some(trade => trade.trade_status === "closing");
    if (!closing && Date.now() - lastRefresh < 10000) return;
    lastRefresh = Date.now();
    refresh();
  }, 2000);
  timer.unref();
}

module.exports = { reconcileOrders, startOrderReconciliation };
