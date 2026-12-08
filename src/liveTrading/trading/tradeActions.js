// Transport-independent actions preserve entry identity and legacy wire values.
function createTradeActionHandler({ socket, getTrades, updateTrade, closeTrade, logger }) {
  const console = logger;
  return async (data = {}) => {
    try {
      if ((data.execution_mode != null && data.execution_mode !== "LIVE") || [data.orderid,data.token,data.symboltoken,data.positionId].some(id=>String(id||" ").startsWith("PAPER-"))) throw new Error("Paper action forbidden on live channel");
      const { token, type } = data;
      if (!token || !type)
        return console.warn("⚠️ Invalid updateTrade payload:", data);

      const tokenStr = token.toString().trim();
      const candidates = getTrades().filter(trade =>
        String(trade.symboltoken) === tokenStr && ["running", "closing"].includes(trade.trade_status));
      const trade = data.orderid != null
        ? candidates.find(trade => String(trade.orderid) === String(data.orderid))
        : candidates.length === 1 ? candidates[0] : null;
      if (!trade) {
        socket.emit("tradeActionError", { token: tokenStr, orderid: data.orderid,
          error: "Cannot identify a unique active trade for this action" });
        return;
      }
      if (trade.reconciliation_required || trade.trade_status === 'reconciliation_required') {
        socket.emit('tradeActionError', { token: tokenStr, orderid: data.orderid,
          error: 'Broker reconciliation required before changing this position' });
        return;
      }
      const identifier = trade.orderid || tokenStr;
      console.log(`📝 Frontend requested action → ${tokenStr}`, type);

      switch (type) {
        case "first_peak_autoclose":
          if (typeof data.enabled !== "boolean") return;
          updateTrade(identifier, { first_peak_autoclose: data.enabled });
          break;
        case "take_profit": {
          const value = data.take_profit;
          const takeProfit = value == null || value === "" ? null : Number(value);
          if (takeProfit !== null && !Number.isFinite(takeProfit)) {
            console.warn("⚠️ Invalid take_profit amount:", value);
            return;
          }
          updateTrade(identifier, { take_profit: takeProfit });
          break;
        }
        case "0":
        case "10":
        case "450":
        case "800":
          updateTrade(identifier, { stop_loss: Number(type), stop_loss_manual: true });
          break;

        case "50%":
          console.log("➡️ Setting target = 50");
          updateTrade(identifier, { target: 50 });
          break;

        case "70%":
          console.log("➡️ Setting target = 70");
          updateTrade(identifier, { target: 70 });
          break;

        case "M":  // Market close
          console.log("➡️ Closing trade at MARKET");
          await closeTrade(identifier);
          break;

        default:
          console.warn("⚠️ Unknown action type:", type);
          return;
      }

      // updateTrade/closeTrade publish the full authoritative trade through
      // tradeEmitter. A token-only acknowledgement can create phantom entries.

    } catch (err) {
      console.error("❌ Failed to process trade update:", err.message);
    }
  };
}

module.exports = { createTradeActionHandler };
