// Reuse the application's master loader, with a bounded in-memory cache.
const { loadScripMaster } = require("../../controllers/searchController");
function today() { return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); }
function expiryDate(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return value;
  const m = String(value || "").match(/^(\d{1,2})([A-Z]{3})(\d{4})$/);
  if (!m) return null;
  const month = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"].indexOf(m[2]) + 1;
  if (!month) return null;
  return `${m[3]}-${String(month).padStart(2,"0")}-${m[1].padStart(2,"0")}`;
}
class InstrumentResolver {
  constructor(load = loadScripMaster) { this.load = load; }
  async master() {
    const rows = await this.load();
    if (!Array.isArray(rows)) throw new Error("Broker instrument data unavailable");
    return rows;
  }
  async expiries() {
    const rows = await this.master();
    return Object.fromEntries(["NIFTY", "BANKNIFTY", "SENSEX"].map(name => [name, [...new Set(rows.filter(r =>
      r.name === name && r.instrumenttype === "OPTIDX" && r.exch_seg === (name === "SENSEX" ? "BFO" : "NFO") &&
      /(?:CE|PE)$/.test(r.symbol || "")).map(r => expiryDate(r.expiry)).filter(d => d && d >= today()))].sort()]));
  }
  async resolve(signal, expiry) {
    if (!expiry || expiry < today()) throw new Error("Configure a valid, unexpired trading expiry");
    const rows = (await this.master()).filter(r => r.name === signal.underlying && r.instrumenttype === "OPTIDX" &&
      r.exch_seg === (signal.underlying === "SENSEX" ? "BFO" : "NFO") && Number(r.strike) / 100 === signal.strike &&
      String(r.symbol).endsWith(signal.optionType) && expiryDate(r.expiry) === expiry);
    if (rows.length !== 1) throw new Error("Missing or ambiguous exact broker contract");
    const r = rows[0];
    const lotSize = Number(r.lotsize), tickSize = Number(r.tick_size) / 100;
    if (!r.token || !r.symbol || !Number.isInteger(lotSize) || lotSize <= 0 || !(tickSize > 0)) throw new Error("Invalid broker contract metadata");
    return { tradingsymbol: r.symbol, symboltoken: String(r.token), exchange: r.exch_seg, expiry, lotSize, tickSize };
  }
}
module.exports = { InstrumentResolver, expiryDate, today };
