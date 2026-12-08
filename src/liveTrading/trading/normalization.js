// Broker feed prices are paise; strategy prices are rupees.
const FEED_PRICE_UNITS_PER_RUPEE = 100;

function normalizeSymbolToken(value) {
  return value
    ?.toString()
    .replace(/['"\s]+/g, "")
    .trim();
}

function normalizeStatus(value) {
  return value?.toString().trim().toLowerCase().replace(/^canceled$/, "cancelled");
}

function normalizeTransactionType(value) {
  return value?.toString().trim().toUpperCase();
}

function normalizeLtp(rawLtp) {
  const value = Number(rawLtp);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value / FEED_PRICE_UNITS_PER_RUPEE;
}

module.exports = { normalizeSymbolToken, normalizeStatus, normalizeTransactionType, normalizeLtp };
