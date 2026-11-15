// Accept complete single BUY calls only; ingestion ignores nonmatching messages.
function parseSignal(rawMessage, metadata = {}) {
  const result = { ...metadata, rawMessage, status: "PARSE_FAILED", validationErrors: [] };
  const fail = reason => ({ ...result, validationErrors: [reason] });
  if (typeof rawMessage !== "string" || rawMessage.length > 8000) return fail("Invalid message size");
  const text = rawMessage.toUpperCase().replace(/[₹,:]/g, " ").replace(/[–—]/g, "-").trim();
  const header = text.match(/^BUY\s+(NIFTY|BANKNIFTY|SENSEX)\s+(\d+)\s*(CE|PE)\b/);
  if (!header) return fail("Expected one BUY NIFTY/BANKNIFTY/SENSEX strike CE/PE instruction");
  let rest = text.slice(header[0].length).trim();
  const parts = rest.match(/^(?:ABOVE\s+(\d+(?:\.\d+)?)|(?:AT\s+)?(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?))(?:\s+(?:SL|STOP[\s-]*LOSS)\s+([+-]?\d+(?:\.\d+)?))?(?:\s+(?:TARGETS?|TGT)\s+([\d.]+(?:\s*\/\s*[\d.]+)*)(\+)?)?\s*$/);
  if (!parts) return fail("Incomplete or ambiguous entry or targets; unsupported extra instructions");
  if(parts[4]===undefined && parts[5]===undefined)return fail("Expected SL or targets");
  const targets = parts[5] ? parts[5].split("/").map(Number) : [];
  const above = parts[1] !== undefined;
  const entryMin = above ? null : Number(parts[2]);
  const entryMax = above ? null : Number(parts[3]);
  const entryPrice = above ? Number(parts[1]) : null;
  const messageStopLossPrice = parts[4] === undefined ? null : Number(parts[4]);
  const floor = above ? entryPrice : entryMin;
  const ceiling = above ? entryPrice : entryMax;
  if (![Number(header[2]), floor, ceiling, ...targets].every(n => Number.isFinite(n) && n > 0) ||
      floor > ceiling || targets.some((n, i) => n <= ceiling || (i && n <= targets[i - 1]))) {
    return fail("Prices must be positive, entry range ordered and targets increasing above entry");
  }
  return { ...result, underlying: header[1], strike: Number(header[2]), optionType: header[3],
    transactiontype: "BUY", entryType: above ? "ABOVE" : "RANGE", entryPrice, entryMin, entryMax,
    messageStopLossPrice, stopLossPrice: null, targets, status: "PARSED" };
}
module.exports = { parseSignal };
