// src/data/trades.js
const { subscribeTokens } = require("../../common/services/angelFeed");
const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");

const FILE_PATH = path.join(__dirname, "../../data/trades.json");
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
  if ((order.execution_mode != null && order.execution_mode !== "LIVE") || String(order.orderid || "").startsWith("PAPER-")) throw new Error("Paper order forbidden in live store");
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
      for (const key of ["execution_source", "telegram_signal_id", "execution_tag"]) {
        if (order[key] != null) updates[key] = order[key];
      }
      // The fill feed may create this entry before the HTTP response arrives.
      // Apply its requested risk settings without resetting broker fill/state.
      if (!["closed", "cancelled", "rejected", "closing"].includes(existing.trade_status)) {
        if (order.stop_loss != null && !existing.stop_loss_manual) {
          const requested = stopLossAmount(order.stop_loss);
          // An unattributed broker fill starts at the external-import default.
          // Replace that default with the submitted amount; otherwise preserve
          // a stop already tightened by live management before the response.
          updates.stop_loss = existing.order_source !== "Traderobot" && existing.stop_loss === 2000
            ? requested : Math.min(requested, stopLossAmount(existing.stop_loss));
        }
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
    execution_mode: "LIVE",
    tradingsymbol,
    ordertag: order.ordertag || "",
    order_source: order.order_source === "Traderobot" || order.ordertag === "Traderobot" ? "Traderobot" : "angelone",
    execution_source: order.execution_source || "MANUAL",
    telegram_signal_id: order.telegram_signal_id || null,
    execution_tag: order.execution_tag || null,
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
    first_peak_autoclose: true,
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
        execution_mode: "LIVE",
        orderid: order.orderid,
        transactiontype: type,
        execution_source: order.execution_source || "MANUAL",
        telegram_signal_id: order.telegram_signal_id || null,
        execution_tag: order.execution_tag || null,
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
      execution_mode: "LIVE", orderid: order.orderid, transactiontype: "SELL", ordertag: order.ordertag || "",
      order_source: tradeData.order_source, execution_source: tradeData.execution_source,
      telegram_signal_id: tradeData.telegram_signal_id, execution_tag: tradeData.execution_tag, price: order.sell_price || order.price || 0,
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
  if (String(updates.orderid || "").startsWith("PAPER-")) throw new Error("Paper identity forbidden in live state");
  if ((updates.execution_mode != null && updates.execution_mode !== "LIVE") || String(identifier || "").startsWith("PAPER-")) throw new Error("Immutable LIVE execution mode");
  if (!identifier || !Object.keys(updates).length) return;

  const id = identifier.toString();
  // Exact entry identity wins. Legacy token fallback prefers the newest active
  // entry, then the newest history entry, without copying/reversing the store.
  let trade = trades.find((t) => String(t.orderid) === id);
  let latestTokenTrade;
  if (!trade) {
    for (let index = trades.length - 1; index >= 0; index--) {
      const candidate = trades[index];
      if (candidate.symboltoken !== id) continue;
      if (!latestTokenTrade) latestTokenTrade = candidate;
      if (!["closed", "cancelled", "rejected"].includes(candidate.trade_status)) {
        trade = candidate;
        break;
      }
    }
    trade = trade || latestTokenTrade;
  }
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
  return Number(((price - trade.buy_price) * trade.quantity + Number(trade.realized_profit_loss || 0)).toFixed(2));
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

// Recovery is explicit: importing this module must never activate an old intent.
function readTradeSnapshot() {
  try {
    const snapshot = JSON.parse(fs.readFileSync(FILE_PATH, "utf-8"));
    if (!Array.isArray(snapshot)) throw new Error("Trade snapshot must be an array");
    const ids = new Set();
    for (const trade of snapshot) {
      if (!trade || !trade.symboltoken || !trade.tradingsymbol || !trade.orderid ||
          !Number.isFinite(Number(trade.quantity)) || Number(trade.quantity) < 0 || ids.has(String(trade.orderid))) {
        throw new Error("Trade snapshot contains an invalid or duplicate entry");
      }
      ids.add(String(trade.orderid));
    }
    return snapshot;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
function restoreTrades(snapshot, { reconciled = false } = {}) {
  if (reconciled) trades = trades.filter(trade => !trade.recovery_placeholder);
  for (const row of snapshot) {
    if ((row.execution_mode != null && row.execution_mode !== "LIVE") || String(row.orderid || "").startsWith("PAPER-")) throw new Error("Paper snapshot forbidden in live recovery");
    row.execution_mode = "LIVE";
    const existing = trades.find(trade => String(trade.orderid) === String(row.orderid));
    // Reconciliation passes a snapshot merged with current live state after its
    // last await. Ordinary restore never overwrites newer in-memory events.
    if (existing && !reconciled) continue;
    const trade = existing || { ...row, symboltoken: String(row.symboltoken) };
    if (existing) Object.assign(trade, row);
    else trades.push(trade);
    if (!["closed", "cancelled", "rejected"].includes(trade.trade_status)) subscribeTokens(trade.symboltoken, trade.exchange);
    emitTrade(trade);
  }
  scheduleSave();
}

// Bound the wait from the first dirty update. Resetting on every tick could
// postpone persistence forever on an active feed.
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(saveToFile, SAVE_INTERVAL_MS);
}
function saveToFile(throwOnError = false) {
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
    if (throwOnError) throw err;
  }
}
function flushTradeSnapshot() { saveToFile(true); }

module.exports = {
  addTrade,
  readTradeSnapshot,
  restoreTrades,
  flushTradeSnapshot,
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
