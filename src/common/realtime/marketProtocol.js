// SmartAPI v2 LTP packets: little-endian header, 25-byte token and paise price.
// Source: Angel One smartWebSocketV2.py _parse_binary_data. Keep integer fields
// as strings, matching the installed JavaScript SDK's existing event contract.
function parseMarketTick(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length < 51 || ![1, 2, 3].includes(buffer[0])) return null;
  const tick = {
    subscription_mode: String(buffer[0]),
    exchange_type: String(buffer[1]),
    token: buffer.subarray(2, 27).toString('utf8').replace(/\0/g, ''),
    sequence_number: buffer.readBigInt64LE(27).toString(),
    exchange_timestamp: buffer.readBigInt64LE(35).toString(),
    last_traded_price: buffer.readBigInt64LE(43).toString(),
  };
  if (buffer[0] === 2 && buffer.length >= 75) {
    tick.volume_trade_for_the_day = buffer.readBigInt64LE(67).toString();
  }
  // SNAP_QUOTE depth follows the official SDK's final buy/sell mapping:
  // flag 1 is buy depth, flag 0 is sell depth (147..347, 20 bytes/level).
  if (buffer[0] === 3 && buffer.length >= 347) {
    tick.best_bid_quantity = '0'; tick.best_ask_quantity = '0';
    const bids = [], asks = [];
    for (let offset = 147; offset < 347; offset += 20) {
      const flag = buffer.readUInt16LE(offset);
      const quantity = Number(buffer.readBigInt64LE(offset + 2));
      const price = Number(buffer.readBigInt64LE(offset + 10));
      if (price > 0 && quantity >= 0) (flag === 1 ? bids : asks).push({ price, quantity });
    }
    const bid = bids.sort((a,b) => b.price-a.price)[0], ask = asks.sort((a,b) => a.price-b.price)[0];
    if (bid) { tick.best_bid_price = String(bid.price); tick.best_bid_quantity = String(bid.quantity); }
    if (ask) { tick.best_ask_price = String(ask.price); tick.best_ask_quantity = String(ask.quantity); }
  }
  return tick;
}
module.exports = { parseMarketTick };
