// src/data/trades.js
const { subscribeTokens } = require("../services/angelFeed");
const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");

const FILE_PATH = path.join(__dirname, "trades.json");
const SAVE_INTERVAL_MS = 1000;
const tradeEmitter = new EventEmitter();

let trades = [];
let saveTimer = null;

function stopLossAmount(value) {
  return value === 0 || value === "0" ? 0 : Number(value) || 800;
}

/**
 * Add a new trade and subscribe to its token feed.
 */
function addTrade(order = {}) {
  const { symboltoken, tradingsymbol, transactiontype } = order;

  if (!symboltoken || !tradingsymbol) {
    console.error("❌ Missing symboltoken/tradingsymbol:", order);
    return null;
  }

  const token = symboltoken.toString();
  const type = transactiontype?.toUpperCase() || "";

  // The order feed can arrive before the placeOrder HTTP response.
  const existing = order.orderid && trades.find(
    trade => String(trade.orderid) === String(order.orderid)
  );
  if (existing) {
    if (order.order_source === "Traderobot" || order.ordertag === "Traderobot") {
      const updates = { ordertag: "Traderobot", order_source: "Traderobot" };
      // The fill feed may create this entry before the HTTP response arrives.
      // Apply its requested risk settings without resetting broker fill/state.
      if (!["closed", "cancelled", "rejected", "closing"].includes(existing.trade_status)) {
        if (order.stop_loss != null && !existing.stop_loss_manual) updates.stop_loss = stopLossAmount(order.stop_loss);
        if (order.take_profit !== undefined) {
          updates.take_profit = order.take_profit != null && order.take_profit !== "" &&
            Number.isFinite(Number(order.take_profit)) ? Number(order.take_profit) : null;
        }
        if (order.trail !== undefined) updates.trail = order.trail;
      }
      updateTrade(existing.orderid, updates);
    }
    return existing;
  }

  // ✅ Common structure for every trade/order
  const tradeData = {
    tradingsymbol,
    ordertag: order.ordertag || "",
    order_source: order.order_source === "Traderobot" || order.ordertag === "Traderobot" ? "Traderobot" : "angelone",
    symboltoken: token,
    exchange: order.exchange || "NSE",
    orderid: order.orderid || null,
    transactiontype: type,
    producttype: order.producttype || "INTRADAY",
    variety: order.variety || "NORMAL",
    duration: order.duration || "DAY",
    quantity: Number(order.quantity) || 1,
    buy_price: Number(order.buy_price) || 0,
    last_traded_price: 0,
    profit_loss: 0,
    highest_profit: 0,
    limit_sell_price: Number(order.limit_sell_price) || null,
    stop_loss: stopLossAmount(order.stop_loss),
    take_profit:
      order.take_profit != null && order.take_profit !== "" &&
      Number.isFinite(Number(order.take_profit))
        ? Number(order.take_profit)
        : null,
    trail: order.trail || "none",
    trade_status: order.trade_status || "pending",
    createdAt: new Date(),
    updatedAt: new Date(),
    currentOrder: [
      {
        orderid: order.orderid,
        transactiontype: type,
        price: order.buy_price || order.price || 0,
        quantity: order.quantity || 1,
      },
    ],
  };

  // Keep sell orders attached to their selected entry, not an arbitrary token match.
  if (type === "SELL") {
    const known = order.orderid && trades.find(trade =>
      (Array.isArray(trade.currentOrder) ? trade.currentOrder : []).some(current =>
        current.transactiontype === "SELL" && String(current.orderid) === String(order.orderid)));
    if (known) return known;
    const candidates = trades.filter(trade =>
      trade.symboltoken === token && ["running", "closing"].includes(trade.trade_status) &&
      (!order.exchange || trade.exchange === order.exchange) &&
      (!order.producttype || trade.producttype === order.producttype));
    const entry = order.entry_orderid != null
      ? candidates.find(trade => String(trade.orderid) === String(order.entry_orderid))
      : candidates.length === 1 ? candidates[0] : null;
    if (!entry) {
      console.warn(`Cannot identify a unique entry for sell order ${order.orderid}`);
      return null;
    }
    const orders = Array.isArray(entry.currentOrder) ? entry.currentOrder : [];
    entry.currentOrder = [...orders.filter(current => current.transactiontype === "SELL"), {
      orderid: order.orderid, transactiontype: "SELL", ordertag: order.ordertag || "",
      order_source: tradeData.order_source, price: order.sell_price || order.price || 0,
      quantity: order.quantity || 1, variety: order.variety || "NORMAL", status: order.trade_status || "pending",
    }];
    entry.updatedAt = new Date();
    emitTrade(entry);
    scheduleSave();
    return entry;
  }
  trades.push(tradeData);

  console.log(`✅ Trade added: ${tradingsymbol} (${token})`);

  // Subscribe only for new trades
  subscribeTokens(token, tradeData.exchange);
  scheduleSave();
  emitTrade(tradeData);

  return tradeData;
}

