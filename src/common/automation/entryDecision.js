/** Pure eligibility rules. A quote admits submission, never guarantees a fill price. */
function decideEntry(parsed, ltp, settings, proposal, now = Date.now()) {
  const price = Number(ltp?.price), at = Date.parse(ltp?.at);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(at) || at > now + 1000 || now - at > 2000) {
    return { skip: 'STALE_MARKET_DATA', reason: 'Skipped — stale or unavailable market data' };
  }
  let market = false, ceiling;
  if (parsed.entryType === 'ABOVE') {
    const key = {NIFTY:'niftyMaxLateEntryPoints',BANKNIFTY:'bankniftyMaxLateEntryPoints',SENSEX:'sensexMaxLateEntryPoints'}[parsed.underlying];
    ceiling = parsed.entryPrice + (settings[key] ?? settings.maxLateEntryPoints);
    if (price > ceiling) return { skip: 'PRICE_EXCEEDED', reason: 'Skipped — price exceeded entry tolerance' };
    market = price > parsed.entryPrice;
  } else if (parsed.entryType === 'RANGE') {
    ceiling = parsed.entryMax;
    market = price >= parsed.entryMin && price <= parsed.entryMax;
    // Above-range LIMIT orders wait for a pullback; they never chase at market.
  } else return { skip: 'INVALID_SIGNAL', reason: 'Skipped — unsupported entry instruction' };
  const order = { ...proposal.order };
  if (parsed.entryType === 'RANGE' && price < parsed.entryMin) {
    // A BUY LIMIT at the upper bound would fill immediately below the range.
    // Use the existing broker-triggered breakout mechanism to wait for its floor.
    const trigger = Number((Math.ceil(parsed.entryMin / proposal.tickSize - 1e-8) * proposal.tickSize).toFixed(8));
    if (trigger > order.price) return { skip: 'INVALID_SIGNAL', reason: 'Skipped — no broker tick inside entry range' };
    Object.assign(order, { ordertype: 'STOPLOSS_LIMIT', variety: 'STOPLOSS', triggerprice: trigger });
  }
  if (market) Object.assign(order, { ordertype: 'MARKET', variety: 'NORMAL', price: 0, triggerprice: 0 });
  if (market && settings.autoPriceProtection) {
    const tick = proposal.tickSize;
    const limit = Number((Math.floor(ceiling / tick + 1e-8) * tick).toFixed(8));
    if (limit < price) return { skip: 'PRICE_EXCEEDED', reason: 'Skipped — no protected broker tick within entry ceiling' };
    Object.assign(order, { ordertype: 'LIMIT', price: limit });
  }
  return { order, decision: market ? 'AUTOMATICALLY_SUBMITTED' : parsed.entryType === 'ABOVE' ? 'WAITING_FOR_BREAKOUT' : 'WAITING_FOR_ENTRY_RANGE',
    reason: market ? 'Automatically submitted — awaiting broker fill' : parsed.entryType === 'ABOVE' ? 'Waiting for breakout' : 'Waiting for entry range' };
}
module.exports = { decideEntry };
