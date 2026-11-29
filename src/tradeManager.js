// Composition root for trading: register listeners once and inject dependencies.
const { feedEmitter } = require("./services/angelFeed");
const { updateTrade, updatePnL, getActiveTrades, setPnL, addTrade, getTrades } = require("./data/trades");
const { closeTrade } = require("./functions");
const { startSearchCooldown } = require("./services/searchCooldown");
const { normalizeSymbolToken, normalizeStatus, normalizeTransactionType, normalizeLtp } = require("./modules/trading/normalization");
const { createPositionStrategy } = require("./modules/trading/positionStrategy");
const { createOrderLifecycle } = require("./modules/trading/orderLifecycle");

const { manageRunningTrade } = createPositionStrategy({ updateTrade, closeTrade, startSearchCooldown, logger: console });
const { handleOrderUpdate, registerEntryIntent } = createOrderLifecycle({ getTrades, getActiveTrades, addTrade, updateTrade, setPnL,
  normalizeSymbolToken, normalizeStatus, normalizeTransactionType, logger: console });
let isInitialized = false;

// Feed registration and input normalization.
function initTradeManager() {
  if (isInitialized) {
    console.log("🧠 Trade Manager already initialized.");
    return;
  }

  console.log("🧠 Trade Manager initialized...");

  feedEmitter.on("tick", handleTick);
  feedEmitter.on("orderUpdate", handleOrderUpdate);
  feedEmitter.on("entryIntent", registerEntryIntent);

  isInitialized = true;
  console.log("📡 Trade Manager subscribed to feedEmitter ✅");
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

module.exports = { initTradeManager };