/**
 * Update existing trade fields.
 */
function updateTrade(identifier, updates = {}) {
  if (!identifier || !Object.keys(updates).length) return;

  const id = identifier.toString();
  const trade = trades.find((t) => String(t.orderid) === id) ||
    [...trades].reverse().find((t) => t.symboltoken === id && !["closed", "cancelled", "rejected"].includes(t.trade_status)) ||
    [...trades].reverse().find((t) => t.symboltoken === id);
  if (!trade) return console.warn(`⚠️ Trade not found for ${id}`);

  const wasClosed = isClosedTrade(trade);
  Object.assign(trade, updates, { updatedAt: new Date() });
  if (!wasClosed && isClosedTrade(trade)) trade.closed_at = new Date().toISOString();
  scheduleSave();
  emitTrade(trade);
}

function isClosedTrade(trade = {}) {
  const status = (
    trade.trade_status ||
    trade.status ||
    trade.orderstatus ||
    ""
  )
    .toString()
    .toLowerCase();

  return status === "closed";
}

function deleteClosedTradesBySymbolToken(symboltoken) {
  if (!symboltoken) {
    return { deleted: 0, found: false, hasOpenTrade: false };
  }

  const token = symboltoken.toString().trim();
  const matchingTrades = trades.filter((t) => t.symboltoken?.toString() === token);
  const closedTrades = matchingTrades.filter(isClosedTrade);

  if (!closedTrades.length) {
    return {
      deleted: 0,
      found: matchingTrades.length > 0,
      hasOpenTrade: matchingTrades.some((t) => !isClosedTrade(t)),
    };
  }

  trades = trades.filter(
    (t) => !(t.symboltoken?.toString() === token && isClosedTrade(t))
  );

  saveToFile();
  tradeEmitter.emit("tradeDeleted", { symboltoken: token });

  return {
    deleted: closedTrades.length,
    found: true,
    hasOpenTrade: matchingTrades.length > closedTrades.length,
  };
}

/**
 * Update profit/loss for all trades with given token.
 */
function updatePnL(symboltoken, ltp) {
  if (!symboltoken || !ltp) return;
  const token = symboltoken.toString();

  const tokenTrades = trades.filter((t) => t.symboltoken === token);
  if (!tokenTrades.length) return;

  tokenTrades.forEach((t) => {
    // Freeze closed history: ticks must not keep rewriting its timestamp or UI.
    if (["closed", "cancelled", "canceled", "rejected"].includes(t.trade_status)) return;
    t.last_traded_price = ltp;
    if (t.trade_status === "running") {
      t.profit_loss = calculatePositionPnL(t, ltp);
      t.highest_profit = Math.max(t.highest_profit || 0, t.profit_loss);
    }
    t.updatedAt = new Date();
    emitTrade(t);
  });

  scheduleSave();
}
// Keep rounding at the total-position level, exactly as before.
function calculatePositionPnL(trade, price) {
  return Number(((price - trade.buy_price) * trade.quantity).toFixed(2));
}

function setPnL(symboltoken, price) {
  if (!symboltoken || !price) return;
  const token = symboltoken.toString();

  const tokenTrades = trades.filter((t) => t.symboltoken === token);
  if (!tokenTrades.length) return;

  tokenTrades.forEach((t) => {
    t.profit_loss = calculatePositionPnL(t, price);
    t.updatedAt = new Date();
    emitTrade(t);
  });

  scheduleSave();
}

// SocketServer coalesces updates and guarantees delivery of the latest state.
function emitTrade(trade) {
  tradeEmitter.emit("tradeUpdated", trade);
}

// Utility functions
function getTrades() {
  return trades;
}
function getTradesBySymbol(symbol) {
  const sym = symbol?.toString();
  return trades.find(
    (t) => t.symboltoken === sym || t.tradingsymbol === sym || t.orderid === sym
  );
}
function getActiveTrades() {
  return trades.filter((t) => t.trade_status === "running");
}
function clearTrades() {
  trades = [];
  saveToFile();
  console.log("🧹 Cleared all trades.");
}

// Bound the wait from the first dirty update. Resetting on every tick could
// postpone persistence forever on an active feed.
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(saveToFile, SAVE_INTERVAL_MS);
}
function saveToFile() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  try {
    // Replace in the same directory so an interrupted write cannot truncate the
    // last valid snapshot. This does not provide multi-process coordination.
    const temporaryPath = `${FILE_PATH}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(trades, null, 2), "utf-8");
    fs.renameSync(temporaryPath, FILE_PATH);
  } catch (err) {
    console.error("❌ Save trades error:", err.message);
  }
}

module.exports = {
  addTrade,
  updateTrade,
  updatePnL,
  setPnL,
  getTrades,
  getActiveTrades,
  getTradesBySymbol,
  deleteClosedTradesBySymbolToken,
  clearTrades,
  tradeEmitter,
};
