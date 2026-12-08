// Broker fills and exit updates own lifecycle transitions; submissions do not.
function createOrderLifecycle({ getTrades, getActiveTrades, addTrade, updateTrade, setPnL,
  normalizeSymbolToken, normalizeStatus, normalizeTransactionType, logger }) {
  const console = logger;

  // Trusted producers publish entry risk before contacting the broker. A fill
  // may beat the HTTP response; tags associate it without importing Telegram.
  const entryIntents = new Map();
  const MAX_ENTRY_INTENTS = 1000;
  const ENTRY_INTENT_TTL_MS = 24 * 60 * 60 * 1000;
  function registerEntryIntent(input = {}) {
    const tag = typeof input.executionTag === "string" ? input.executionTag.trim() : "";
    const stop = Number(input.stop_loss);
    if (!tag || tag.length > 64 || input.stop_loss == null || input.stop_loss === "" || !Number.isFinite(stop) || stop < 0 ||
        !["MANUAL", "TELEGRAM_APPROVED", "TELEGRAM_AUTO"].includes(input.execution_source)) return false;
    for (const [key, value] of entryIntents) if (value.expiresAt <= Date.now()) entryIntents.delete(key);
    entryIntents.delete(tag);
    entryIntents.set(tag, { stop_loss: stop, order_source: "Traderobot", execution_source: input.execution_source,
      telegram_signal_id: input.telegram_signal_id || null, execution_tag: tag,
      ...(typeof input.trail === "string" ? { trail: input.trail } : {}),
      ...(input.take_profit == null || Number.isFinite(Number(input.take_profit))
        ? { take_profit: input.take_profit == null ? null : Number(input.take_profit) } : {}),
      expiresAt: Date.now() + ENTRY_INTENT_TTL_MS });
    while (entryIntents.size > MAX_ENTRY_INTENTS) entryIntents.delete(entryIntents.keys().next().value);
    return true;
  }
  function entryIntent(order) {
    const tag = String(order.ordertag || "").trim(), intent = entryIntents.get(tag);
    if (!intent) return null;
    if (intent.expiresAt <= Date.now()) { entryIntents.delete(tag); return null; }
    const { expiresAt, ...risk } = intent;
    return risk;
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

  // Broker fill counters are cumulative. Never add replayed quantities twice.
  function filledQuantity(order, status) {
    for (const field of ["filledshares", "filledquantity", "filled_quantity", "executedquantity"]) {
      if (order[field] != null && order[field] !== "") {
        const value = Number(order[field]);
        return Number.isSafeInteger(value) && value >= 0 ? value : null;
      }
    }
    if (order.unfilledshares != null && order.unfilledshares !== "") {
      const value = Number(order.quantity) - Number(order.unfilledshares);
      if (Number.isSafeInteger(value) && value >= 0) return value;
    }
    return status === "complete" && Number(order.quantity) > 0 ? Number(order.quantity) : null;
  }

  function hasFillCounter(order) {
    return ["filledshares", "filledquantity", "filled_quantity", "executedquantity", "unfilledshares"]
      .some(field => order[field] != null && order[field] !== "");
  }

  function applyEntryFill(trade, order, status, filled) {
    const previous = Number(trade.entry_filled_quantity ??
      (["running", "closing"].includes(trade.trade_status) ? trade.quantity : 0));
    if (filled == null) return false;
    if (filled < previous) return true; // Ignore out-of-order cumulative entry fills.
    const sold = Number(trade.exit_filled_quantity || 0);
    const requested = Number(order.quantity || trade.entry_requested_quantity || filled);
    if (!Number.isSafeInteger(previous) || previous < 0 || !Number.isSafeInteger(sold) || sold < 0 ||
        sold > filled || !Number.isSafeInteger(requested) || requested < filled) {
      updateTrade(trade.orderid || trade.symboltoken, { reconciliation_required: true });
      return true;
    }
    // A broker-verified residual adjusted after an unknown external exit must
    // not be inflated again by a replay of the original entry fill.
    const remaining = trade.recovery_quantity_adjusted
      ? Number(trade.quantity) + filled - previous : filled - sold;
    if (!Number.isSafeInteger(remaining) || remaining < 0) {
      updateTrade(trade.orderid || trade.symboltoken, { reconciliation_required: true });
      return true;
    }
    const terminal = ["complete", "cancelled", "rejected"].includes(status);
    const quantity = remaining || (trade.trade_status === "closed" ? trade.quantity : 0);
    const updates = {
      entry_status: status,
      entry_requested_quantity: Number(order.quantity) || trade.entry_requested_quantity || filled,
      entry_filled_quantity: filled,
      entry_pending: !terminal,
      quantity,
      buy_price: Number(order.averageprice) > 0 ? Number(order.averageprice) : trade.buy_price,
      ...(remaining > 0 ? { trade_status: trade.trade_status === "closing" ? "closing" : "running" } : {}),
    };
    if (terminal && trade.entry_cancel_verification_required) {
      updates.entry_cancel_verification_required = false;
      updates.close_order_state = "precheck_failed";
      if (remaining > 0) updates.trade_status = "running";
    }
    if (order.producttype) updates.producttype = order.producttype;
    if (order.variety) updates.variety = order.variety;
    if (order.duration) updates.duration = order.duration;
    if (order.ordertag === "Traderobot") { updates.ordertag = "Traderobot"; updates.order_source = "Traderobot"; }
    updateTrade(trade.orderid || trade.symboltoken, updates);
    return true;
  }

  function applyExitFill(trade, order, status, filled) {
    if (trade.trade_status === "closed") return true;
    const orders = currentOrders(trade);
    const previous = orders.find(current => String(current.orderid) === String(order.orderid));
    const accounted = Number(previous?.accounted_filled_quantity || 0);
    const priorSold = Number(trade.exit_filled_quantity || 0);
    const openQuantity = Number(trade.quantity);
    if (!Number.isSafeInteger(accounted) || accounted < 0 || !Number.isSafeInteger(priorSold) || priorSold < 0 ||
        !Number.isSafeInteger(openQuantity) || openQuantity < 0 || filled == null) {
      updateTrade(trade.orderid || trade.symboltoken, { reconciliation_required: true });
      return true;
    }
    if (filled < accounted) return true;
    const price = Number(order.averageprice);
    if (filled > 0 && (!Number.isFinite(price) || price <= 0)) {
      updateTrade(trade.orderid || trade.symboltoken, { reconciliation_required: true });
      return true;
    }
    const delta = filled - accounted;
    if (delta > openQuantity) {
      // Never silently turn an over-sell/misattributed fill into a closed entry.
      updateTrade(trade.orderid || trade.symboltoken, { reconciliation_required: true });
      return true;
    }
    const oldValue = Number(previous?.accounted_fill_value || 0);
    const fillValue = filled * (price || 0);
    const realized = Number((Number(trade.realized_profit_loss || 0) +
      fillValue - oldValue - delta * Number(trade.buy_price)).toFixed(2));
    const sold = priorSold + delta;
    const remaining = openQuantity - delta;
    const child = { ...previous, ...order, status, execution_mode: "LIVE", transactiontype: "SELL",
      accounted_filled_quantity: filled, accounted_fill_value: fillValue };
    const children = previous ? orders.map(current => String(current.orderid) === String(order.orderid) ? child : current)
      : [...orders.filter(current => current.transactiontype === "SELL"), child];
    const terminal = ["complete", "cancelled", "rejected"].includes(status);
    const updates = { currentOrder: children, exit_filled_quantity: sold, realized_profit_loss: realized,
      remaining_quantity: remaining, entry_filled_quantity: Number(trade.entry_filled_quantity || openQuantity + Number(trade.exit_filled_quantity || 0)) };
    if (remaining === 0) {
      Object.assign(updates, { trade_status: "closed", close_order_state: "complete", sell_price: price,
        quantity: updates.entry_filled_quantity, profit_loss: realized });
    } else {
      updates.quantity = remaining;
      // Completed smaller exits and cancelled remainders leave a managed position.
      updates.trade_status = terminal ? "running" : trade.trade_status;
      if (terminal) updates.close_order_state = status;
      updates.profit_loss = Number((realized + (Number(trade.last_traded_price || trade.buy_price) - Number(trade.buy_price)) * remaining).toFixed(2));
    }
    updateTrade(trade.orderid || trade.symboltoken, updates);
    return true;
  }

  // Broker order lifecycle: import entries, apply fills, and synchronize exit orders.
  function handleOrderUpdate(order) {
    try {
      if (!order || order.execution_mode === "PAPER" || String(order.orderid || "").startsWith("PAPER-")) return;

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
          const intent = entryIntent(order);
          entryTrade = addTrade({
            ...order,
            symboltoken,
            transactiontype: transactionType,
            buy_price: Number(order.averageprice) || Number(order.price) || 0,
            stop_loss: 2000,
            ...(intent || {}),
            trade_status: status === "complete" ? "running" : status,
          });
        }
        if (!entryTrade || ["closed", "cancelled", "rejected"].includes(entryTrade.trade_status)) return;
        const filled = filledQuantity(order, status);
        if ((filled == null && hasFillCounter(order)) || (status === "complete" && !(filled > 0))) {
          updateTrade(entryTrade.orderid, { trade_status: "pending", reconciliation_required: true });
          return;
        }
        if (filled > 0 && applyEntryFill(entryTrade, order, status, filled)) return;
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
      const cumulativeFilled = filledQuantity(order, status);
      if (transactionType === "SELL" && ((cumulativeFilled == null && hasFillCounter(order)) ||
          (status === "complete" && !(cumulativeFilled > 0)))) {
        updateTrade(exitTrade.orderid, { reconciliation_required: true });
        return;
      }
      if (transactionType === "SELL" && (status === "complete" || cumulativeFilled > 0)) {
        applyExitFill(exitTrade, order, status, cumulativeFilled);
        return;
      }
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
            ...existing, ...order, execution_mode: "LIVE",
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

  return { handleOrderUpdate, registerEntryIntent };
}

module.exports = { createOrderLifecycle };
