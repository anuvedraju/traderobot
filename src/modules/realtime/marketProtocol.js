// SmartAPI v2 LTP packets: little-endian header, 25-byte token and paise price.
// Source: Angel One smartWebSocketV2.py _parse_binary_data. Keep integer fields
// as strings, matching the installed JavaScript SDK's existing event contract.
function parseMarketTick(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length < 51 || ![1, 2, 3].includes(buffer[0])) return null;
  return {
    subscription_mode: String(buffer[0]),
    exchange_type: String(buffer[1]),
    token: buffer.subarray(2, 27).toString('utf8').replace(/\0/g, ''),
    sequence_number: buffer.readBigInt64LE(27).toString(),
    exchange_timestamp: buffer.readBigInt64LE(35).toString(),
    last_traded_price: buffer.readBigInt64LE(43).toString(),
  };
}
module.exports = { parseMarketTick };
