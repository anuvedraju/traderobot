// src/tradeManager.js
const { feedEmitter } = require("./services/angelFeed");
const {
  updateTrade,
  updatePnL,
  getActiveTrades,
  setPnL,
  addTrade,
  getTrades,
} = require("./data/trades");
const { closeTrade } = require("./functions");
const { startSearchCooldown } = require("./services/searchCooldown");

let isInitialized = false;

const FEED_PRICE_UNITS_PER_RUPEE = 100;

// Feed registration and input normalization.
function initTradeManager() {
  if (isInitialized) {
    console.log("🧠 Trade Manager already initialized.");
    return;
  }

  console.log("🧠 Trade Manager initialized...");

  feedEmitter.on("tick", handleTick);
  feedEmitter.on("orderUpdate", handleOrderUpdate);

  isInitialized = true;
  console.log("📡 Trade Manager subscribed to feedEmitter ✅");
}

function normalizeSymbolToken(value) {
  return value
    ?.toString()
    .replace(/['"\s]+/g, "")
    .trim();
}

function normalizeStatus(value) {
  return value?.toString().trim().toLowerCase().replace(/^canceled$/, "cancelled");
}

function normalizeTransactionType(value) {
  return value?.toString().trim().toUpperCase();
}

function normalizeLtp(rawLtp) {
  const value = Number(rawLtp);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value / FEED_PRICE_UNITS_PER_RUPEE;
}

// Market ticks update PnL before evaluating any position-management rules.
function handleTick(tick) {
  try {
    const symboltoken = normalizeSymbolToken(
      tick.symboltoken || tick.token || tick.Token || tick.symbol || tick.tradingsymbol,
    );
    if (!symboltoken) return;

    const ltp = normalizeLtp(tick.ltp ?? tick.last_traded_price);
    if (ltp <= 0) return;

    updatePnL(symboltoken, ltp);
    const symbolTrades = getActiveTrades().filter(
      (trade) => trade.symboltoken?.toString() === symboltoken,
    );
    for (const trade of symbolTrades) {
      if (trade.trade_status === "running") manageRunningTrade(trade, symboltoken);
    }
  } catch (err) {
    console.error("❌ [TradeManager] Tick error:", err.message);
  }
}

// All tick-driven management, in execution order. Amounts are total-position
// PnL in rupees. BFO and NFO use the same rules and thresholds.
function manageRunningTrade(trade, symboltoken) {
  const tradeIdentifier = trade.orderid || symboltoken;

  if (trade.profit_loss > (trade.highest_profit || 0)) {
    updateTrade(tradeIdentifier, { highest_profit: trade.profit_loss }); // Update peak PnL
  }

  const profitRupees = Number(trade.profit_loss || 0);
  const stopLossRupees = Number(trade.stop_loss ?? 800);
  const reachedExchangePeak = (trade.exchange === "BFO" || trade.exchange === "NFO") &&
    trade.highest_profit > 1800;


  // Stop-loss exit also tightens the stored SL and starts the search cooldown.
  if (profitRupees <= -stopLossRupees) {
    console.log(`🚨 ${symboltoken} hit stop-loss | PnL: ₹${profitRupees}`);
    requestClose(tradeIdentifier); //stop loss
    updateTrade(tradeIdentifier, { stop_loss: 10 });
    startSearchCooldown();
    return;
  }

  // A take-profit amount is a pullback floor, activated only after a higher peak.
  if (reachedExchangePeak) {
    updateTrade(tradeIdentifier, { take_profit: 950 });
  }
  const takeProfitRupees = trade.take_profit == null || trade.take_profit === ""
    ? null : Number(trade.take_profit);
  if (takeProfitRupees !== null && Number.isFinite(takeProfitRupees) &&
      trade.highest_profit > takeProfitRupees && profitRupees <= takeProfitRupees) {
    console.log(`🎯 ${symboltoken} hit take-profit | PnL: ₹${profitRupees} | Target: ₹${takeProfitRupees}`);
    requestClose(tradeIdentifier); //take profit
    return;
  }



  // Tighten a larger loss allowance to -800. Never widen a tighter stop or
  // override a manual button selection, even after new peaks above 850.
  if (trade.highest_profit > 850 &&
      stopLossRupees > 800 && !trade.stop_loss_manual) {
    console.log(`🔒 Resetting stop-loss for ${symboltoken} to ₹800`);
    updateTrade(tradeIdentifier, { stop_loss: 800 });
  }

  // Existing peak exit is immediate; it does not wait for the pullback floor.
  // Preserve its submission sequence separately from the guarded exits above.
  if (reachedExchangePeak) {
    console.log(`🔒 Tightening stop-loss for ${symboltoken} to ₹10`);
    updateTrade(tradeIdentifier, { stop_loss: 10 });
    closeTrade(tradeIdentifier);
  }

  // Percentage trailing exit uses the retained fraction of peak PnL, rounded
  // to two decimals before comparison. target_Price is an existing client field.
  if (trade.trade_status !== "running" || trade.target == null || trade.highest_profit <= 0) return;
  const targetPercent = Number(trade.target);
  if (Number.isNaN(targetPercent) || targetPercent <= 0) return;

  const targetRupees = roundRupees((trade.highest_profit * targetPercent) / 100);
  updateTrade(tradeIdentifier, { target_Price: targetRupees });
  const roundedProfitRupees = roundRupees(trade.profit_loss);
  if (roundedProfitRupees > targetRupees) return;

  console.log(
    `🎯 Trailing target hit | ${symboltoken} | ` +
    `Highest: ₹${trade.highest_profit}, Current: ₹${roundedProfitRupees}, ` +
    `Target (${targetPercent}%): ₹${targetRupees}`,
  );
  requestClose(tradeIdentifier);
}

function roundRupees(value) {
  return Math.round(value * 100) / 100;
}

function requestClose(symboltoken) {
  updateTrade(symboltoken, { trade_status: "closing" });
  closeTrade(symboltoken);
}

function currentOrders(trade) {
  return Array.isArray(trade?.currentOrder) ? trade.currentOrder
    : trade?.currentOrder ? [trade.currentOrder] : [];
}

function findExitTrade(order, symboltoken) {
  const trades = getTrades();
  const tracked = trades.find(trade => currentOrders(trade).some(current =>
    current.transactiontype === "SELL" && String(current.orderid) === String(order.orderid)));
  if (tracked) return tracked;
  // Broker-app sells have no parent-entry ID. Attach only when unambiguous.
  const candidates = trades.filter(trade =>
    ["running", "closing"].includes(trade.trade_status) && String(trade.symboltoken) === symboltoken &&
    (!order.exchange || trade.exchange === order.exchange) &&
    (!order.producttype || trade.producttype === order.producttype));
  return candidates.length === 1 ? candidates[0] : null;
}

// Broker order lifecycle: import entries, apply fills, and synchronize exit orders.
function handleOrderUpdate(order) {
  try {
    if (!order) return;

    const symboltoken = normalizeSymbolToken(order.symboltoken);
    const status = normalizeStatus(order.orderstatus || order.status);
    const transactionType = normalizeTransactionType(order.transactiontype);

    if (!symboltoken || !status) return;
    if (transactionType === "SELL" && !order.orderid) return;

    // Broker app entries do not pass through our placeOrder controller.
    // Identify entries by order ID so repeats cannot create or reopen trades.
    let entryTrade = order.orderid && getTrades().find(
      trade => String(trade.orderid) === String(order.orderid),
    );
    if (transactionType === "BUY") {
      if (!order.orderid) return;
      if (!entryTrade) {
        if (!order.tradingsymbol || !order.exchange ||
            !Number.isFinite(Number(order.quantity)) || Number(order.quantity) <= 0) return;
        entryTrade = addTrade({
          ...order,
          symboltoken,
          transactiontype: transactionType,
          buy_price: Number(order.averageprice) || Number(order.price) || 0,
          stop_loss: 2000,
          trade_status: status === "complete" ? "running" : status,
        });
      }
      if (!entryTrade || ["closed", "cancelled", "rejected", "closing"].includes(entryTrade.trade_status)) return;
      // Delayed pending messages must not turn a filled position back to pending.
      if (entryTrade.trade_status === "running" && status !== "complete") return;
    }

    console.log(`📦 Order update: ${symboltoken} → ${status}`);

    const exitTrade = transactionType === "SELL" && findExitTrade(order, symboltoken);
    if (transactionType === "SELL" && !exitTrade) {
      console.warn(`Cannot identify a unique position for sell order ${order.orderid} (${symboltoken})`);
      return;
    }
    if (exitTrade?.trade_status === "closed" && status !== "complete") return;
    const previousExit = exitTrade && currentOrders(exitTrade).find(current =>
      String(current.orderid) === String(order.orderid));
    const previousStatus = normalizeStatus(previousExit?.orderstatus || previousExit?.status);
    if (["complete", "cancelled", "rejected"].includes(previousStatus) &&
        !["complete", "cancelled", "rejected"].includes(status)) return;
    const updates = {};
    if (transactionType === "BUY" && order.ordertag === "Traderobot") {
      updates.ordertag = "Traderobot";
      updates.order_source = "Traderobot";
    }

    if (status === "complete") {
      if (transactionType === "BUY") {
        updates.trade_status = "running";
        updates.buy_price = order.averageprice || 0;
        updates.quantity = order.quantity || 0;
        if (order.producttype) updates.producttype = order.producttype;
        if (order.variety) updates.variety = order.variety;
        if (order.duration) updates.duration = order.duration;
      } else if (transactionType === "SELL") {
        updates.trade_status = "closed";
        updates.sell_price = order.averageprice || 0;
        if (exitTrade) {
          updates.close_order_state = "complete";
          updates.currentOrder = currentOrders(exitTrade).map(current =>
            String(current.orderid) === String(order.orderid) ? { ...current, ...order, status } : current);
        }
        if (!exitTrade) setPnL(symboltoken, order.averageprice);
        else updates.profit_loss = Number(((Number(order.averageprice) - Number(exitTrade.buy_price)) * Number(order.quantity)).toFixed(2));
      }
    } else if (["cancelled", "rejected"].includes(status)) {
      if (transactionType === "SELL") {
        // Cancelling an exit order does not close the position, but it must
        // stop appearing as an actionable pending order after reconciliation.
        const trade = exitTrade || getActiveTrades().find(t => t.symboltoken === symboltoken);
        const orders = Array.isArray(trade?.currentOrder) ? trade.currentOrder : trade?.currentOrder ? [trade.currentOrder] : [];
        updates.currentOrder = orders.map(current =>
          String(current.orderid) === String(order.orderid)
            ? { ...current, ...order, status }
            : current
        );
        if (trade?.trade_status === "closing" && exitTrade) {
          updates.trade_status = "running";
          updates.close_order_state = status;
        }
      } else {
        updates.trade_status = status;
        console.log(`⚠️ Entry order ${status} — skipping close.`);
      }
    } else {
      if (transactionType === "SELL") {
        const orders = currentOrders(exitTrade);
        const existing = orders.find(current => String(current.orderid) === String(order.orderid));
        const sell = {
          ...existing, ...order,
          orderid: order.orderid, transactiontype: "SELL", status,
          ordertag: order.ordertag || existing?.ordertag || "",
          order_source: order.ordertag === "Traderobot" || existing?.order_source === "Traderobot"
            ? "Traderobot" : "angelone",
          price: order.price ?? existing?.price ?? 0,
          quantity: order.quantity || existing?.quantity || 1,
          triggerprice: order.triggerprice ?? existing?.triggerprice ?? 0,
          variety: order.variety || existing?.variety || exitTrade.variety || "NORMAL",
          updatetime: order.updatetime || new Date().toISOString(),
        };
        updates.currentOrder = existing
          ? orders.map(current => String(current.orderid) === String(order.orderid) ? sell : current)
          : [...orders.filter(current => current.transactiontype === "SELL"), sell];

      } else {
        updates.trade_status = status;
      }
    }

    if (Object.keys(updates).length) {
      updateTrade(entryTrade?.orderid || exitTrade?.orderid || symboltoken, updates);
    }

    // Broker-app BUY fills remain running and are managed by handleTick using
    // the same SL, take-profit and trailing rules as other tracked positions.

    if (updates.trade_status)
      console.log(
        `✅ ${symboltoken} trade → ${updates.trade_status.toUpperCase()}`,
      );

  } catch (err) {
    console.error("❌ [TradeManager] Order update error:", err.message);
  }
}

module.exports = { initTradeManager };
