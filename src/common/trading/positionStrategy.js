/** Create strategy handlers with explicit state/execution dependencies.
 * Keep rule order stable: stop, profit floor, peak exit, then trailing exit.
 */
function createPositionStrategy({
  updateTrade,
  closeTrade,
  startSearchCooldown,
  logger,
  automaticRiskAdjustments = () => true,
}) {
  const console = logger;
  const firstPeak = 1800;
  const secondPeak = 1500;

  // All tick-driven management, in execution order. Amounts are total-position
  // PnL in rupees. BFO and NFO use the same rules and thresholds.
  function manageRunningTrade(trade, symboltoken) {
    const adjustRisk = automaticRiskAdjustments(trade);
    const tradeIdentifier = trade.orderid || symboltoken;

    if (trade.profit_loss > (trade.highest_profit || 0)) {
      updateTrade(tradeIdentifier, { highest_profit: trade.profit_loss }); // Update peak PnL
    }

    const profitRupees = Number(trade.profit_loss || 0);
    const stopLossRupees = Number(trade.stop_loss ?? 800);
    const reachedExchangePeak =
      (trade.exchange === "BFO" || trade.exchange === "NFO") &&
      trade.highest_profit > firstPeak;

    const reachedExchangePeakNear =
      (trade.exchange === "BFO" || trade.exchange === "NFO") &&
      trade.highest_profit > secondPeak;
      

    // Stop-loss exit also tightens the stored SL and starts the search cooldown.
    if (profitRupees <= -stopLossRupees) {
      console.log(`🚨 ${symboltoken} hit stop-loss | PnL: ₹${profitRupees}`);
      requestClose(tradeIdentifier); //stop loss
      updateTrade(tradeIdentifier, { stop_loss: 10 });  
      startSearchCooldown();
      return;
    }

    // A take-profit amount is a pullback floor, activated only after a higher peak.
    if (adjustRisk && reachedExchangePeakNear) {
      updateTrade(tradeIdentifier, { take_profit: 950 });
    }
    const takeProfitRupees =
      trade.take_profit == null || trade.take_profit === ""
        ? null
        : Number(trade.take_profit);
    if (
      takeProfitRupees !== null &&
      Number.isFinite(takeProfitRupees) &&
      trade.highest_profit > takeProfitRupees &&
      profitRupees <= takeProfitRupees
    ) {
      console.log(
        `🎯 ${symboltoken} hit take-profit | PnL: ₹${profitRupees} | Target: ₹${takeProfitRupees}`,
      );
      requestClose(tradeIdentifier); //take profit
      return;
    }

    // Tighten a larger loss allowance to -800. Never widen a tighter stop or
    // override a manual button selection, even after new peaks above 850.
    if (
      adjustRisk &&
      trade.highest_profit > 850 &&
      stopLossRupees > 800 &&
      !trade.stop_loss_manual
    ) {
      console.log(`🔒 Resetting stop-loss for ${symboltoken} to ₹800`);
      updateTrade(tradeIdentifier, { stop_loss: 800 });
    }
    
    if (
      adjustRisk &&
      trade.highest_profit > 1000 &&
      stopLossRupees > 1000 &&
      !trade.stop_loss_manual
    ) {
      console.log(`🔒 Resetting stop-loss for ${symboltoken} to ₹800`);
      updateTrade(tradeIdentifier, { stop_loss: 10 });
    }

    // Existing peak exit is immediate; it does not wait for the pullback floor.
    // Preserve its submission sequence separately from the guarded exits above.
    if (reachedExchangePeak && trade.first_peak_autoclose !== false) {
      console.log(`🔒 Tightening stop-loss for ${symboltoken} to ₹10`);
      updateTrade(tradeIdentifier, { stop_loss: 10 });
      closeTrade(tradeIdentifier);
    }

    // Percentage trailing exit uses the retained fraction of peak PnL, rounded
    // to two decimals before comparison. target_Price is an existing client field.
    if (
      trade.trade_status !== "running" ||
      trade.target == null ||
      trade.highest_profit <= 0
    )
      return;
    const targetPercent = Number(trade.target);
    if (Number.isNaN(targetPercent) || targetPercent <= 0) return;

    const targetRupees = roundRupees(
      (trade.highest_profit * targetPercent) / 100,
    );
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

  return { manageRunningTrade };
}

module.exports = { createPositionStrategy };
